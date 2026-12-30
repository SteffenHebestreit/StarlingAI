import { ref, type Ref } from "vue";
import { desktopBridge } from "./bridge";

let locked: Ref<boolean> | undefined;

/** Whether the screen is locked, as the desktop app tells it. In a browser nobody tells, and it counts as open. */
export function screenLocked(): Readonly<Ref<boolean>> {
  if (!locked) {
    const now = locked = ref(false);
    desktopBridge()?.onLocked((is) => { now.value = is; });
  }
  return locked;
}
