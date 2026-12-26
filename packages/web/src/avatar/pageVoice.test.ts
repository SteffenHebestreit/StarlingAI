import { expect, it, vi } from "vitest";
import { heardNow } from "../speech/audioOutput";
import { browserVoiceNow } from "../speech/browserVoice";
import { SpeechStream } from "../speech/speechStream";
import { pageVoice } from "./pageVoice";

vi.mock("../speech/audioOutput", () => ({ heardNow: vi.fn(() => null) }));
vi.mock("../speech/browserVoice", () => ({ browserVoiceNow: vi.fn(() => null) }));

it("is what the speech service says, else what the browser says", () => {
  expect(pageVoice()).toBeNull();
  const browsers = { text: "Hallo", language: "de", second: 1 };
  vi.mocked(browserVoiceNow).mockReturnValue(browsers);
  expect(pageVoice()).toBe(browsers);
  const services = { stream: SpeechStream.of(new Float32Array(1), 16_000), second: 2 };
  vi.mocked(heardNow).mockReturnValue(services);
  expect(pageVoice()).toBe(services);
});
