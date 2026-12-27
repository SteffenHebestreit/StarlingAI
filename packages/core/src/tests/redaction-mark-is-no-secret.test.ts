/**
 * THE MARK OF A CUT-OUT SECRET NEVER TAKES THE SECRET'S PLACE.
 *
 * An agent that reads a file with a key in it reads "[REDACTED:secret]" where the key stands
 * (guardrails/output.ts). The maintaining agent changed one line of a scene that way and wrote the
 * whole file back. The mark became the scene's webhook key: 17 characters, so long enough for one,
 * the same on every installation and written down in this repository. The real caller got a 401, and
 * anybody who reached the gateway could start the scene. So the write is refused with the way to
 * make the change, a save puts the stored key back, nothing saves the mark as a key, and the gateway
 * takes it for none. The other doors that ask for a shared secret: channel-pairing.test.ts,
 * a2a-tasks-send-caller-identity.test.ts and approval-channel-withdraw.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRODUCT } from "../product/index.js";

const SCENE_KEY = "wh-made-up-7f3a9c21e8d54b60";
const JOB_KEY = "jh-made-up-55e0b1c2d3f4a596";
const MARK = "[REDACTED:secret]";
const ENV_KEYS = ["SAI_CONFIG_PATH", "SAI_MUTABLE_CONFIG_PATH", "SAI_MASTER_KEY", "SAI_CRED_STORE", "SAI_AUDIT_LOG", "SAI_LOST_WEBHOOK_KEY", "SAI_LOST"];

const scene = (webhookKey: string, task = "Write the report.") => ({ description: "A weekly report.", task, webhookKey });
const job = (webhookKey: string) => ({ description: "The weekly job.", steps: [{ scene: "weekly_report" }], triggers: [{ type: "api" as const, webhookKey }] });

let root = "";
let workspace = "";
let shard = "";
/** The runtime overlay, where a save makes an entry live: it outranks the shards. */
let overlay = "";
let mods: {
  config: typeof import("../config/loader.js");
  registry: typeof import("../tools/registry.js");
  context: typeof import("../runtime/request-context.js");
  scan: typeof import("../guardrails/output.js");
  keys: typeof import("../gateway/webhook-keys.js");
  scenes: typeof import("../credentials/scenes.js");
  jobs: typeof import("../credentials/jobs.js");
  validate: typeof import("../config/validate-workspace.js");
};

/** The gateway's config: these scenes and jobs, and nothing of what an earlier test saved. */
const configure = (scenes: Record<string, unknown>, jobs: Record<string, unknown>, more: Record<string, unknown> = {}) => {
  writeFileSync(join(root, "config", "10-test.json"), JSON.stringify({ gateway: { jwtSecret: "j".repeat(40) }, workspacePath: workspace, scenes, jobs, ...more }), "utf8");
  rmSync(overlay, { force: true });
  mods.config.resetConfigForTests();
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "sai-redaction-mark-"));
  workspace = join(root, "workspace");
  shard = join(workspace, "scenes", "10-weekly.jsonc");
  overlay = join(root, "runtime", "overlay.json");
  for (const dir of ["config", "workspace/agents", "workspace/scenes", "workspace/jobs"]) mkdirSync(join(root, dir), { recursive: true });
  process.env["SAI_CONFIG_PATH"] = join(root, "config");
  process.env["SAI_MUTABLE_CONFIG_PATH"] = overlay;
  process.env["SAI_MASTER_KEY"] = "m".repeat(32);
  process.env["SAI_CRED_STORE"] = join(root, PRODUCT.stateDirName, "credentials.enc");
  process.env["SAI_AUDIT_LOG"] = join(root, "audit.jsonl");
  vi.resetModules();
  await import("../tools/filesystem.js");
  await import("../tools/document-output.js");
  await import("../tools/spreadsheet.js");
  await import("../tools/office-output.js");
  await import("../tools/artifact-emitters.js");
  await import("../tools/website.js");
  await import("../tools/swarm-authoring-tools.js");
  await import("../tools/kubernetes.js");
  await import("../tools/terraform.js");
  await import("../tools/ansible.js");
  await import("../tools/ansible-task.js");
  await import("../tools/grafana.js");
  await import("../tools/ssh.js");
  await import("../tools/ssh-upload.js");
  await import("../tools/http-request.js");
  mods = {
    config: await import("../config/loader.js"),
    registry: await import("../tools/registry.js"),
    context: await import("../runtime/request-context.js"),
    scan: await import("../guardrails/output.js"),
    keys: await import("../gateway/webhook-keys.js"),
    scenes: await import("../credentials/scenes.js"),
    jobs: await import("../credentials/jobs.js"),
    validate: await import("../config/validate-workspace.js"),
  };
});

beforeEach(() => {
  configure({ weekly_report: scene(SCENE_KEY) }, { weekly_job: job(JOB_KEY) });
  writeFileSync(shard, `${JSON.stringify({ scenes: { weekly_report: scene(SCENE_KEY) } }, null, 2)}\n`, "utf8");
});

afterAll(async () => {
  await (await import("../audit/logger.js")).flushAuditLog();
  mods.config.resetConfigForTests();
  for (const key of ENV_KEYS) delete process.env[key];
  rmSync(root, { recursive: true, force: true });
});

/** Runs a tool as the maintaining agent does, which works on the scenes and jobs themselves. */
const run = (tool: string, args: Record<string, unknown>) =>
  mods.context.runWithRequestContext({ workspaceScope: "full" }, () => mods.registry.getTool(tool)!.execute(args, { sessionId: "s", workspacePath: workspace }));
/** The file as an agent is shown it. */
const shown = (text: string) => mods.scan.scanOutput(text, { surface: "tool_output" }).redacted ?? text;

describe("a file with a secret in it, read and written back by an agent", () => {
  it("is not overwritten with the mark in the secret's place, and the answer names the way to change it", async () => {
    const before = readFileSync(shard, "utf8");
    const read = shown(before);
    expect(read).toContain(`"webhookKey": "${MARK}"`);

    const written = await run("write_file", { path: "scenes/10-weekly.jsonc", content: read.replace("Write the report.", "Write the short report.") });

    expect(written).toMatchObject({ success: false });
    expect(written.error).toContain("edit_file");
    expect(readFileSync(shard, "utf8")).toBe(before);

    // The way it names keeps the key.
    const edited = await run("edit_file", { path: "scenes/10-weekly.jsonc", old_string: "Write the report.", new_string: "Write the short report." });
    expect(edited).toMatchObject({ success: true });
    expect(readFileSync(shard, "utf8")).toBe(before.replace("Write the report.", "Write the short report."));
  });

  it("may be replaced by a text without the mark, and a text with the mark may replace a file that holds no secret", async () => {
    expect(await run("write_file", { path: "scenes/10-weekly.jsonc", content: "{}\n" })).toMatchObject({ success: true });

    const report = "generated/log-report.md";
    expect(await run("write_file", { path: report, content: "# Log\n\nNothing yet.\n" })).toMatchObject({ success: true });
    expect(await run("write_file", { path: report, content: `# Log\n\nThe call with ${MARK} failed.\n` })).toMatchObject({ success: true });
    // The mark in the file is text of the file by now, no secret behind it.
    expect(await run("write_file", { path: report, content: `# Log\n\nThe call with ${MARK} failed twice.\n` })).toMatchObject({ success: true });
  });

  it("answers an edit aimed at the mark with what stands there", async () => {
    const missed = await run("edit_file", { path: "scenes/10-weekly.jsonc", old_string: `"webhookKey": "${MARK}"`, new_string: `"webhookKey": "$WEEKLY_KEY"` });
    expect(missed).toMatchObject({ success: false });
    expect(missed.error).toContain("the file holds the original there");

    // The way it names replaces the original.
    const whole = shown(readFileSync(shard, "utf8")).replace(MARK, "$WEEKLY_KEY");
    expect(await run("write_file", { path: "scenes/10-weekly.jsonc", content: whole })).toMatchObject({ success: true });
    expect(JSON.parse(readFileSync(shard, "utf8")).scenes.weekly_report.webhookKey).toBe("$WEEKLY_KEY");

    // Neither text stands in the file as the agent is shown it: the mark is not why it was missed.
    writeFileSync(shard, `${JSON.stringify({ scenes: { weekly_report: scene(SCENE_KEY) } }, null, 2)}\n`, "utf8");
    for (const old_string of ["no such text", `"webhookKey":  "${MARK}"`]) {
      const other = await run("edit_file", { path: "scenes/10-weekly.jsonc", old_string, new_string: "x" });
      expect(other.error).toBe("old_string not found in file.");
    }
  });

  const HANDOVER = "# Handover\n\nGuest WiFi password: made-up-wifi-2026\nContact: Robin\n";
  const LOGINS = "service,key\nmail,wh-made-up-7f3a9c21e8d54b60\n";

  it("is not lost to the other tools that write a text over it", async () => {
    await run("write_file", { path: "generated/handover.md", content: HANDOVER });
    const document = await run("generate_document", { content: shown(HANDOVER).replace("Robin", "Casey"), output_file: "generated/handover.md" });
    expect(document).toMatchObject({ success: false });
    expect(document.error).toContain("edit_file");
    expect(document.error).toContain("If what stands there is meant to go, write the new text in the mark's place");
    expect(readFileSync(join(workspace, "generated/handover.md"), "utf8")).toBe(HANDOVER);

    const rows = [{ service: "mail", key: MARK }, { service: "wiki", key: "none" }];
    await run("write_file", { path: "generated/logins.csv", content: LOGINS });
    const table = await run("spreadsheet_write", { path: "generated/logins.csv", sheets: [{ name: "Logins", rows }] });
    expect(table).toMatchObject({ success: false });
    expect(table.error).toContain("edit_file");
    expect(readFileSync(join(workspace, "generated/logins.csv"), "utf8")).toBe(LOGINS);

    // edit_file changes no workbook, so another way is named.
    const book = { path: "generated/logins.xlsx", sheets: [{ name: "Logins", rows: [{ service: "mail", key: SCENE_KEY }] }] };
    expect(await run("spreadsheet_write", book)).toMatchObject({ success: true });
    const before = readFileSync(join(workspace, "generated/logins.xlsx"));
    const replaced = await run("spreadsheet_write", { ...book, sheets: [{ name: "Logins", rows }] });
    expect(replaced).toMatchObject({ success: false });
    expect(replaced.error).toContain("Write your rows to a new file instead");
    expect(readFileSync(join(workspace, "generated/logins.xlsx")).equals(before)).toBe(true);
  });

  it("is said to be missing where a text with the mark is written: a new file, the second part of one, a document", async () => {
    const copy = await run("write_file", { path: "generated/handover-2027.md", content: shown(HANDOVER) });
    const part = await run("write_file", { path: "generated/handover-2027.md", content: `The key is ${MARK}.\n`, mode: "append" });
    const document = await run("generate_document", { content: shown(HANDOVER), output_file: "generated/handover-2028.md" });
    const table = await run("spreadsheet_write", { path: "generated/logins-2027.csv", sheets: [{ name: "Logins", rows: [{ key: MARK }] }] });
    for (const written of [copy, part, document, table]) {
      expect(written).toMatchObject({ success: true });
      expect(written.output).toContain("The secret itself is not in this file");
    }
    expect((await run("write_file", { path: "generated/plain.md", content: "# Plain\n\n[REDACTED] took part.\n" })).output).toBe("File written: generated/plain.md (31 chars)");
  });

  // Asked to change one date in a Word file, an agent reads it and hands the whole text to generate_docx: the password
  // was gone, and the answer said "DOCX saved".
  const WIFI = "Guest WiFi password: made-up-wifi-2026";
  const NEW_FILE = "Write the document to a new file instead";
  it.each<[string, string, string, (name: string, line: string) => Record<string, unknown>, string]>([
    ["a Word file made from text", "generate_docx", ".docx", (name, line) => ({ title: "Handover", content: `${line}\n\nContact: Robin`, output_file: `${name}.docx` }), NEW_FILE],
    ["a Word file made from blocks", "generate_docx", ".docx", (name, line) => ({ blocks: [{ type: "bullets", items: [line, "Contact: Robin"] }], output_file: `${name}.docx` }), NEW_FILE],
    ["a PowerPoint file", "generate_pptx", ".pptx", (name, line) => ({ slides: [{ title: "Guests", bullets: [line, "Contact: Robin"] }], output_file: `${name}.pptx` }), NEW_FILE],
    ["the speaker notes of a PowerPoint file", "generate_pptx", ".pptx", (name, line) => ({ slides: [{ title: "Guests", bullets: ["Contact: Robin"], notes: line }], output_file: `${name}.pptx` }), NEW_FILE],
    ["an SVG file", "generate_svg", ".svg", (name, line) => ({ svg: `<text>${line}</text>`, output_file: `${name}.svg` }), "edit_file"],
    ["a page of a site", "generate_website", "/index.html", (name, line) => ({ outputDir: name, title: "Handover", pages: [{ path: "index.html", title: "Guests", content: line }] }), "edit_file"],
    ["the footer of a site", "generate_website", "/index.html", (name, line) => ({ outputDir: name, title: "Handover", footer: line, pages: [{ path: "index.html", title: "Guests", content: "Ask Robin." }] }), "edit_file"],
    ["a text file of a site", "generate_website", "/guests.txt", (name, line) => ({ outputDir: name, title: "Handover", pages: [{ path: "index.html", title: "Guests", content: "Ask Robin." }], assets: [{ path: "guests.txt", content: line }] }), "edit_file"],
    ["a presentation", "generate_presentation", "/index.html", (name, line) => ({ outputDir: name, title: "Handover", slides: [{ title: "Guests", bullets: [line] }] }), "edit_file"],
  ])("is not lost to the tool that makes anew %s", async (what, tool, ending, args, otherWay) => {
    const name = `generated/${what.replaceAll(" ", "-")}`;
    expect(await run(tool, args(name, WIFI))).toMatchObject({ success: true });
    const before = readFileSync(join(workspace, name + ending));
    expect(shown((await run("read_file", { path: name + ending })).output)).toContain("[REDACTED:password_kv]");

    const written = await run(tool, args(name, shown(WIFI)));
    expect(written).toMatchObject({ success: false });
    expect(written.error).toContain(`'${name}${ending}' holds a secret`);
    expect(written.error).toContain(otherWay);
    expect(readFileSync(join(workspace, name + ending)).equals(before)).toBe(true);

    // Under another name it is written, and the answer says what is missing there.
    const copy = await run(tool, args(`${name}-2027`, shown(WIFI)));
    expect(copy).toMatchObject({ success: true });
    expect(copy.output).toContain("The secret itself is not in this file");
    const removed = await run(tool, args(name, "Guest WiFi password: (removed)"));
    expect(removed).toMatchObject({ success: true });
    expect(removed.output).not.toContain("NOTE");
  });

  it("keeps a whole site as it was where one of its pages holds a secret, and changes the pages beside it", async () => {
    const site = (start: string, guests: string) => ({ outputDir: "generated/two-pages", title: "Handover", pages: [
      { path: "index.html", title: "Start", content: start },
      { path: "guests.html", title: "Guests", content: guests },
    ] });
    const start = () => readFileSync(join(workspace, "generated/two-pages/index.html"), "utf8");
    expect(await run("generate_website", site("Old text.", WIFI))).toMatchObject({ success: true });

    const written = await run("generate_website", site("New text.", shown(WIFI)));
    expect(written).toMatchObject({ success: false });
    expect(written.error).toContain("'generated/two-pages/guests.html' holds a secret");
    expect(written.error).toContain("None of the other files was written either.");
    expect(start()).toContain("Old text.");

    // The mark in a page that holds no secret destroys none.
    expect(await run("generate_website", site(`The log said ${MARK}.`, "Ask Robin."))).toMatchObject({ success: true });
    expect(start()).toContain(MARK);
  });
});

// A deployment read back, one line of it changed and applied again: the mark became the password in the cluster.
describe("a text with the mark in it that would go to another system", () => {
  const line = `password: ${MARK}`;
  const plain = "password: (removed)";
  it.each<[string, string, (text: string) => Record<string, unknown>]>([
    ["a manifest", "kubectl_apply", (text) => ({ inlineManifest: text })],
    ["the values of a chart", "helm_upgrade", (text) => ({ release: "shop", chart: "./shop", valuesFiles: [{ filename: "values.yaml", content: text }] })],
    ["one value of a chart", "helm_upgrade", (text) => ({ release: "shop", chart: "./shop", setValues: { "db.password": text } })],
    ["a Terraform file", "terraform_exec", (text) => ({ action: "apply", configFiles: { "main.tf": text } })],
    ["a Terraform variable", "terraform_exec", (text) => ({ action: "apply", variables: { db: text } })],
    ["a playbook", "ansible_playbook", (text) => ({ playbookYaml: text })],
    ["what an Ansible module is told", "ansible_task", (text) => ({ module: "copy", moduleArgs: `dest=/etc/shop.conf content='${text}'` })],
    ["a dashboard", "grafana_dashboard_apply", (text) => ({ dashboard: { title: "Shop", links: [{ url: text }] } })],
    ["an alert rule", "grafana_alert_apply", (text) => ({ rule: { title: "Shop", annotations: { note: text } } })],
    ["a command on a server", "ssh_exec", (text) => ({ host: "server.example", command: `echo '${text}' > /etc/shop.conf` })],
    ["a stored entry of a web service", "http_request", (text) => ({ url: "https://shop.example/settings", method: "put", body: text })],
  ])("%s is not handed on, and nobody is asked to approve it", async (_what, tool, args) => {
    const asked = vi.fn(async () => false);
    const context = { sessionId: "s", workspacePath: workspace, userRole: "admin", approvalCallback: asked };

    const refused = await mods.registry.executeTool(tool, args(line), context);
    expect(refused).toMatchObject({ success: false });
    expect(refused.error).toContain("Not carried out: what you wrote holds [REDACTED:…]");
    expect(asked).not.toHaveBeenCalled();

    expect(await mods.registry.getTool(tool)!.refuse!(args(plain), context)).toBeUndefined();
  });

  it.each<[string, string, Record<string, unknown>]>([
    ["a manifest", "kubectl_apply", { manifestPath: "generated/shop/shop.yaml" }],
    ["the values of a chart", "helm_upgrade", { release: "shop", chart: "./shop", valuesFiles: ["generated/shop/shop.yaml"] }],
    ["a playbook", "ansible_playbook", { playbookPath: "generated/shop/shop.yaml" }],
    ["a playbook of a project", "ansible_playbook", { projectDir: "generated/shop", playbookPath: "shop.yaml" }],
    ["an upload", "ssh_upload", { host: "server.example", sourcePath: "generated/shop/shop.yaml", destinationPath: "/etc/shop.yaml" }],
  ])("%s in a file of the workspace is not either", async (_what, tool, args) => {
    const context = { sessionId: "s", workspacePath: workspace };
    const refusal = () => mods.registry.getTool(tool)!.refuse!(args, context);
    mkdirSync(join(workspace, "generated/shop"), { recursive: true });
    writeFileSync(join(workspace, "generated/shop/shop.yaml"), `${line}\n`, "utf8");
    expect(await refusal()).toMatch(/Not carried out: the file 'generated\/shop\/shop\.yaml' holds \[REDACTED:…\]/);

    writeFileSync(join(workspace, "generated/shop/shop.yaml"), `${plain}\n`, "utf8");
    expect(await refusal()).toBeUndefined();
    // The tool itself says that there is no such file.
    rmSync(join(workspace, "generated/shop/shop.yaml"));
    expect(await refusal()).toBeUndefined();
  });

  it("is not looked for in a large file, which would have to be read whole for it", async () => {
    mkdirSync(join(workspace, "generated/film"), { recursive: true });
    const upload = { host: "server.example", sourcePath: "generated/film/film.mp4", destinationPath: "/srv/film.mp4" };
    const refusal = () => mods.registry.getTool("ssh_upload")!.refuse!(upload, { sessionId: "s", workspacePath: workspace });
    writeFileSync(join(workspace, upload.sourcePath), line, "utf8");
    expect(await refusal()).toContain("film.mp4");
    writeFileSync(join(workspace, upload.sourcePath), line + " ".repeat(2 * 1024 * 1024), "utf8");
    expect(await refusal()).toBeUndefined();
  });

  it("may be reported with a POST, such as a line of a log", async () => {
    const report = { url: "https://chat.example/hook", method: "POST", body: `The call with ${MARK} failed.` };
    expect(await mods.registry.getTool("http_request")!.refuse!(report, { sessionId: "s", workspacePath: workspace })).toBeUndefined();
  });
});

describe("saving a scene, a job or an agent with the mark in it", () => {
  // Told to change the shard with edit_file, the agent did, and nothing changed: the entry an earlier
  // save had put into the runtime overlay outranks the shard, and every step reported success.
  it("puts the stored secret back where the text was handed back as it was shown, and takes the change", async () => {
    const prompt = "Call the report server with password: made-up-server-31, then write.";
    configure(
      { kept_scene: scene(SCENE_KEY), weekly_report: scene("wh-made-up-of-another-scene") },
      { kept_job: job(JOB_KEY) },
      { subAgents: { kept_agent: { description: "Writes reports.", systemPrompt: prompt, maxIterations: 4 } } },
    );
    const saves = [
      ["swarm_save_scene", "kept_scene", scene(MARK, "Write the short report.")],
      ["swarm_save_job", "kept_job", { ...job(MARK), description: "The short job." }],
      ["swarm_define_agent", "kept_agent", { description: "Writes short reports.", systemPrompt: shown(prompt), maxIterations: 4 }],
    ] as const;
    expect(saves[2][2].systemPrompt).toContain("[REDACTED:password_kv]");
    for (const [tool, name, definition] of saves) {
      const saved = await run(tool, { name, definition, overwrite: true });
      expect(saved).toMatchObject({ success: true });
      expect(saved.output).not.toContain("made-up");
    }

    const live = mods.config.getConfig();
    expect(live.scenes["kept_scene"]).toMatchObject({ task: "Write the short report.", webhookKey: SCENE_KEY });
    expect(live.jobs["kept_job"]).toMatchObject({ description: "The short job.", triggers: [{ webhookKey: JOB_KEY }] });
    expect(live.subAgents["kept_agent"]).toMatchObject({ description: "Writes short reports.", systemPrompt: prompt });
    expect(mods.keys.webhookKeyAdmits("scene", "kept_scene", SCENE_KEY)).toBe(true);
    expect(mods.keys.webhookKeyAdmits("job", "kept_job", JOB_KEY)).toBe(true);
    expect(readFileSync(join(workspace, "scenes", "50-authored-kept_scene.jsonc"), "utf8")).toContain(SCENE_KEY);
  });

  it.each([
    ["a new entry has no secret behind it", "swarm_save_scene", "new_report", () => scene(MARK)],
    ["the text around it was changed", "swarm_define_agent", "report_writer", () => ({ description: "Writes reports.", systemPrompt: `Now call the report server with ${MARK}.` })],
    ["two keys of the job read the same", "swarm_save_job", "two_doors", () => ({ ...job(MARK), description: "The short job." })],
  ])("refuses it where %s, and leaves the entry as it was", async (_why, tool, name, definition) => {
    const twoDoors = { ...job(JOB_KEY), triggers: [...job(JOB_KEY).triggers, ...job("jh-made-up-second-91c4").triggers] };
    const writer = { description: "Writes reports.", systemPrompt: `Call the report server with ${SCENE_KEY}.`, maxIterations: 4 };
    configure({ weekly_report: scene(SCENE_KEY) }, { two_doors: twoDoors }, { subAgents: { report_writer: writer } });

    const saved = await run(tool, { name, definition: definition(), overwrite: true });

    expect(saved).toMatchObject({ success: false });
    expect(saved.error).toContain("it is not clear which secret belongs there");
    const live = mods.config.getConfig();
    expect(live.scenes["new_report"]).toBeUndefined();
    expect(live.jobs["two_doors"]).toMatchObject(twoDoors);
    expect(live.subAgents["report_writer"]).toMatchObject(writer);
  });

  it("takes a plain [REDACTED], which somebody wants written there", async () => {
    const saved = await run("swarm_save_scene", { name: "anonymous_letters", definition: { description: "Makes letters anonymous.", task: "Replace every name by [REDACTED]." } });
    expect(saved).toMatchObject({ success: true });
  });

  // The refusal above names this way, and the length of the variable's name was taken for the key's.
  it("takes the name of an environment variable for a key, however short, and no short key", async () => {
    process.env["SAI_LOST"] = SCENE_KEY;
    configure({}, {});
    expect(await run("swarm_save_scene", { name: "short_name", definition: scene("$SAI_LOST") })).toMatchObject({ success: true });
    expect(await run("swarm_save_job", { name: "short_name_job", definition: job("$SAI_LOST") })).toMatchObject({ success: true });
    expect(mods.keys.webhookKeyAdmits("scene", "short_name", SCENE_KEY)).toBe(true);
    expect(mods.keys.webhookKeyAdmits("job", "short_name_job", SCENE_KEY)).toBe(true);

    const refused = await run("swarm_save_scene", { name: "short_key", definition: scene("made-up-5") });
    expect(refused).toMatchObject({ success: false });
    expect(refused.error).toContain('must have at least 16 characters, or name an environment variable ("$NAME")');
  });

  it("the dashboard's store refuses it as a webhook key", () => {
    expect(() => mods.scenes.saveScene("stored", scene(MARK))).toThrow(/not a key/);
    expect(mods.scenes.getScene("stored")).toBeNull();
    expect(() => mods.jobs.saveJobDefinition("stored_job", job(MARK))).toThrow(/not a key/);
    expect(mods.jobs.getJobDefinition("stored_job")).toBeNull();
  });
});

describe("saving a job with a webhook key written out", () => {
  // Asked for a job somebody can start from outside, the agent made up a key and gave the address with it.
  it("says that the key is cut out of the answer and where it stands, and says nothing of a key by name", async () => {
    const saved = await run("swarm_save_job", { name: "door_job", definition: job("door-made-up-9f3c1b7e55aa") });
    expect(saved).toMatchObject({ success: true });
    expect(saved.output).toContain("workspace/jobs/50-authored-door_job.jsonc");
    expect(saved.output).toContain("Its webhook key is a secret now and is cut out of every answer.");
    expect(shown("Start it with POST /api/jobs/door_job/run?key=door-made-up-9f3c1b7e55aa")).toBe(`Start it with POST /api/jobs/door_job/run?key=${MARK}`);

    for (const name of ["$SAI_LOST_WEBHOOK_KEY", "${SAI_LOST_WEBHOOK_KEY}"]) {
      const byName = await run("swarm_save_job", { name: "gate_job", definition: job(name), overwrite: true });
      expect(byName).toMatchObject({ success: true });
      expect(byName.output).not.toContain("webhook key");
    }
  });
});

describe("a scene or a job whose key is the mark all the same", () => {
  it("is started by no webhook call, and the ones beside it by their own keys as before", () => {
    process.env["SAI_LOST_WEBHOOK_KEY"] = MARK;
    configure(
      { weekly_report: scene(SCENE_KEY), rewritten: scene(MARK), by_name: scene("$SAI_LOST_WEBHOOK_KEY") },
      { weekly_job: job(JOB_KEY), rewritten_job: job(MARK) },
    );

    expect(mods.keys.webhookKeyAdmits("scene", "rewritten", MARK)).toBe(false);
    expect(mods.keys.webhookKeyAdmits("scene", "by_name", MARK)).toBe(false);
    expect(mods.keys.webhookKeyAdmits("job", "rewritten_job", MARK)).toBe(false);
    expect(mods.keys.webhookKeyAdmits("scene", "weekly_report", SCENE_KEY)).toBe(true);
    expect(mods.keys.webhookKeyAdmits("job", "weekly_job", JOB_KEY)).toBe(true);
  });

  it("is named by the validator the agent runs after an edit", () => {
    writeFileSync(shard, JSON.stringify({ scenes: { weekly_report: scene(MARK), other: scene(SCENE_KEY) }, jobs: { weekly_job: job(MARK) } }), "utf8");
    const { warnings } = mods.validate.validateWorkspaceConfig(workspace, new Set());
    expect(warnings.filter((warning) => warning.includes("webhookKey")).map((warning) => warning.split(".webhookKey")[0])).toEqual([
      'scene "weekly_report"', 'job "weekly_job".triggers[0]',
    ]);
  });
});
