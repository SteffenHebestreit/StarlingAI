/**
 * When the figure on the person's desktop is there, and when it goes (pages/Companion.vue). It is no
 * window that stays: it comes when it is called or has something to say, and goes again by itself.
 *
 * Free of Vue and of the store, so the rules can be tested on their own.
 */

/** Something it is there for: a question that waits, news, an answer that is being read. */
export interface Reason {
  /** The same for as long as it is the same matter: one that was put away does not bring it back. */
  key: string;
  /** Not before this time. */
  from?: number;
  /** Until this time; without one, for as long as the reason is given. */
  until?: number;
  /** The app's window tells it: for this alone it does not come beside that. */
  inWindow?: boolean;
}

/** Whether it is there: for a reason that counts now and was not put away. */
export const isHere = (reasons: readonly Reason[], putAway: ReadonlySet<string>, now: number): boolean =>
  reasons.some(({ key, from = -Infinity, until = Infinity }) => !putAway.has(key) && from <= now && now < until);

/** News, or an answer: it is told until somebody has had the time to read it. */
export interface ToRead {
  /** So long that takes. */
  takes: number;
  /** So long it was on show at a stretch, before somebody or before nobody knows whom. */
  shown: number;
  /** Of that, so long before somebody. */
  looked: number;
  seen: boolean;
  /** It has had its time. Where nobody can tell whether it was seen, it goes then all the same, and is counted on. */
  over: boolean;
}
export const toRead = (takes: number): ToRead => ({ takes, shown: 0, looked: 0, seen: false, over: false });

/** `ms` go by. `unused`: so long nobody has used the computer; undefined where the desktop does not tell. */
export function timeGoesBy(item: ToRead, ms: number, { onShow, unused }: { onShow: boolean; unused: number | undefined }): void {
  if (!item.seen && (!onShow || (unused ?? 0) > NOBODY_THERE_MS)) {
    // Before nobody, or cut short: its time begins anew.
    item.shown = 0;
    item.looked = 0;
    return;
  }
  item.shown += ms;
  if (!item.seen && unused !== undefined) {
    item.looked += ms;
    // Up to when they last touched something they were there. Who has just left has not seen what came then.
    item.seen = item.looked - unused >= item.takes / 2;
    // The hand may be on its way to it.
    if (item.seen) item.shown = Math.min(item.shown, item.takes - STAYS_MS);
  }
  if (item.shown >= item.takes && (item.seen || unused === undefined)) item.over = true;
}

/** It stays this long after the person called it or touched it last. */
export const CALLED_MS = 45_000;
/** News, once somebody is there to see it. */
export const NEWS_MS = 25_000;
/** More are not read at a glance: the next come when these have had their time. */
export const SHOWN_NEWS = 3;
/** A question of a conversation that is held elsewhere, in a browser for example: whoever sits before it answers it there. */
export const ELSEWHERE_MS = 15_000;
/** So long the app's window, in front, has to tell it. What nobody has noticed there comes with the figure after all. */
export const WINDOW_TELLS_MS = 15_000;
/** So long without a key or the mouse, nobody is there. */
export const NOBODY_THERE_MS = 30_000;
/** What is known to be seen stays for this long at least. */
const STAYS_MS = 5_000;
/** Who did something here so lately is there, also where the desktop does not tell, or when they only spoke. */
export const LATELY_MS = 60_000;
/** Called by the wake word, it listens as soon as it can. Later than this, an open microphone would come as a surprise. */
export const CALL_WAITS_MS = 10_000;
/** After this long without a word, or a look at it, a new conversation begins. */
export const CONVERSATION_MS = 30 * 60_000;

const LEAST_READING_MS = 12_000;
const MOST_READING_MS = 120_000;

/** How long somebody needs for what stands there: some 900 characters a minute, and a moment to turn to it. */
export const readingMs = (characters: number): number => Math.min(MOST_READING_MS, LEAST_READING_MS + characters * 65);

/** The parts of the screen it takes up, in pixels of its window. */
export interface Area { x: number; y: number; width: number; height: number }

/**
 * The outline of a picture, row by row, from how opaque its pixels are: what lies beside a head belongs to
 * the program behind it. `opacity` holds `side` × `side` values from 0 to 255.
 */
export function outlineOf(opacity: ArrayLike<number>, side: number): Area[] {
  const rows: Area[] = [];
  for (let y = 0; y < side; y += 1) {
    let first = -1;
    let last = -1;
    for (let x = 0; x < side; x += 1) {
      if (opacity[y * side + x]! < 24) continue;
      if (first < 0) first = x;
      last = x;
    }
    if (first >= 0) rows.push({ x: first, y, width: last - first + 1, height: 1 });
  }
  return rows;
}

/** The outline of a ball, for the orb. */
export function ballOutline(side: number): Area[] {
  const radius = side / 2;
  return Array.from({ length: side }, (_, y) => {
    const half = Math.sqrt(Math.max(0, radius ** 2 - (y + 0.5 - radius) ** 2));
    const x = Math.floor(radius - half);
    return { x, y, width: side - 2 * x, height: 1 };
  });
}

/** An outline of `side` × `side` cells laid over a place on the page, with one cell more around it: the figure moves a little. */
export function placeOutline(outline: readonly Area[], side: number, place: Area): Area[] {
  const [wide, high] = [place.width / side, place.height / side];
  return outline.map(({ x, y, width, height }) => within({
    x: place.x + (x - 1) * wide, y: place.y + (y - 1) * high, width: (width + 2) * wide, height: (height + 2) * high,
  }, place));
}

/** In whole pixels, none of it cut off, and nothing outside of `room`. */
export function within(area: Area, room: Area): Area {
  const left = Math.max(room.x, Math.floor(area.x));
  const top = Math.max(room.y, Math.floor(area.y));
  const right = Math.min(room.x + room.width, Math.ceil(area.x + area.width));
  const bottom = Math.min(room.y + room.height, Math.ceil(area.y + area.height));
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}
