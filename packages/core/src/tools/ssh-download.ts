import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { registerTool, type ToolContext, type ToolResult } from "./registry.js";
import { childLogger } from "../logger.js";
import { isSafeRemotePath, normalizeExecutionTimeout } from "./infrastructure-shared.js";
import { downloadedFile, resolvePathWithinWorkspace } from "./workspace-path.js";
import { refuseSshTarget, remotePath, resolveSshTarget, runOnMachine, sshApprovalView } from "./ssh-target.js";

const log = childLogger("tool:ssh-download");
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Has `fetch` write a file under another name and gives it its own once it is whole. Half of a download that broke off stood under
 * the file's name before, in place of what had been there, and proved the sentence "saved as customers.csv".
 */
async function whole(destination: string, fetch: (to: string) => Promise<ToolResult>): Promise<ToolResult> {
  const arriving = `${destination}.${randomUUID().slice(0, 8)}.part`;
  try {
    const result = await fetch(arriving);
    if (result.success) renameSync(arriving, destination);
    return result;
  } finally {
    try {
      rmSync(arriving, { force: true });
    } catch (err) {
      log.warn({ err, arriving }, "The rest of a broken-off download could not be removed");
    }
  }
}

registerTool({
  name: "ssh_download",
  description: "Download a file or directory from a remote host into the workspace over SCP. Use for deployment logs, generated configs, and built artifacts.",
  parameters: {
    type: "object",
    properties: {
      host: { type: "string", description: "The hostname or IP address of the target machine." },
      username: { type: "string", description: "The SSH username to connect with.", default: "root" },
      port: { type: "number", description: "Optional SSH port. Defaults to 22." },
      sourcePath: { type: "string", description: "Remote file or directory to download." },
      destinationPath: { type: "string", description: "Workspace-relative destination path." },
      recursive: { type: "boolean", description: "Whether to download directories recursively." },
      privateKeyPath: {
        type: "string",
        description: "Path to SSH private key. If not provided, relies on agent forwarding or the default key.",
      },
      timeoutMs: {
        type: "number",
        description: "Optional execution timeout in milliseconds. Defaults to 120000 and is capped at 900000.",
      },
    },
    required: ["host", "sourcePath", "destinationPath"],
  },
  refuse: refuseSshTarget,
  approvalView: sshApprovalView,
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const sourcePath = String(args["sourcePath"] ?? "").trim();
    const destinationPathInput = String(args["destinationPath"] ?? "").trim();
    const recursive = args["recursive"] === true;
    const timeoutMs = normalizeExecutionTimeout(args["timeoutMs"], DEFAULT_TIMEOUT_MS);

    if (!sourcePath || !destinationPathInput) {
      return { success: false, output: "", error: "sourcePath and destinationPath are required" };
    }
    const target = await resolveSshTarget(args, ctx);
    if ("error" in target) return { success: false, output: "", error: target.error };
    const { host, username, port } = target;
    if (!isSafeRemotePath(sourcePath)) {
      return { success: false, output: "", error: "sourcePath must not contain line breaks or shell separators." };
    }

    const oneFile = downloadedFile(args, (path) =>
      statSync(resolvePathWithinWorkspace(path, ctx.workspacePath).resolved, { throwIfNoEntry: false })?.isDirectory() === true);
    const { resolved: destinationPath, relativePath } = resolvePathWithinWorkspace(oneFile ?? destinationPathInput, ctx.workspacePath);
    mkdirSync(dirname(destinationPath), { recursive: true });

    log.debug({ host, username, sourcePath, destinationPathInput, recursive }, "Downloading file over SCP");
    const fetch = (to: string) => runOnMachine("scp", args, target, [...(recursive ? ["-r"] : []), remotePath(target, sourcePath), to], {
      timeoutMs,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      done: `Downloaded ${username}@${host}:${sourcePath} to ${destinationPathInput}`,
      // savedPath: the run counts it as a file it wrote here.
      metadata: { host, username, port, sourcePath, destinationPath: destinationPathInput, savedPath: relativePath, recursive },
    });
    return oneFile === undefined ? fetch(destinationPath) : whole(destinationPath, fetch);
  },
});
