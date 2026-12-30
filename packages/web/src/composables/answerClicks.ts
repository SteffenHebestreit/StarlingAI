import { writeClipboard } from "@/composables/clipboard";
import { OWN_BLOCK } from "@/composables/markdown";

/** What the button of a code block does. False when there was none, or none of ours. */
function useBlock(event: MouseEvent, target: Element): boolean {
  const button = target.closest<HTMLElement>("[data-copy-code], [data-svg-mode-button]");
  const block = button?.closest<HTMLElement>(".code-block");
  // An answer can bring a button of its own, and copy something else with it than it shows.
  if (!button || !block?.matches(`[${OWN_BLOCK}]`)) return false;
  event.preventDefault();
  event.stopPropagation();
  const mode = button.dataset["svgModeButton"];
  if (mode === "preview" || mode === "code") {
    block.dataset["svgMode"] = mode;
    for (const each of block.querySelectorAll<HTMLElement>("[data-svg-mode-button]")) {
      each.setAttribute("aria-pressed", String(each.dataset["svgModeButton"] === mode));
      each.classList.toggle("code-block__toggle--active", each.dataset["svgModeButton"] === mode);
    }
    return true;
  }
  const flash = (label: string, modifier: string): void => {
    button.textContent = label;
    button.classList.add(modifier);
    setTimeout(() => {
      button.textContent = "Copy";
      button.classList.remove(modifier);
    }, 1800);
  };
  // The block's own code, not one that stands in its drawing.
  writeClipboard(block.querySelector(":scope > pre code")?.textContent ?? "").then(
    () => flash("Copied", "code-block__copy--copied"),
    () => flash("Failed", "code-block__copy--failed"),
  );
  return true;
}

/**
 * A click in an answer's markup (composables/markdown.ts), wherever that stands: a bubble, a specialist's result, the preview of
 * a Markdown file. The markup comes as text, so its links and buttons have no listeners of their own.
 *
 * A link leaves by a new tab. The sanitiser strips `target`, so a click used to navigate the dashboard's own tab away, out of
 * the chat and out of a running turn's view. A link to a place on this page (#…) stays a jump.
 */
export function onAnswerClick(event: MouseEvent): void {
  const target = event.target as Element | null;
  if (!target || useBlock(event, target)) return;
  const link = target.closest("a");
  // In a drawing it may be written the old way.
  const address = (link?.getAttribute("href") ?? link?.getAttributeNS("http://www.w3.org/1999/xlink", "href") ?? "").trim();
  if (!address || address.startsWith("#") || /^javascript:/i.test(address)) return;
  event.preventDefault();
  try {
    window.open(new URL(address, document.baseURI).href, "_blank", "noopener,noreferrer");
  } catch {
    // What a model made up need not be an address (https://).
  }
}
