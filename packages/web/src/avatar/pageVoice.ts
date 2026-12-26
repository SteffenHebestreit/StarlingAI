import { heardNow } from "../speech/audioOutput";
import { browserVoiceNow } from "../speech/browserVoice";
import type { AvatarVoice } from "./avatarActor";

/** What is heard of the page's own voice (speech/) right now: that of the speech service, else the browser's. */
export const pageVoice = (): AvatarVoice => heardNow() ?? browserVoiceNow();
