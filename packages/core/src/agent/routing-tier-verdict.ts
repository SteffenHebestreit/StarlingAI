/** One yes-or-no question to the routing tier, asked at the end of a turn while a finished answer waits for it. */
import type { ChatProvider } from "../providers/index.js";
import type { LLMMessage } from "../providers/lmstudio.js";
import { childLogger } from "../logger.js";
import { runWithCallAttribution } from "../runtime/request-context.js";
import { resolveRoutingTierProvider } from "./routing-tier-provider.js";
import { JUDGE_ANSWER_TOKEN_RE, parseUngroundedClaimVerdict } from "./ungrounded-claim-judge.js";

const log = childLogger("routing-tier-verdict");

/** The deployed model takes 0.3 to 1.3 s, and about 17 s to read 64,000 characters (honest-answer-judge.ts) on a quiet
 *  server. One that takes the call and stays silent held the answer back for the provider's own 905 s. */
const VERDICT_MS = 60_000;

/** Undefined when nothing could judge it: no server, no reply in time, or a reply that holds no verdict. */
export async function routingTierVerdict(
  agentName: string,
  messages: LLMMessage[],
  signal: AbortSignal,
  provider: () => ChatProvider = resolveRoutingTierProvider,
  withinMs = VERDICT_MS,
): Promise<boolean | undefined> {
  try {
    const { content } = await runWithCallAttribution({ callSite: "routing_tier", agentName }, () =>
      provider().complete(messages, [], AbortSignal.any([signal, AbortSignal.timeout(withinMs)])));
    return JUDGE_ANSWER_TOKEN_RE.test(content ?? "") ? parseUngroundedClaimVerdict(content!) : undefined;
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err), agentName }, "No verdict");
    return undefined;
  }
}
