/**
 * <ai-avatar state="listening" label="AI assistant">: the avatar on a page that is no part of the
 * app, which is the tutorials (tutorials/avatar.html). An interface in the app takes
 * components/AvatarCanvas.vue.
 *
 * vite.avatar.config.ts makes one plain script of this, /ai-avatar.js beside the app: a page on
 * another origin loads that without any permission. It shows the avatar of the installation the script
 * came from, and has the attribute `shown` while it does; else it shows what stands in the element.
 */
import type { AvatarVoice } from "./avatarActor";
import { AvatarStage } from "./avatarStage";

/** Known only while the script runs for the first time. */
const FOLDER = new URL("/api/avatar/", (document.currentScript as HTMLScriptElement).src).href;

class AvatarElement extends HTMLElement {
  static readonly observedAttributes = ["state", "label"];
  /** What is heard right now. */
  voice: () => AvatarVoice = () => null;
  private stage: AvatarStage | null = null;

  connectedCallback(): void {
    const root = this.shadowRoot ?? this.attachShadow({ mode: "open" });
    root.innerHTML = '<style>:host{display:block;position:relative}div{position:absolute;inset:0}</style><div></div><slot hidden></slot>';
    const [host, instead] = [root.querySelector("div")!, root.querySelector("slot")!];
    this.stage = new AvatarStage({
      host,
      folder: FOLDER,
      voice: () => this.voice(),
      onShown: (shown) => {
        instead.hidden = shown;
        this.toggleAttribute("shown", shown);
      },
    });
    this.attributeChangedCallback();
  }

  attributeChangedCallback(): void {
    if (!this.stage) return;
    this.stage.state = this.getAttribute("state");
    this.stage.label = this.getAttribute("label") ?? "";
  }

  disconnectedCallback(): void {
    this.stage?.dispose();
    this.stage = null;
  }
}

customElements.define("ai-avatar", AvatarElement);
