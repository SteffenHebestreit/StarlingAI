/**
 * A key that opens one folder of the workspace for reading, and nothing else.
 *
 * A page the assistant made is shown out of the workspace (gateway/workspace-routes.ts), and every script in it can read the
 * page's own address. The person's sign-in must not stand there: whoever holds that can do whatever they can, an answer to an
 * approval of their own included. So this stands there. It names its folder itself, lasts no longer than the sign-in it was
 * made from, and no other door takes it (auth.ts verifyToken refuses every token with a scope).
 *
 * It stands in the path, not in a cookie: such a page has no origin of its own, and a browser sends no cookie for one. In the
 * path it goes along with whatever the page asks for beside itself: its stylesheet, its pictures, its next page.
 */
import type { JWTPayload } from "jose";
import { ACCOUNT_ID_CLAIM, BOOTSTRAP_CLAIM, createToken, verifyScopedToken, verifyToken } from "./auth.js";

const SCOPE = "workspace-folder";
/** What a page may know of the person: whose folder it is, which its own path says as well. */
const WHOSE = ["sub", ACCOUNT_ID_CLAIM, BOOTSTRAP_CLAIM, "role"] as const;

/** A key to `folder` for whoever signed in with this token; null when nobody did. */
export async function folderKey(signedIn: string, folder: string): Promise<string | null> {
  const session = await verifyToken(signedIn);
  if (!session) return null;
  const whose = Object.fromEntries(WHOSE.filter((claim) => session[claim] !== undefined).map((claim) => [claim, session[claim]]));
  return createToken(session.sub ?? "", { ...whose, scope: SCOPE, folder }, session.exp ?? "24h");
}

/** What a key opens, and whose it is; null when it is none, or its time is over. */
export async function openedByKey(key: string): Promise<{ folder: string; whose: JWTPayload } | null> {
  const claims = await verifyScopedToken(key, SCOPE);
  return claims && typeof claims["folder"] === "string" ? { folder: claims["folder"], whose: claims } : null;
}
