/**
 * The Blender someone has open on the machine StarlingAI runs on, reached through the Blender
 * Foundation's MCP server (docker/blender-mcp; tools `mcp__blender__*`) and model3d_open_in_blender.
 * Its execute_blender_code runs any Python on that computer with its owner's rights, and even the
 * read-only tools show their open files. So under login (auth.enabled) only an admin, the owner,
 * may use any of them: an operator approving execute_blender_code for themselves would run code on
 * someone else's desktop. Without login there is one person, who is the owner.
 */
import { getConfig } from "../config/loader.js";
import { registerToolCallAuthorizer } from "../tools/registry.js";

const DESKTOP_BLENDER_TOOL = /^(?:mcp__blender__.+|model3d_open_in_blender)$/;

export const DESKTOP_BLENDER_REFUSAL =
  "The Blender on this computer belongs to its owner: only an admin account may use it.";

export function desktopBlenderRefusal(toolName: string, role: string | undefined, authEnabled: boolean): string | undefined {
  if (!DESKTOP_BLENDER_TOOL.test(toolName) || !authEnabled) return undefined;
  return role === "admin" ? undefined : DESKTOP_BLENDER_REFUSAL;
}

registerToolCallAuthorizer("desktop-blender", ({ name, ctx }) =>
  desktopBlenderRefusal(name, ctx.userRole, getConfig().auth?.enabled === true));
