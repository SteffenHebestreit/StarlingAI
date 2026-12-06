/**
 * The speech services (speech recognition and synthesis, the voice hub's catalog, cloning and training) as the
 * model-endpoint policies judge them (providers/endpoint-policy.ts, purpose "speech"). Staff dictation, a reply read
 * aloud, a voice sample or a dictation file carry what was said, so they reach a speech service only where a policy
 * allows it; a refusal throws ModelEndpointRefusedError and nothing is sent. Listings and catalogs that carry no
 * content ask as an inquiry (no audit), and are refused all the same: a refused host gets no request and no key.
 */
import { assertModelEndpointAllowed } from "../providers/endpoint-policy.js";

export function assertSpeechEndpointAllowed(baseUrl: string, options: { model?: string; inquiry?: boolean } = {}): void {
  assertModelEndpointAllowed({
    purpose: "speech",
    baseUrl,
    ...(options.model ? { model: options.model } : {}),
    ...(options.inquiry ? { inquiry: true } : {}),
  });
}
