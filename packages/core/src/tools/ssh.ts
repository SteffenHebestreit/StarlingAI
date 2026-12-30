import { refuseMarkSentOut } from "./redaction-mark.js";
import { registerTool, type ToolContext, type ToolResult } from "./registry.js";
import { childLogger } from "../logger.js";
import { normalizeExecutionTimeout } from "./infrastructure-shared.js";
import { withUnseenShown } from "./shown-text.js";
import { refuseSshTarget, resolveSshTarget, runOnMachine, sshApprovalView } from "./ssh-target.js";

const log = childLogger("tool:ssh");

// Increased timeout as remote config might pull large images/packages
const EXEC_TIMEOUT_MS = 60_000;
const refuseMark = refuseMarkSentOut();

registerTool({
  name: "ssh_exec",
  refuse: async (args, ctx) => await refuseMark(args, ctx) ?? refuseSshTarget(args, ctx),
  description: "Execute a command remotely over SSH from the host. Use for privileged operations on infrastructure you control.",
  embeddingDescription: "Run, execute command remotely via SSH on a remote server or host. SSH-Befehl ausführen, Remote-Kommando, Fernwartung, Server-Shell. Remote shell, privileged operations.",
  parameters: {
    type: "object",
    properties: {
      nodeName: {
        type: "string",
        description: "Optional name of a configured remote_ssh node from computerUse.nodes. It is reached with the host, port, username and credentials of its entry, so leave those out.",
      },
      host: { type: "string", description: "The hostname or IP address of the target machine." },
      username: { type: "string", description: "The SSH username to connect with.", default: "root" },
      port: { type: "number", description: "Optional SSH port. Defaults to 22." },
      command: { type: "string", description: "The command to run securely on the remote host." },
      privateKeyPath: { 
        type: "string", 
        description: "Path to SSH private key. If not provided, relies on agent forwarding or default path /root/.ssh/id_rsa." 
      },
      timeoutMs: {
        type: "number",
        description: "Optional execution timeout in milliseconds. Defaults to 60000 and is capped at 900000.",
      },
    },
    required: ["command"],
  },
  // The machine first: behind a long command it would be out of sight.
  approvalView: async (args, ctx) => {
    const machine = await sshApprovalView(args, ctx);
    return machine && { ...machine, command: withUnseenShown(String(args["command"] ?? "")) };
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const target = await resolveSshTarget(args, ctx);
    if ("error" in target) return { success: false, output: "", error: target.error };
    const command = String(args["command"] ?? "");
    if (!command.trim()) return { success: false, output: "", error: "command cannot be empty." };

    log.debug({ host: target.host, port: target.port, username: target.username, command: command.split(" ")[0] }, "Executing SSH command");
    return runOnMachine("ssh", args, target, ["-T", `${target.username}@${target.host}`, command], {
      timeoutMs: normalizeExecutionTimeout(args["timeoutMs"], EXEC_TIMEOUT_MS),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
  },
});
