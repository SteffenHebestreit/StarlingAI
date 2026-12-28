/**
 * The gateway's answer to an error a route did not expect: a fixed sentence and the code
 * `internal_error`. The error itself goes to the process log alone.
 *
 * The routes gave out the error's own text, to every account that may call them: a path on the
 * server, a database's address, a line of a file that does not parse (found in review, 2026-12-22).
 *
 * A text the code wrote for the caller is no unexpected error: a validation message, a typed refusal,
 * a 4xx with a known reason. A route answers those itself, before it comes here; a refusal that any
 * route may meet keeps its sentence here (isWordedRefusal).
 *
 * The answers that still carry an error's own text at a 5xx are listed, each with its reason, in
 * tests/gateway-error-answers.test.ts, as far as its scan of these files sees them (rawAnswersOf there
 * says how far), and that list only gets shorter. It does not hold what a route says of an error at 200
 * or at a 4xx, or a text it hands on in an object's field.
 */
import type { Context } from "hono";
import { routePath } from "hono/route";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { childLogger } from "../logger.js";
import { ModelEndpointRefusedError } from "../providers/endpoint-policy.js";
import { KnowledgeBaseRegistryUnreadableError } from "../retrieval/knowledge-bases.js";

const log = childLogger("gateway:route-error");

export const UNEXPECTED_ERROR = { error: "The gateway could not complete this request. Its log says why.", code: "internal_error" } as const;

/**
 * Writes `err` to the process log with the route it ended (its pattern, not the path with the ids in
 * it) and the status it was answered with.
 */
export function logUnexpectedError(c: Context, err: unknown, status: ContentfulStatusCode): void {
  log.error({ err, method: c.req.method, route: routePath(c), status }, "A route ended in an error it did not expect");
}

/**
 * A refusal from below the routes that says what to change, in a sentence written for whoever reads the
 * answer: a model endpoint a policy keeps out, a knowledge-base registry that has to be repaired. Its
 * text holds no more than its fixed words, the endpoint's host and the policy's reason, or an error's code.
 */
function isWordedRefusal(err: unknown): err is Error {
  return err instanceof ModelEndpointRefusedError || err instanceof KnowledgeBaseRegistryUnreadableError;
}

/** For a route's catch block: the answer to `err` when nothing before it knew the error. */
export function unexpectedErrorAnswer(c: Context, err: unknown, status: ContentfulStatusCode = 500): Response {
  if (isWordedRefusal(err)) return c.json({ error: err.message }, status);
  logUnexpectedError(c, err, status);
  return c.json(UNEXPECTED_ERROR, status);
}
