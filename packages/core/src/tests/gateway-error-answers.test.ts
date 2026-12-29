import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

/**
 * THE ANSWER TO AN ERROR NO ROUTE EXPECTED (found in review, 2026-12-22): a fixed sentence with a code
 * for the caller, the error itself for the process log (gateway/error-answer.ts). The routes' side runs
 * against the whole gateway in read-routes-own-data.test.ts.
 */
const logged = vi.hoisted(() => [] as Array<{ fields: Record<string, unknown>; message: string }>);
vi.mock("../logger.js", async (importActual) => {
  const actual = await importActual<typeof import("../logger.js")>();
  return {
    ...actual,
    childLogger: (name: string) => (name === "gateway:route-error"
      ? { error: (fields: Record<string, unknown>, message: string) => { logged.push({ fields, message }); } }
      : actual.childLogger(name)),
  };
});

const { UNEXPECTED_ERROR, unexpectedErrorAnswer } = await import("../gateway/error-answer.js");
const { runWithRequestContext } = await import("../runtime/request-context.js");

beforeEach(() => { logged.length = 0; });

describe("unexpectedErrorAnswer", () => {
  const RAW = "EACCES: permission denied, open '/srv/data/secret-place'";
  const answerTo = async (err: unknown, status?: 404 | 502, around: (work: () => Promise<Response>) => Promise<Response> = (work) => work()) => {
    const app = new Hono();
    app.get("/api/things/:id", (c) => around(async () => unexpectedErrorAnswer(c, err, status)));
    const reply = await app.request("/api/things/an-id-of-someone");
    return { status: reply.status, text: await reply.text() };
  };

  it("answers with the fixed sentence and its code, and logs the error with the route it ended", async () => {
    const err = new Error(RAW);
    expect(await answerTo(err)).toEqual({ status: 500, text: JSON.stringify(UNEXPECTED_ERROR) });
    expect(logged.map((line) => line.fields)).toEqual([{ err, method: "GET", route: "/api/things/:id", status: 500 }]);
  });

  it("keeps the status a route answers with", async () => {
    expect(await answerTo("a thrown text", 502)).toEqual({ status: 502, text: JSON.stringify(UNEXPECTED_ERROR) });
    expect((await answerTo(new Error(RAW), 404)).status).toBe(404);
    expect(logged.map((line) => line.fields["status"])).toEqual([502, 404]);
  });

  it("keeps the sentence of a refusal that says what to change, and logs no error", async () => {
    const { KnowledgeBaseRegistryUnreadableError } = await import("../retrieval/knowledge-bases.js");
    const refusal = new KnowledgeBaseRegistryUnreadableError("the registry is not valid JSON");
    expect(await answerTo(refusal, 502)).toEqual({ status: 502, text: JSON.stringify({ error: refusal.message }) });
    const { ModelEndpointRefusedError } = await import("../providers/endpoint-policy.js");
    const kept = new ModelEndpointRefusedError({ source: "site", reason: "only hosts of this network", target: { purpose: "tts", baseUrl: "http://speech.example/v1" } } as never);
    expect(await answerTo(kept, 502)).toEqual({ status: 502, text: JSON.stringify({ error: kept.message }) });
    expect(logged).toEqual([]);
  });
});

// ── The routes that still answer with an error's own text ───────────────────────────────────────

/** Vitest runs from packages/core. */
const GATEWAY = resolve(process.cwd(), "src", "gateway");
const VERBS = new Set(["get", "post", "put", "patch", "delete", "all"]);

interface Source { rel: string; file: ts.SourceFile }

const sourceOf = (rel: string, text: string): Source => ({ rel, file: ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS) });

function gatewaySources(dir: string = GATEWAY): Source[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return gatewaySources(path);
    if (!entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) return [];
    return [sourceOf(relative(GATEWAY, path).replace(/\\/g, "/"), readFileSync(path, "utf8"))];
  });
}

/** Tells which variable a name in `sources` is: of these files alone, without a type of anything they import. */
function checkerOf(sources: readonly Source[]): ts.TypeChecker {
  const files = new Map(sources.map(({ rel, file }) => [rel, file]));
  const host: ts.CompilerHost = {
    getSourceFile: (name) => files.get(name),
    fileExists: (name) => files.has(name),
    readFile: (name) => files.get(name)?.text,
    writeFile: () => { /* nothing is emitted */ },
    getDefaultLibFileName: () => "lib.d.ts",
    getCurrentDirectory: () => "",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
  };
  return ts.createProgram([...files.keys()], { noLib: true, noResolve: true }, host).getTypeChecker();
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

/** The function a declaration names: `function f() …`, `const f = () => …`. */
function functionOf(declaration: ts.Node | undefined): ts.FunctionLikeDeclaration | undefined {
  if (!declaration) return undefined;
  if (ts.isFunctionDeclaration(declaration)) return declaration;
  const value = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  return value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) ? value : undefined;
}

/** `VERB /path` of the route whose registration `node` is in (`app.get("/api/x", …)`, or the constant that
 *  holds its path), else `function name` of the named function around it. */
function whereOf(node: ts.Node): string {
  let named = "";
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isCallExpression(at) && ts.isPropertyAccessExpression(at.expression) && VERBS.has(at.expression.name.text) && at.expression.expression.getText() === "app") {
      const [path] = at.arguments;
      if (path) return `${at.expression.name.text.toUpperCase()} ${ts.isStringLiteral(path) ? path.text : path.getText()}`;
    }
    if (!named && functionOf(at)) named = (at as ts.FunctionDeclaration | ts.VariableDeclaration).name?.getText() ?? "";
  }
  return `function ${named || "(none)"}`;
}

/** What an error or a refusal says beside its text. */
const NO_TEXT = new Set(["code", "status"]);
/** The calls that answer with their first argument. */
const ANSWERS = new Set(["json", "text", "body", "html", "newResponse", "end"]);

/** `=`, `??=`, `+=` and the others. */
const isAssignment = (kind: ts.SyntaxKind): boolean => kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;

/** The status as the source writes it (the higher of `a ? 404 : 400`), or undefined for any other. */
function literalStatus(node: ts.Expression): number | undefined {
  if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node)) return literalStatus(node.expression);
  if (ts.isConditionalExpression(node)) {
    const [a, b] = [literalStatus(node.whenTrue), literalStatus(node.whenFalse)];
    return a === undefined || b === undefined ? undefined : Math.max(a, b);
  }
  return ts.isNumericLiteral(node) ? Number(node.text) : undefined;
}

/** The status a statement sets for the answer after it: `c.status(n)`, `res.writeHead(n)`, `res.statusCode = n`. */
function statusSetBy(statement: ts.Statement): ts.Expression | undefined {
  if (!ts.isExpressionStatement(statement)) return undefined;
  const { expression } = statement;
  if (ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression) && ["status", "writeHead"].includes(expression.expression.name.text)) return expression.arguments[0];
  if (ts.isBinaryExpression(expression) && ts.isPropertyAccessExpression(expression.left) && expression.left.name.text === "statusCode") return expression.right;
  return undefined;
}

/** The last status set before `answer` in the blocks around it, within its function. */
function statusBefore(answer: ts.Node): ts.Expression | undefined {
  for (let at = answer; at.parent && !ts.isFunctionLike(at); at = at.parent) {
    const around = at.parent;
    if (!ts.isBlock(around) && !ts.isCaseOrDefaultClause(around)) continue;
    const before = around.statements.slice(0, around.statements.indexOf(at as ts.Statement)).reverse();
    for (const statement of before) {
      const set = statusSetBy(statement);
      if (set) return set;
    }
  }
  return undefined;
}

/** What `node` answers with when it is an answer, and its status (undefined for one the source does not write out). */
function answerOf(node: ts.Node): { body: ts.Expression; status: number | undefined } | undefined {
  if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return undefined;
  const [body, second] = node.arguments ?? [];
  if (!body) return undefined;
  const method = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : undefined;
  if (method === undefined ? !(ts.isNewExpression(node) && node.expression.getText() === "Response") : !ANSWERS.has(method)) return undefined;
  if (method !== "end" && second && !ts.isObjectLiteralExpression(second)) return { body, status: literalStatus(second) };
  const init = method !== "end" && second && ts.isObjectLiteralExpression(second)
    ? second.properties.find((entry) => entry.name?.getText() === "status")
    : undefined;
  if (init) return { body, status: ts.isPropertyAssignment(init) ? literalStatus(init.initializer) : undefined };
  const set = statusBefore(node);
  return { body, status: set ? literalStatus(set) : method === "end" ? undefined : 200 };
}

/**
 * Where the answers of `sources` carry an error's own text at a status of 500 or above, or at one the
 * source does not write out: an answer (ANSWERS, `new Response`) whose body names a variable that holds
 * an error or was made from one. An error is what a `catch`, a promise's rejection handler or an error
 * listener is given, and any parameter named `err` or `error`; what is made from it is followed through
 * declarations (destructured ones too), assignments and the parameters of the functions of these files.
 *
 * Not seen: what is said at 200 (a warning beside a list, an event of a stream) or at a 4xx, and a text a
 * function outside these files returns or one of these files leaves in a field of an object it was given.
 */
function rawAnswersOf(sources: readonly Source[]): string[] {
  const checker = checkerOf(sources);
  const variableOf = (name: ts.Identifier): ts.Symbol | undefined => (
    ts.isShorthandPropertyAssignment(name.parent) ? checker.getShorthandAssignmentValueSymbol(name.parent) : checker.getSymbolAtLocation(name)
  );
  /** The variables a name or a pattern declares, but those for an error's code or status. */
  const declaredBy = (name: ts.BindingName): ts.Symbol[] => (ts.isIdentifier(name)
    ? [variableOf(name) ?? []].flat()
    : name.elements.flatMap((element) => (ts.isOmittedExpression(element) || NO_TEXT.has((element.propertyName ?? element.name).getText()) ? [] : declaredBy(element.name))));
  /** The variables whose value may be in what `node` gives; a function gives what it returns. */
  const usedBy = (node: ts.Node): Set<ts.Symbol> => {
    const used = new Set<ts.Symbol>();
    const visit = (at: ts.Node): void => {
      if (ts.isFunctionLike(at)) {
        const body = "body" in at ? at.body : undefined;
        if (body && !ts.isBlock(body)) visit(body);
        else body?.forEachChild(visitReturns);
      } else if (ts.isPropertyAccessExpression(at)) {
        if (!NO_TEXT.has(at.name.text)) visit(at.expression);
      } else if (ts.isPropertyAssignment(at)) {
        visit(at.initializer);
      } else if (ts.isIdentifier(at)) {
        const variable = variableOf(at);
        if (variable) used.add(variable);
      } else at.forEachChild(visit);
    };
    const visitReturns = (at: ts.Node): void => {
      if (ts.isReturnStatement(at)) at.forEachChild(visit);
      else if (!ts.isFunctionLike(at)) at.forEachChild(visitReturns);
    };
    visit(node);
    return used;
  };
  const byName = new Map<string, ts.FunctionLikeDeclaration[]>();
  for (const { file } of sources) {
    for (const statement of file.statements) {
      for (const declaration of ts.isVariableStatement(statement) ? statement.declarationList.declarations : [statement]) {
        const fn = functionOf(declaration);
        const name = fn && (declaration as ts.FunctionDeclaration | ts.VariableDeclaration).name?.getText();
        if (name) byName.set(name, [...byName.get(name) ?? [], fn]);
      }
    }
  }
  /** The functions of these files `callee` may be: itself, the one declared around it, or an imported one by its name. */
  const functionsOf = (callee: ts.Expression): ts.FunctionLikeDeclaration[] => {
    if (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) return [callee];
    if (!ts.isIdentifier(callee)) return [];
    const own = functionOf(variableOf(callee)?.declarations?.[0]);
    return own ? [own] : byName.get(callee.text) ?? [];
  };

  const errors = new Set<ts.Symbol>();
  const flows: Array<{ from: Set<ts.Symbol>; to: ts.Symbol[] }> = [];
  const answers: Array<{ uses: Set<ts.Symbol>; where: string }> = [];
  const isError = (name: ts.BindingName | undefined): void => { if (name) for (const variable of declaredBy(name)) errors.add(variable); };
  for (const { rel, file } of sources) {
    walk(file, (node) => {
      if (ts.isCatchClause(node)) isError(node.variableDeclaration?.name);
      if (ts.isParameter(node) && /^(err|error)$/.test(node.name.getText())) isError(node.name);
      if (ts.isVariableDeclaration(node) && node.initializer) flows.push({ from: usedBy(node.initializer), to: declaredBy(node.name) });
      if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind) && ts.isIdentifier(node.left)) {
        flows.push({ from: usedBy(node.right), to: declaredBy(node.left) });
      }
      if (ts.isCallExpression(node)) {
        const [first, second] = node.arguments;
        const method = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : "";
        const ofErrors = method === "catch" || method === "onError" ? first
          : method === "then" || (["on", "once"].includes(method) && first && ts.isStringLiteral(first) && first.text === "error") ? second : undefined;
        if (ofErrors) for (const handler of functionsOf(ofErrors)) isError(handler.parameters[0]?.name);
        for (const { parameters } of functionsOf(node.expression)) {
          for (const [index, given] of node.arguments.entries()) {
            const parameter = parameters[index];
            if (parameter) flows.push({ from: usedBy(given), to: declaredBy(parameter.name) });
          }
        }
      }
      const answer = answerOf(node);
      if (answer && (answer.status === undefined || answer.status >= 500)) answers.push({ uses: usedBy(answer.body), where: `${rel} ${whereOf(node)}` });
    });
  }
  const holdsError = (variables: Set<ts.Symbol>): boolean => [...variables].some((variable) => errors.has(variable));
  for (let size = -1; size !== errors.size;) {
    size = errors.size;
    for (const { from, to } of flows) if (holdsError(from)) for (const variable of to) errors.add(variable);
  }
  return answers.filter(({ uses }) => holdsError(uses)).map(({ where }) => where);
}

/**
 * What still answers with an error's own text at a 5xx, with the number of such answers and why. Only a
 * route that writes, which takes the operator rank under multi-user auth, or one an admin alone calls may
 * stand here. THIS LIST ONLY GETS SHORTER: a new catch answers through unexpectedErrorAnswer, or tells
 * the errors it knows apart and gives those a 4xx, and an entry goes when its route does.
 */
const STILL_RAW: ReadonlyArray<{ why: string; answers: Readonly<Record<string, number>> }> = [
  {
    why: "write: saves a setting; the operator who saves it reads why nothing was written",
    answers: {
      "index.ts PUT /api/model-endpoints/config": 1,
      "index.ts PUT /api/multimodal/config": 1,
      "index.ts PUT /api/orchestration/config": 1,
      "index.ts PUT /api/effort/config": 1,
      "index.ts PUT /api/skill-library/config": 1,
      "index.ts PUT /api/retrieval/document-rag/config": 1,
      "index.ts POST /api/config-assistant/proposals": 1,
      "index.ts POST /api/config-assistant/proposals/:id/apply": 1,
      "sub-agent-routes.ts PATCH /api/agents/:name/model": 2,
    },
  },
  {
    why: "write: connects a tool server; the operator who set it up reads what the server said",
    answers: {
      "index.ts POST /api/mcp/servers": 1,
      "index.ts PATCH /api/mcp/servers/:id": 1,
      "index.ts POST /api/mcp/servers/:id/reconnect": 1,
    },
  },
  {
    why: "write: takes the page's file or text to the store, a model or a speech service; the page shows what that said of it",
    answers: {
      "index.ts POST /api/multimodal/persist-attachment": 1,
      "index.ts POST /api/multimodal/file-to-markdown": 2,
      "index.ts POST /api/multimodal/transcribe": 1,
      "index.ts POST /api/multimodal/tts": 1,
      "index.ts POST /api/multimodal/tts/warm": 1,
      "index.ts POST /api/multimodal/summarize-for-speech": 1,
      "index.ts POST /api/multimodal/analyze-image": 1,
      "index.ts POST /api/multimodal/generate-image": 1,
      "index.ts POST /api/multimodal/voices/save": 1,
      "index.ts DELETE /api/multimodal/voices/:id": 1,
      // Of the routes that clone, design, train and delete a voice.
      "index.ts function hubVoiceFailure": 2,
    },
  },
  {
    why: "write: changes a knowledge base; the crawler's and the registry's refusals have no type of their own",
    answers: {
      "knowledge-base-routes.ts POST /api/knowledge-bases": 1,
      "knowledge-base-routes.ts PATCH /api/knowledge-bases/:id": 1,
      "knowledge-base-routes.ts DELETE /api/knowledge-bases/:id": 1,
      "knowledge-base-routes.ts POST /api/knowledge-bases/:id/crawl": 1,
      "knowledge-base-routes.ts POST /api/knowledge-bases/:id/cancel": 1,
    },
  },
  {
    why: "write: changes a skill; the store's refusals (a patch that matches nothing, a file too large) have no type of their own",
    answers: {
      "skill-routes.ts POST /api/skills": 1,
      "skill-routes.ts PUT /api/skills/:slug": 1,
      "skill-routes.ts DELETE /api/skills/:slug": 1,
      "skill-routes.ts POST /api/skills/:slug/patch": 1,
      "skill-routes.ts POST /api/skills/:slug/rollback": 1,
      "skill-routes.ts POST /api/skills/:slug/support-file": 1,
      "skill-routes.ts DELETE /api/skills/:slug/support-file": 1,
      "skill-routes.ts POST /api/skills/:slug/pin": 1,
      "skill-routes.ts POST /api/skills/:slug/unpin": 1,
      "skill-routes.ts POST /api/skills/:slug/archive": 1,
    },
  },
  {
    why: "write: runs a task for another agent or gateway, which learns why its task failed",
    answers: {
      "federation-router.ts POST /api/federation/delegate": 1,
      // POST /a2a, which the gateway answers before its routes.
      "index.ts function createGateway": 1,
    },
  },
  {
    why: "write, for an admin alone: moves the accounts the setup left into the account store",
    answers: { "account-migration-routes.ts POST ACCOUNT_MIGRATION_ROUTE": 1 },
  },
];

/**
 * What the scan finds and is no error's own text: a refusal the code wrote for the caller, told from
 * other errors by its type, which the scan cannot see. It answers for routes that read as well.
 */
const TYPED_REFUSALS: Readonly<Record<string, number>> = {
  // isWordedRefusal.
  "error-answer.ts function unexpectedErrorAnswer": 1,
};

describe("the gateway's answers that carry an error's own text", () => {
  const listed = STILL_RAW.flatMap(({ answers }) => Object.keys(answers));

  it("are the listed ones, no more and no fewer", () => {
    const found: Record<string, number> = {};
    for (const where of rawAnswersOf(gatewaySources())) found[where] = (found[where] ?? 0) + 1;
    expect(found).toEqual(Object.assign({}, TYPED_REFUSALS, ...STILL_RAW.map(({ answers }) => answers)));
  });

  it("are none of a route that reads", () => {
    expect(listed.filter((key) => / (GET|ALL) /.test(key))).toEqual([]);
    // A listed function answers for the routes that call it: those write too.
    const functions = new Set(listed.flatMap((key) => / function (\w+)$/.exec(key)?.[1] ?? []));
    const readers: string[] = [];
    for (const { rel, file } of gatewaySources()) {
      walk(file, (node) => {
        if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || !functions.has(node.expression.text)) return;
        const where = whereOf(node);
        if (!/^(POST|PUT|PATCH|DELETE) /.test(where) && !functions.has(where.replace(/^function /, ""))) readers.push(`${rel} ${where} calls ${node.expression.text}`);
      });
    }
    expect(readers).toEqual([]);
  });

  it("are found by the scan in the shapes a route writes them", () => {
    const scan = (body: string, beside = "") => rawAnswersOf([sourceOf("x.ts", `${beside} function register(app) { app.get("/x", async (c) => { ${body} }); }`)]);
    const HIT = ["x.ts GET /x"];
    expect(scan("try { a(); } catch (err) { return c.json({ error: err.message }, 500); }")).toEqual(HIT);
    expect(scan("try { a(); } catch (e) { const text = String(e); return c.text(`Failed: ${text}`, 502); }")).toEqual(HIT);
    expect(scan("try { a(); } catch (error) { const mapped = map(error); return c.json({ error: mapped.message }, mapped.status); }")).toEqual(HIT);
    expect(scan("try { a(); } catch (err) { return new Response(JSON.stringify({ error: String(err) }), { status: 503 }); }")).toEqual(HIT);
    expect(scan("try { a(); } catch (err) { res.writeHead(500, {}); res.end(String(err)); }")).toEqual(HIT);
    expect(scan("return a().catch((err) => c.json({ error: err.message }, 500));")).toEqual(HIT);
    // The other ways to answer, and to say the status.
    expect(scan("try { a(); } catch (err) { return c.body(String(err), 500); }")).toEqual(HIT);
    expect(scan("try { a(); } catch (err) { return c.html(`<p>${err}</p>`, 500); }")).toEqual(HIT);
    expect(scan("try { a(); } catch (err) { return c.json({ error: err.message }, { status: 500 }); }")).toEqual(HIT);
    expect(scan("try { a(); } catch (err) { c.status(500); return c.json({ error: err.message }); }")).toEqual(HIT);
    expect(scan("try { a(); } catch (err) { c.status(500); if (b) { return c.json({ error: err.message }); } }")).toEqual(HIT);
    expect(scan("try { a(); } catch (err) { res.statusCode = 500; res.end(String(err)); }")).toEqual(HIT);
    // The text under another name.
    expect(scan("try { a(); } catch (err) { const { message } = err as Error; return c.json({ error: message }, 500); }")).toEqual(HIT);
    expect(scan("try { a(); } catch ({ message }) { return c.json({ error: message }, 500); }")).toEqual(HIT);
    expect(scan("let text = ''; try { a(); } catch (e) { text = String(e); } if (text) return c.json({ error: text }, 500);")).toEqual(HIT);
    expect(scan("const text = await a().catch((e) => e.message); return c.json({ error: text }, 500);")).toEqual(HIT);
    // A rejection, a listener and a helper, whatever they call the error.
    expect(scan("return a().catch((e) => c.json({ error: e.message }, 500));")).toEqual(HIT);
    expect(scan("return a().then((all) => c.json(all), (reason) => c.json({ error: reason.message }, 500));")).toEqual(HIT);
    expect(scan("a().on('error', (cause) => { res.writeHead(502); res.end(cause.message); });")).toEqual(HIT);
    const HELPER = "x.ts function fail";
    expect(scan("try { a(); } catch (e) { return fail(c, e); }", "function fail(c, cause) { return c.json({ error: cause.message }, 500); }")).toEqual([HELPER]);
    expect(scan("try { a(); } catch (e) { return fail(c, String(e)); }", "const fail = (c, text) => c.json({ error: text }, 500);")).toEqual([HELPER]);

    // A known reason at a 4xx, the shared answer, a fixed sentence and an error's code are none.
    expect(scan("try { a(); } catch (err) { if (known(err)) return c.json({ error: err.message }, err.gone ? 404 : 400); return unexpectedErrorAnswer(c, err); }")).toEqual([]);
    expect(scan("try { a(); } catch (err) { log.error({ err }); return c.json({ error: 'It failed.', code: err.code }, 500); }")).toEqual([]);
    expect(scan("try { a(); } catch (err) { const { code } = err; return c.json({ error: 'It failed.', code }, 500); }")).toEqual([]);
    expect(scan("try { a(); } catch (err) { c.status(404); return c.json({ error: err.message }); }")).toEqual([]);
    // Nor is another variable of the same name, or a call that only handles an error on its way.
    expect(scan("try { a(); } catch (err) { log(err); } { const err = 'It failed.'; return c.json({ error: err }, 500); }")).toEqual([]);
    expect(scan("const all = await a(() => { try { b(); } catch (err) { log(err); } }); return c.json({ all }, 503);")).toEqual([]);
  });
});
