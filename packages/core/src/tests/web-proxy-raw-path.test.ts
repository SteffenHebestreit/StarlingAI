import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Every nginx config of the repository that proxies to the gateway refuses, before any location, a
 * request whose path nginx would read differently than the gateway does.
 *
 * docker/web/nginx.conf chose a location on nginx's own reading of a path (percent-decoded, %2F and
 * "//" as one slash, "." and ".." resolved) but handed the gateway the path as the client sent it:
 * location /api/ through a proxy_pass without a URI part, location /ws/browser-vnc with
 * $request_uri. The gateway reads that path the WHATWG way (new URL(req.url, "http://localhost")):
 * a backslash is a slash, "//" at the start begins a host name, %2E is a dot, %2F is no slash. So a
 * request nginx sent to /api/ reached another surface of the gateway, past the loopback binding of
 * its port: /api/..\a2a/agents/<name>, //api/a2a/agents/<name> and /api/a%2Fb/../../mcp reached
 * /a2a/agents/<name> and /mcp, and the same way /channels/* and the probes.
 *
 * nginx does not run here. The rules are read from the shipped files, and their regexes run as
 * JavaScript RegExps, case-insensitive as nginx's ~* is, on what nginx matches them against:
 * $request_uri, the request target as the client sent it, query included.
 */

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const BACKSLASH = "\\";

/** The four refusals, as a config spells each between the quotes of its `if`. */
const RULES = [
  // a backslash (also as %5C), a "#", a space or a control character
  String.raw`^[^?]*(?:[\x00-\x20\x5c\x7f#]|%5c)`,
  // a dot segment: "." or "..", a dot also as %2E, after "/" or %2F
  String.raw`^[^?]*(?:/|%2f)(?:\.|%2e){1,2}(?:/|%2f|\?|$)`,
  // an empty first segment: "//" at the start, the second slash also as %2F
  String.raw`^/(?:/|%2f)`,
  // a %2F in the first segment
  String.raw`^/[^/?]*%2f`,
];

interface Directive {
  name: string;
  args: string[];
  /** The directives of its block, in order; absent for a simple directive. */
  block?: Directive[];
}

/**
 * Parses an nginx config the way nginx's reader splits it (ngx_conf_read_token): words separated by
 * whitespace, a quoted word with nginx's escapes (\" \' \\ \t \r \n; any other backslash stays), a
 * comment from a "#" that starts a word to the end of the line, and ";", "{", "}" outside quotes.
 */
function parseNginx(source: string): Directive[] {
  const top: Directive[] = [];
  const open: Directive[][] = [top];
  let words: string[] = [];
  const current = (): Directive[] => open[open.length - 1]!;
  let i = 0;
  while (i < source.length) {
    const char = source[i]!;
    if (/\s/.test(char)) {
      i++;
    } else if (char === "#") {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (char === ";") {
      const [name, ...args] = words;
      if (name !== undefined) current().push({ name, args });
      words = [];
      i++;
    } else if (char === "{") {
      const [name, ...args] = words;
      const directive: Directive = { name: name ?? "", args, block: [] };
      current().push(directive);
      open.push(directive.block!);
      words = [];
      i++;
    } else if (char === "}") {
      if (open.length > 1) open.pop();
      words = [];
      i++;
    } else if (char === '"' || char === "'") {
      let word = "";
      i++;
      while (i < source.length && source[i] !== char) {
        const next = source[i + 1];
        if (source[i] === "\\" && next !== undefined) {
          const escaped = ({ '"': '"', "'": "'", "\\": "\\", t: "\t", r: "\r", n: "\n" } as Record<string, string>)[next];
          if (escaped !== undefined) {
            word += escaped;
            i += 2;
            continue;
          }
        }
        word += source[i];
        i++;
      }
      i++;
      words.push(word);
    } else {
      let word = "";
      while (i < source.length && !/[\s;{}]/.test(source[i]!)) word += source[i++];
      words.push(word);
    }
  }
  return top;
}

function walk(dir: string, found: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "dist" && !entry.name.startsWith(".")) walk(join(dir, entry.name), found);
    } else {
      found.push(join(dir, entry.name));
    }
  }
}

interface NginxConfig {
  /** Where it comes from: a file, or a Dockerfile and the path its heredoc writes. */
  source: string;
  directives: Directive[];
}

/**
 * Every nginx config the repository ships in its deployment folders: *.conf and nginx* files, and
 * each heredoc a Dockerfile writes under /etc/nginx/.
 */
function shippedNginxConfigs(): NginxConfig[] {
  const files: string[] = [];
  for (const folder of ["docker", "eval", "examples", "tutorials"]) walk(join(root, folder), files);
  const configs: NginxConfig[] = [];
  for (const file of files) {
    const name = file.split(/[\\/]/).pop()!;
    const label = relative(root, file).split("\\").join("/");
    if (/\.conf(\.template)?$/.test(name) || /^nginx/i.test(name)) {
      configs.push({ source: label, directives: parseNginx(readFileSync(file, "utf8").replace(/\r\n/g, "\n")) });
    } else if (/^Dockerfile/.test(name)) {
      const lines = readFileSync(file, "utf8").replace(/\r\n/g, "\n").split("\n");
      for (let at = 0; at < lines.length; at++) {
        const heredoc = /<<-?\s*(["']?)(\w+)\1/.exec(lines[at]!);
        if (!heredoc) continue;
        const end = lines.findIndex((line, index) => index > at && line.trim() === heredoc[2]);
        if (end < 0) continue;
        const target = /\/etc\/nginx\/\S+/.exec(lines[at]!)?.[0];
        if (target) configs.push({ source: `${label} (${target})`, directives: parseNginx(lines.slice(at + 1, end).join("\n")) });
        at = end;
      }
    }
  }
  return configs;
}

function everyDirective(directives: Directive[]): Directive[] {
  return directives.flatMap((directive) => [directive, ...everyDirective(directive.block ?? [])]);
}

/** A proxy_pass target on the gateway: its compose service name, or its port. */
const GATEWAY_TARGET = /^https?:\/\/(?:gateway(?=[:/]|$)|[^/]*:8765(?=\/|$))/i;

/** The server blocks of a config that proxy to the gateway, directly or through an upstream block. */
function gatewayServers(config: NginxConfig): Directive[] {
  const all = everyDirective(config.directives);
  const gatewayUpstreams = all
    .filter((d) => d.name === "upstream" && (d.block ?? []).some((s) => s.name === "server" && /^(?:gateway(?::|$)|\S*:8765$)/.test(s.args[0] ?? "")))
    .map((d) => d.args[0]);
  return all.filter((server) => server.name === "server" && server.block).filter((server) => {
    const variables = new Map<string, string>();
    for (const d of server.block!) if (d.name === "set" && d.args[0]?.startsWith("$")) variables.set(d.args[0].slice(1), d.args[1] ?? "");
    return everyDirective(server.block!).filter((d) => d.name === "proxy_pass").some((d) => {
      const target = (d.args[0] ?? "").replace(/\$(\w+)/g, (whole, variable: string) => variables.get(variable) ?? whole);
      return GATEWAY_TARGET.test(target) || gatewayUpstreams.some((upstream) => target.startsWith(`http://${upstream}`));
    });
  });
}

/** The regex of an `if ($request_uri ~* "...") { return 400; }`, or null for any other directive. */
function refusalRegex(directive: Directive): string | null {
  const [variable, operator, regex, close] = directive.args;
  const body = directive.block ?? [];
  const returns400 = body.length === 1 && body[0]!.name === "return" && body[0]!.args.join(" ") === "400";
  if (directive.name !== "if" || directive.args.length !== 4 || variable !== "($request_uri" || operator !== "~*" || close !== ")" || !returns400) return null;
  return regex ?? null;
}

/** The refusals of a server block that come before its first location. */
function refusalsBeforeFirstLocation(server: Directive): string[] {
  const block = server.block ?? [];
  const firstLocation = block.findIndex((d) => d.name === "location");
  return (firstLocation < 0 ? block : block.slice(0, firstLocation)).map(refusalRegex).filter((regex): regex is string => regex !== null);
}

const configs = shippedNginxConfigs();
const web = configs.find((config) => config.source === "docker/web/nginx.conf");
const webServer = web ? gatewayServers(web)[0] : undefined;
/** The shipped rules as nginx applies them: a match answers 400. */
const shippedRules = (webServer ? refusalsBeforeFirstLocation(webServer) : []).map((regex) => new RegExp(regex, "i"));
const refusedBy = (target: string): number[] => shippedRules.flatMap((rule, index) => (rule.test(target) ? [index + 1] : []));

describe("nginx configs that proxy to the gateway", () => {
  it("are all found: the scan reads the deployment folders and the configs Dockerfiles write", () => {
    const sources = configs.map((config) => config.source);
    expect(sources).toContain("docker/web/nginx.conf");
    expect(sources).toContain("eval/e2e/env/nginx.conf");
    expect(sources).toContain("docker/browser-vnc/Dockerfile (/etc/nginx/conf.d/cdp.conf)");
    expect(webServer, "docker/web/nginx.conf has a server block that proxies to the gateway").toBeDefined();
  });

  it("refuse the four forms with 400 in every server block that proxies to the gateway, before its first location", () => {
    const servers = configs.flatMap((config) => gatewayServers(config).map((server) => ({ source: config.source, server })));
    expect(servers.length).toBeGreaterThan(0);
    for (const { source, server } of servers) {
      expect(refusalsBeforeFirstLocation(server), source).toEqual(RULES);
    }
  });
});

describe("what the web server writes down of a request", () => {
  const KEY = "eyJhbGci.eyJzdWIi.c2lnbmF0dXI";
  /** What a `map` makes of a value: its first regular expression that fits (nginx tries them in their order), else its default. */
  function mapped(name: string, value: string): string {
    const map = web?.directives.find((d) => d.name === "map" && d.args[1] === `$${name}`);
    const entries = (map?.block ?? []).map((d) => [d.name, d.args[0] ?? ""] as const);
    const hit = entries.find(([key]) => key === value) ?? entries.find(([key]) => key.startsWith("~") && new RegExp(key.slice(1)).test(value));
    if (!hit) return entries.some(([key, result]) => key === "default" && result === map?.args[0]) ? value : `no default in ${name}`;
    return hit[0].startsWith("~") ? value.replace(new RegExp(`${hit[0].slice(1)}.*$`), hit[1]) : hit[1];
  }

  it("is the path and the page it came from, both through a map", () => {
    const format = web?.directives.find((d) => d.name === "log_format")?.args.join("") ?? "";
    expect(format.match(/\$[a-z_]+/g)).toEqual(["$remote_addr", "$remote_user", "$time_local", "$request_method", "$logged_uri", "$server_protocol", "$status", "$body_bytes_sent", "$logged_referer", "$http_user_agent"]);
    expect(web?.directives.filter((d) => d.name === "map").map((d) => d.args)).toEqual([["$uri", "$logged_uri"], ["$http_referer", "$logged_referer"]]);
  });

  it.each([
    [`/api/workspace/site/~${KEY}/teil/a b.html`, "/api/workspace/site/~/teil/a b.html"],
    [`/api/workspace/site/~${KEY}`, "/api/workspace/site/~"],
    ["/api/workspace/site/Z2Vu/index.html", "/api/workspace/site/Z2Vu/index.html"],
    ["/assets/~index.js", "/assets/~index.js"],
  ])("%j as the path %j", (uri, logged) => {
    expect(mapped("logged_uri", uri)).toBe(logged);
  });

  it.each([
    [`http://localhost:3001/api/workspace/site/~${KEY}/teil/a%20b.html?v=2`, "http://localhost:3001/api/workspace/site/~/teil/a%20b.html"],
    [`http://localhost:3001/api/workspace/site/%7e${KEY}/index.html`, "http://localhost:3001/api/workspace/site/%7e/index.html"],
    [`http://localhost:3001/api/app/shop/?token=${KEY}`, "http://localhost:3001/api/app/shop/"],
    ["http://localhost:3001/stage", "http://localhost:3001/stage"],
    ["", "-"],
  ])("%j as the page it came from: %j", (referer, logged) => {
    expect(mapped("logged_referer", referer)).toBe(logged);
  });
});

describe("the rules on request targets, matched as nginx matches them", () => {
  it("refuse the three forms that reached /a2a/agents/<name> and /mcp through location /api/", () => {
    const forms: Array<[target: string, gatewayReads: string]> = [
      [`/api/..${BACKSLASH}a2a/agents/researcher`, "/a2a/agents/researcher"],
      ["//api/a2a/agents/researcher", "/a2a/agents/researcher"],
      ["/api/a%2Fb/../../mcp", "/mcp"],
    ];
    for (const [target, gatewayReads] of forms) {
      expect(new URL(target, "http://localhost").pathname, target).toBe(gatewayReads);
      expect(refusedBy(target), target).not.toEqual([]);
    }
  });

  // [target, the rules (1-4, in RULES' order) that refuse it]
  const TARGETS: Array<[string, number[]]> = [
    // A backslash, raw or escaped, and what else the URL parser rewrites or nginx cuts off.
    [`/api/..${BACKSLASH}a2a/agents/researcher`, [1]],
    ["/api/..%5Ca2a/agents/researcher", [1]],
    ["/api/..%5ca2a/agents/researcher", [1]],
    [`/ws/browser-vnc/x/..${BACKSLASH}..${BACKSLASH}..${BACKSLASH}mcp`, [1]],
    ["/api/x#/../../mcp", [1, 2]],
    ["/api/a b", [1]],
    ["/api/x\u0001y", [1]],
    // Dot segments, the dots and the slash before them also escaped.
    ["/api/a%2Fb/../../mcp", [2]],
    ["/api/a%2Fb/%2E%2E/%2e%2e/mcp", [2]],
    ["/api/.%2E/channels/slack/events", [2]],
    ["/api/x/..%2F..%2Fhealthz", [2]],
    ["/ws/browser-vnc/x/%2e%2e/%2e%2e/%2e%2e/a2a/v1", [2]],
    ["/api/x/.", [2]],
    ["/api/x/%2e", [2]],
    ["/api/x/..?token=t", [2]],
    // An empty first segment, its second slash also escaped.
    ["//api/a2a/agents/researcher", [3]],
    ["/%2Fapi/a2a/agents/researcher", [3, 4]],
    ["//x:99999/", [3]],
    // Further on it is a path like any other: nginx and the gateway both read it under /api/, and a
    // site login saved by its URL or a doubled slash in a served page has one.
    ["/api/x//readyz", []],
    ["/api/x/%2f/healthz", []],
    ["/api/sites/https%3A%2F%2Fshop.example%2F", []],
    ["/api/workspace/site/Z2VuZXJhdGVk//img/a.png", []],
    // An escaped slash in the first segment.
    ["/api%2Fmcp", [4]],
    ["/api%2F..%2Freadyz", [2, 4]],
    // What the dashboard sends.
    ["/", []],
    ["/assets/index-4f3a9c.js", []],
    ["/api/chat/stream", []],
    ["/api/workspace/site/Z2VuZXJhdGVk/a%20b.txt?token=t", []],
    ["/api/workspace/site/Z2VuZXJhdGVk/%C3%A4.html", []],
    ["/api/workspace/site/~eyJh.eyJz.c2ln/teil/zwei.html?v=2", []],
    ["/api/memory/a%2Fb", []],
    ["/api/files/.hidden", []],
    ["/api/files/..a", []],
    ["/api/files/a..", []],
    ["/api/files/...", []],
    [`/api/x?path=../../etc&a=//b&c=${BACKSLASH}d#e`, []],
    ["/ws?token=a.b.c", []],
    ["/ws/browser-vnc/3f2a9c?token=t", []],
    // A canonical path outside /api is no form problem: nginx routes it to the dashboard, not the gateway.
    ["/a2a/agents/researcher", []],
    ["/mcp", []],
  ];

  it.each(TARGETS)("%j is refused by rules %j", (target, rules) => {
    expect(shippedRules).toHaveLength(4);
    expect(refusedBy(target)).toEqual(rules);
  });
});
