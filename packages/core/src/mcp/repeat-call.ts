/**
 * MAY A FAILED MCP CALL BE SENT AGAIN?
 *
 * A server that restarted comes back with a new connection, and the call that met the restart was then
 * sent once more, whatever it did: "Connection closed" and a timeout both arrive while the server may be
 * working on the call, so a mail went out twice and a button was pressed twice. Sent again now is a call
 * that cannot have reached the tool, and one whose tool says that a second time changes nothing.
 */
import type { McpTool } from "./client.js";

/** JSON-RPC's answers for a request the server did not take on: parse error, invalid request, unknown
 *  method, invalid parameters. */
const REFUSED_BY_SERVER = new Set([-32700, -32600, -32601, -32602]);
/** Nothing was listening at the address, or the connection was gone before the call was written. */
const NO_CONNECTION = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "ERR_STREAM_DESTROYED",
]);

/** Whether the call failed before the server's tool can have started. */
export function neverReachedTool(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  // The MCP client's own words for a connection that had closed before the call was made.
  if (err.message === "Not connected") return true;
  const { code, cause } = err as { code?: unknown; cause?: unknown };
  if (typeof code === "number") {
    // An HTTP status of the streamable transport: a restarted server no longer knows the session and
    // answers 404, or 400. A request that took too long (408) may have been taken on.
    return REFUSED_BY_SERVER.has(code) || (code >= 400 && code < 500 && code !== 408);
  }
  return [code, (cause as { code?: unknown } | undefined)?.code].some((each) => typeof each === "string" && NO_CONNECTION.has(each));
}

export function mayCallAgain(err: unknown, tool: McpTool | undefined): boolean {
  return neverReachedTool(err) || tool?.repeatable === true;
}

/** What to add to the error of a call that is not sent again and may have done its work. */
export function mayHaveRun(toolName: string, err: unknown): string {
  // The MCP client's own words. After a timeout, or an error of the server's, the connection still stands.
  const lost = err instanceof Error && /\bConnection closed\b/.test(err.message);
  return `${lost ? `The connection was lost while ${toolName} was at work, so` : `${toolName} gave no result, but`} it may have been carried out. Look at the result there before calling it again`;
}
