/**
 * What of the page is drawn and can be clicked, for a window that consists of nothing else (desktop app,
 * companion.mjs). Beside the figure and its cards one sees, and clicks, the programs behind it.
 *
 * Every element with `data-solid` counts with its whole box and the shadow around it; the figure
 * (`data-solid="figure"`) with its outline.
 */
import { onBeforeUnmount, watch } from "vue";
import { placeOutline, within, type Area } from "./companionModel";

const LOOK_MS = 80;
const SHADOW = 12;

export interface Outline { rows: readonly Area[]; side: number }

export function useSolidAreas(options: {
  root: () => HTMLElement | null;
  /** Whether anything is there at all. */
  here: () => boolean;
  figure: () => Outline;
  tell: (areas: Area[]) => void;
}): void {
  let timer: number | undefined;
  let told = "";

  // Looked at again and again while it is there, a few boxes each time: cards come and go, grow with a
  // running answer, and are scrolled, and no single event tells of all that.
  function look(): void {
    const root = options.root();
    if (!root) return;
    const room = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
    const areas = [...root.querySelectorAll<HTMLElement>("[data-solid]")].flatMap((element): Area[] => {
      const { x, y, width, height } = element.getBoundingClientRect();
      if (width === 0 || height === 0) return [];
      const place = { x, y, width, height };
      if (element.dataset["solid"] === "figure") return placeOutline(options.figure().rows, options.figure().side, place);
      return [within({ x: x - SHADOW, y: y - SHADOW, width: width + 2 * SHADOW, height: height + 2 * SHADOW }, room)];
    }).filter(({ width, height }) => width > 0 && height > 0);
    const now = JSON.stringify(areas);
    if (now === told) return;
    told = now;
    options.tell(areas);
  }

  watch(options.here, (here) => {
    window.clearInterval(timer);
    told = "";
    if (!here) return;
    look();
    timer = window.setInterval(look, LOOK_MS);
  }, { immediate: true, flush: "post" });
  onBeforeUnmount(() => window.clearInterval(timer));
}
