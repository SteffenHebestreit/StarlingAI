import { statSync } from "node:fs";
import { refuseMarkSentOut } from "./redaction-mark.js";
import { registerTool, type ToolContext, type ToolResult } from "./registry.js";
import { childLogger } from "../logger.js";
import {
  isSafeRemotePath,
  normalizeExecutionTimeout,
  resolveWorkspaceRelativePath,
} from "./infrastructure-shared.js";
import { refuseSshTarget, remotePath, resolveSshTarget, runOnMachine, sshApprovalView } from "./ssh-target.js";

const log = childLogger("tool:ssh-upload");
const DEFAULT_TIMEOUT_MS = 120_000;

const refuseMark = refuseMarkSentOut((args) => [args["sourcePath"]]);

registerTool({
  name: "ssh_upload",
  refuse: async (args, ctx) => await refuseMark(args, ctx) ?? refuseSshTarget(args, ctx),
  description: "Upload a workspace file or directory to a remote host over SCP. Use for deployment artifacts, compose files, and configuration bundles.",
  parameters: {
    type: "object",
    properties: {
      host: { type: "string", description: "The hostname or IP address of the target machine." },
      username: { type: "string", description: "The SSH username to connect with.", default: "root" },
      port: { type: "number", description: "Optional SSH port. Defaults to 22." },
      sourcePath: { type: "string", description: "Workspace-relative file or directory to upload." },
      destinationPath: { type: "string", description: "Remote destination path." },
      recursive: { type: "boolean", description: "Whether to upload directories recursively." },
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
  approvalView: sshApprovalView,
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const destinationPath = String(args["destinationPath"] ?? "").trim();
    const sourcePathInput = String(args["sourcePath"] ?? "").trim();
    const recursive = args["recursive"] === true;
    const timeoutMs = normalizeExecutionTimeout(args["timeoutMs"], DEFAULT_TIMEOUT_MS);

    if (!sourcePathInput || !destinationPath) {
      return { success: false, output: "", error: "sourcePath and destinationPath are required" };
    }
    const target = await resolveSshTarget(args, ctx);
    if ("error" in target) return { success: false, output: "", error: target.error };
    const { host, username, port } = target;
    if (!isSafeRemotePath(destinationPath)) {
      return { success: false, output: "", error: "destinationPath must not contain line breaks or shell separators." };
    }

    const sourcePath = resolveWorkspaceRelativePath(sourcePathInput, ctx.workspacePath);
    const sourceStat = statSync(sourcePath);
    if (sourceStat.isDirectory() && !recursive) {
      return { success: false, output: "", error: "sourcePath is a directory; set recursive=true to upload directories." };
    }

    log.debug({ host, username, sourcePath, destinationPath, recursive }, "Uploading file over SCP");
    return runOnMachine("scp", args, target, [...(recursive ? ["-r"] : []), sourcePath, remotePath(target, destinationPath)], {
      timeoutMs,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      done: `Uploaded ${sourcePathInput} to ${username}@${host}:${destinationPath}`,
      metadata: { host, username, port, sourcePath: sourcePathInput, destinationPath, recursive },
    });
  },
});
