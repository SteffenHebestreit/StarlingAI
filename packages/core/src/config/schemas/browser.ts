/**
 * The browser the swarm drives: the one headed Chrome in the `browser-vnc` container, reached
 * through the Playwright MCP server (`mcp.servers.playwright`).
 *
 * That server attaches to Chrome's own default profile, so every person's tasks share one set of
 * cookies, logins and tabs: a site one person's task signed in to is signed in for everyone's
 * next task, site_fill_credentials' per-user `allowedUsers` included. `isolation: "per-user"`
 * gives each signed-in person a browser context of their own on the same Chrome
 * (mcp/browser-pool.ts): their own Playwright MCP server, started with `--isolated` on first use,
 * closed when idle, with the logins kept, encrypted, in their per-user state between uses.
 *
 * "shared" (the default) keeps the one connection for everyone, exactly as before. Per-user
 * contexts need multi-user auth (`auth.enabled`): with one operator there is nobody to tell
 * apart, and work that runs for nobody (a system job) keeps the shared browser either way.
 */
import { z } from "zod";

export const BrowserSchema = z.object({
  isolation: z.enum(["shared", "per-user"]).default("shared"),
  /**
   * How many per-user browser contexts may be open at once; each is its own Playwright MCP
   * server (a container under the docker transport). A person who needs one past the cap gets
   * the context idle the longest, closed for them (its logins saved first); when every one is
   * in use the call fails and says so rather than wait or fall back to the shared browser.
   */
  maxContexts: z.number().int().min(1).max(64).default(4),
  /** Minutes without a browser call after which a per-user context is closed (its logins saved first). */
  idleMinutes: z.number().int().min(1).max(1440).default(10),
  /**
   * Keep each person's cookies and site storage between uses, encrypted with the credential
   * store's key under their per-user state directory. Off: a context starts empty every time it
   * is opened, and closing it forgets every login.
   */
  persistLogins: z.boolean().default(true),
}).prefault({});

export type BrowserConfig = z.infer<typeof BrowserSchema>;
