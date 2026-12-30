import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { effectScope, nextTick, shallowRef } from "vue";
import { useMoreBelow } from "./moreBelow";

const looks: Array<{ root: unknown; at: unknown[]; tell: (...inSight: boolean[]) => void; over: boolean }> = [];
beforeEach(() => {
  looks.length = 0;
  vi.stubGlobal("IntersectionObserver", class {
    readonly #look;
    constructor(told: (reports: unknown[]) => void, { root }: { root: unknown }) {
      this.#look = { root, at: [] as unknown[], tell: (...inSight: boolean[]) => told(inSight.map((isIntersecting) => ({ isIntersecting }))), over: false };
      looks.push(this.#look);
    }
    observe(what: unknown) { this.#look.at.push(what); }
    disconnect() { this.#look.over = true; }
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

it("says that there is more for as long as the end is out of the box's sight", async () => {
  const [box, end] = [shallowRef<Element | null>(null), shallowRef<Element | null>(null)];
  const [theBox, theEnd] = [{} as Element, {} as Element];
  const scope = effectScope();
  const more = scope.run(() => useMoreBelow(box, end))!;
  box.value = theBox;
  await nextTick();
  expect([more.value, looks.length]).toEqual([false, 0]);

  end.value = theEnd;
  await nextTick();
  expect(looks).toHaveLength(1);
  expect([looks[0]!.root === theBox, looks[0]!.at[0] === theEnd]).toEqual([true, true]);
  looks[0]!.tell(false);
  expect(more.value).toBe(true);
  looks[0]!.tell(true);
  expect(more.value).toBe(false);
  // Scrolled there and back between two looks: the last one holds.
  looks[0]!.tell(true, false);
  expect(more.value).toBe(true);

  scope.stop();
  expect(looks[0]!.over).toBe(true);
});
