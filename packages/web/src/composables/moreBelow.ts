import { ref, watch, type Ref } from "vue";

/** Whether `box`, which scrolls, has more below what it shows: for as long as `end`, the last thing in it, is out of its sight. */
export function useMoreBelow(box: Readonly<Ref<Element | null>>, end: Readonly<Ref<Element | null>>): Readonly<Ref<boolean>> {
  const more = ref(false);
  watch([box, end], ([root, last], _before, onCleanup) => {
    if (!root || !last) return;
    // Several reports can come at once, the newest last.
    const observer = new IntersectionObserver((reports) => { more.value = !reports.at(-1)!.isIntersecting; }, { root });
    observer.observe(last);
    onCleanup(() => observer.disconnect());
  });
  return more;
}
