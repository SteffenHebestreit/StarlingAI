/**
 * What the figure on the desktop does (pages/Companion.vue): when it comes and goes, what it has to tell,
 * and the conversation that is held with it. The app says what the person sees of it (desktop/bridge.ts).
 *
 * What it has to tell, news or the answer to what was asked here, waits until somebody has had the time to
 * read it, and is counted next to the clock till then.
 */
import { computed, nextTick, ref, shallowReactive, watch } from "vue";
import { appUpdatePending, applyAppUpdate, holdAppUpdate } from "../composables/appUpdate";
import type { CompanionBridge, Sight } from "../desktop/bridge";
import { arrange, type StageSurface } from "../stage/stageModel";
import { stageText } from "../stage/stageText";
import { useStage } from "../stage/useStage";
import { useNotificationStore, type BrowserNotificationItem } from "../stores/notifications";
import {
  CALL_WAITS_MS, CALLED_MS, CONVERSATION_MS, ELSEWHERE_MS, isHere, isOver, LATELY_MS, NEWS_MS, NOBODY_THERE_S, readingMs, SHOWN_NEWS, timeGoesBy, toRead,
  type Reason, type ToRead,
} from "./companionModel";
import { accountOf, keepNews, keptNews } from "./keptNews";

const KEPT_NEWS = 20;
/** A talk that nobody goes on with ends: the microphone is not left open. */
const TALK_MS = 40_000;
const TYPED_MS = 120_000;
/** The store gives up a connection after some attempts, until somebody looks at the page. Nobody looks at a figure that does not come. */
const RETRY_MS = 30_000;
/** What the store calls the notice of a card (stores/gateway.ts promptNotice). */
const PROMPT = "prompt:";
/** What somebody does with it: sent away, it is over, and nothing to be remembered. */
const THEIR_DOING: ReadonlySet<string> = new Set(["talk", "typed", "called", "over"]);

export interface News extends BrowserNotificationItem, ToRead { from: number }
const newsKey = ({ id, createdAt }: Pick<BrowserNotificationItem, "id" | "createdAt">): string => `news:${id}:${createdAt}`;
const noAnswer = () => ({ key: "", ...toRead(0), seen: true });
const later = (one: string | undefined, other: string): string => (one && Date.parse(one) >= Date.parse(other) ? one : other);

export function useCompanion({ bridge, focusField, startOver = () => window.location.reload() }: {
  bridge: CompanionBridge | undefined;
  focusField: () => void;
  /** The page from the beginning, with nothing left of what was on it. */
  startOver?: () => void;
}) {
  const notifications = useNotificationStore();
  const sight = ref<Sight>(bridge ? "hidden" : "shown");
  /** They know that it is there: only then does it speak and listen. */
  const inSight = computed(() => sight.value === "shown" || sight.value === "aside");
  const stage = useStage({ beginAtOnce: false, heard: inSight, onSend: () => { begunHere.value = true; saidAt.value = Date.now(); noteSeen(); } });
  const { gateway, voice, lang, now, needsSignIn, scene, caption, imageSettings, draft, startAnew, talking, phase, activity, canTalk } = stage;

  // ── Coming and going ────────────────────────────────────────────────────────
  /** A turn runs that was asked for here. One that another page began in this conversation is that page's to tell. */
  const begunHere = ref(false);
  const turns = ref(0);
  /** Until its answer is here, too: a turn often ends together with the last thing it was there for. */
  const running = ref(false);
  const answer = ref<ToRead & { key: string }>(noAnswer());
  /** When somebody last had the conversation before them. */
  const readAt = ref(0);
  const news = ref<News[]>([]);
  /** They are to write or to speak: the field is there. */
  const composing = ref(!bridge);
  /** What they called it for is still to be done: the app has yet to show it, or the gateway to answer. */
  const calledFor = ref<{ by: "hand" | "word"; at: number }>();
  const touchedAt = ref(0);
  const saidAt = ref(0);
  const typedAt = ref(0);
  const talkedAt = ref(0);
  const over = ref(false);
  const putAway = shallowReactive(new Set<string>());
  /** When each question was first seen here. */
  const askedAt = shallowReactive(new Map<string, number>());

  const waiting = computed(() => [...gateway.waitsForMe, ...gateway.sessionUserInputs.map(({ inputId }) => inputId)]);
  watch(waiting, (ids) => {
    for (const id of askedAt.keys()) if (!ids.includes(id)) askedAt.delete(id);
    for (const id of ids) if (!askedAt.has(id)) askedAt.set(id, Date.now());
  }, { immediate: true });

  const reasons = computed<Reason[]>(() => [
    ...waiting.value.map((id) => ({ key: `waits:${id}`, ...(begunHere.value ? {} : { from: (askedAt.get(id) ?? now.value) + ELSEWHERE_MS, inWindow: true }) })),
    ...news.value.filter((item) => !isOver(item)).map((item) => ({ key: newsKey(item), from: item.from, inWindow: true })),
    ...(running.value && begunHere.value ? [{ key: `turn:${turns.value}` }] : []),
    ...(isOver(answer.value) ? [] : [{ key: answer.value.key }]),
    ...(activity.value && begunHere.value ? [{ key: `voice:${turns.value}` }] : []),
    ...(talking.value ? [{ key: "talk", until: talkedAt.value + TALK_MS }] : []),
    { key: "typed", until: draft.value.trim() ? typedAt.value + TYPED_MS : 0 },
    { key: "called", until: touchedAt.value + CALLED_MS },
    ...(over.value ? [{ key: "over" }] : []),
  ]);
  const here = computed(() => !bridge || isHere(reasons.value, putAway, now.value));
  const besideWindow = computed(() => isHere(reasons.value.filter(({ inWindow }) => !inWindow), putAway, now.value));
  const shown = computed(() => sight.value === "shown");
  /** News are told by the app's window as well, when that is what they have before them. */
  const newsTold = computed(() => shown.value || sight.value === "window");

  /** They use it. */
  function touch(): void {
    touchedAt.value = Date.now();
    calledFor.value = undefined;
    noteSeen();
  }
  function putAwayNow(): void {
    if (shown.value) noteSeen();
    for (const { key } of reasons.value) if (!THEIR_DOING.has(key)) putAway.add(key);
    // Nor does it come back to say how far the turn is.
    putAway.add(`voice:${turns.value}`);
    voice.quietTurn();
    [touchedAt.value, typedAt.value, talkedAt.value, over.value, calledFor.value] = [0, 0, 0, false, undefined];
  }
  watch(draft, () => { typedAt.value = Date.now(); });
  watch([phase, activity, () => gateway.isLoading], () => { talkedAt.value = Date.now(); });
  watch(() => gateway.isLoading, (loading) => {
    running.value = loading;
    if (loading) {
      turns.value += 1;
      answer.value = noAnswer();
      return;
    }
    if (!begunHere.value) return;
    const beside = surfaces.value.reduce((sum, { text, rows }) => sum + (text?.length ?? (rows?.length ?? 0) * 30), 0);
    answer.value = { key: `answer:${turns.value}`, ...toRead(readingMs(scene.value.caption.length + beside)), seen: !scene.value.caption && surfaces.value.length === 0 };
    // Back with it, it may stay for as long as it reads it out.
    putAway.delete(`voice:${turns.value}`);
  });
  // Another conversation, or none: what the last one has brought is told there.
  watch(() => gateway.currentSessionId, () => { answer.value = noAnswer(); });

  // ── Called ──────────────────────────────────────────────────────────────────
  function call(by: "hand" | "word"): void {
    putAway.clear();
    if (!goesOn.value && gateway.currentSessionId) gateway.leaveSession();
    touchedAt.value = Date.now();
    composing.value = true;
    calledFor.value = { by, at: Date.now() };
    if (gateway.token && !gateway.connected && !gateway.connecting && !gateway.accessDenied) gateway.connect();
  }
  watch([calledFor, shown, inSight, () => gateway.connected, canTalk, now], async () => {
    const called = calledFor.value;
    if (called?.by === "hand" && shown.value) {
      noteSeen();
      if (!gateway.connected) return;
      calledFor.value = undefined;
      await nextTick();
      focusField();
    } else if (called?.by === "word" && Date.now() - called.at > CALL_WAITS_MS) {
      calledFor.value = undefined;
    } else if (called?.by === "word" && inSight.value && gateway.connected && canTalk.value) {
      calledFor.value = undefined;
      if (!talking.value) await voice.toggleConversation();
    }
  });

  // ── The conversation ────────────────────────────────────────────────────────
  const lastWord = computed(() => Math.max(readAt.value, gateway.messages.at(-1)?.timestamp.getTime() ?? 0));
  /** What was said last still belongs to now, is still to be read, or waits for an answer. */
  const goesOn = computed(() => gateway.isLoading || waiting.value.length > 0 || !answer.value.seen || lastWord.value > now.value - CONVERSATION_MS);
  /** The conversation is on show, and not only a piece of news. */
  const inTalk = computed(() => goesOn.value && (composing.value || talking.value || begunHere.value || !answer.value.seen));
  /** Only what belongs to the last answer: what was shown before it stands in the window, where there is room. */
  const surfaces = computed(() => {
    const { main, sides } = arrange({ shown: scene.value.shown, standing: scene.value.fresh }, null, 1);
    return main ? [...sides, main] : [];
  });
  const finalWords = computed(() => inTalk.value && scene.value.caption !== "");
  /** What keeps it from the gateway; empty while nothing does. */
  const offline = computed(() => (gateway.connected ? "" : gateway.connecting ? stageText.connecting(lang) : stageText.notConnected(lang)));
  const words = computed(() => {
    if (gateway.modelUnreachable && (composing.value || inTalk.value)) return stageText.modelUnreachable(lang);
    if (gateway.accessDenied && composing.value) return stageText.accessDenied(lang);
    if (inTalk.value && (scene.value.asked || scene.value.caption)) return caption.value;
    if (composing.value && !gateway.connected) return gateway.connecting ? stageText.comesOnline(lang) : stageText.offline(lang);
    if (talking.value) return stageText.listening(lang);
    return composing.value ? stageText.greeting(lang) : "";
  });

  async function changeDraft(surface: StageSurface): Promise<void> {
    draft.value = stageText.changeInstead(lang, surface.id, draft.value);
    composing.value = true;
    await nextTick();
    focusField();
  }

  /** The window goes on with the conversation. Held in two places, it would be read out in both. */
  function openWindow(): void {
    const session = gateway.currentSessionId;
    bridge?.open(session && goesOn.value ? { session } : {});
    putAwayNow();
    begunHere.value = false;
    gateway.leaveSession();
  }
  /** The window shows something else, and the conversation stays here. */
  function openBeside(where: { session?: string; path?: string }): void {
    bridge?.open(where);
    putAwayNow();
  }
  // Its form needs more room than a card has.
  watch(imageSettings, (form) => {
    if (!form) return;
    gateway.closeUserInputForm();
    openWindow();
  });

  const tools = computed(() => [
    { name: "window", label: stageText.onStage(lang), path: "M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7", run: openWindow },
    ...(composing.value && goesOn.value && gateway.currentSessionId ? [{ name: "new", label: stageText.newConversation(lang), path: "M12 5v14M5 12h14", run: () => { void startAnew(); } }] : []),
    { name: "away", label: stageText.putAway(lang), path: "M6 6l12 12M18 6L6 18", run: putAwayNow },
  ]);

  // ── Whose it is ─────────────────────────────────────────────────────────────
  const holderOf = (token: string): string => accountOf(token) ?? token;
  /** Whose news and conversation are on this page. */
  let holder = gateway.token && holderOf(gateway.token);
  /** Somebody else has signed in, and the page begins anew for them. */
  const another = ref(false);
  /** The gateway's time up to which every notice has arrived here. */
  const since = ref<string>();
  function recall(): void {
    const account = bridge && accountOf(gateway.token);
    if (!account) return;
    const kept = keptNews(account);
    since.value = kept.since;
    for (const notice of [...kept.news].reverse()) notifications.pushServerNotification(notice);
  }
  recall();
  if (bridge) gateway.catchUpOnNotices({ since: () => since.value, until: (time) => { since.value = later(since.value, time); } });
  // One signs in and out in the app's window, which shares its storage with this page.
  watch(() => gateway.token, (token) => {
    if (!token) {
      gateway.disconnect();
      return;
    }
    if (holder && holder !== holderOf(token)) {
      another.value = true;
      gateway.disconnect();
      gateway.leaveSession();
      startOver();
      return;
    }
    if (!holder) {
      holder = holderOf(token);
      recall();
    }
    if (!gateway.connected) gateway.connect();
  });

  // ── News ────────────────────────────────────────────────────────────────────
  /** Those on show: the newest that have not had their time yet, then the others. */
  const newsShown = computed(() => [...news.value].sort((one, other) => Number(isOver(one)) - Number(isOver(other))).slice(0, SHOWN_NEWS));
  const unseen = computed(() => news.value.filter(({ seen }) => !seen));
  const onCard = computed(() => waiting.value.map((id) => PROMPT + id));
  let known = new Set<string>();
  // The store takes a notice down after some seconds, seen or not. Here it waits for somebody to be there.
  watch(() => notifications.items, (items) => {
    for (const { source, createdAt } of items) if (source === "server") since.value = later(since.value, createdAt);
    const told = items.filter(({ id }) => !onCard.value.includes(id));
    const come = told.filter((item) => !known.has(newsKey(item))).map((item): News => (
      { ...item, ...toRead(NEWS_MS), from: Date.now() + (item.id.startsWith(PROMPT) ? ELSEWHERE_MS : 0) }));
    known = new Set(told.map(newsKey));
    // A question is over when its notice is. The same matter told anew takes the place of what was said before.
    const kept = news.value.filter(({ id }) => !come.some((item) => item.id === id) && (!id.startsWith(PROMPT) || told.some((item) => item.id === id)));
    if (come.length > 0 || kept.length !== news.value.length) news.value = [...come, ...kept].slice(0, KEPT_NEWS);
  }, { immediate: true });
  watch([unseen, since], () => {
    const account = bridge && accountOf(gateway.token);
    if (account) keepNews(account, { since: since.value, news: unseen.value });
  });

  function drop(item: BrowserNotificationItem): void {
    news.value = news.value.filter(({ id }) => id !== item.id);
    notifications.dismiss(item.id);
  }
  /** Read, and done with: the click on it is no wish to talk. */
  function dismiss(item: BrowserNotificationItem): void {
    drop(item);
    if (!composing.value) [touchedAt.value, over.value] = [0, false];
  }
  /** Those on show are read: the next, please. */
  function nextNews(): void {
    for (const item of newsShown.value) drop(item);
  }
  function run(item: BrowserNotificationItem): void {
    drop(item);
    item.action?.run();
  }
  /** What it is about: a conversation goes on right here, everything else has a page of its own in the window. */
  async function open(item: BrowserNotificationItem): Promise<void> {
    drop(item);
    const session = item.targetPath === "/" ? item.sessionId : undefined;
    // For another conversation this one would be left, with the answer that is still to come.
    if (session && running.value && begunHere.value) openBeside({ session });
    else if (session && await gateway.switchSession(session).then(() => true, () => false)) {
      // However long ago its last word was: they want to go on with it.
      [begunHere.value, composing.value, touchedAt.value, readAt.value] = [true, true, Date.now(), Date.now()];
    } else openBeside({ path: item.targetPath || "/" });
  }

  // ── Read or not ─────────────────────────────────────────────────────────────
  /** They deal with it: what is on show is seen, and stays for as long as it takes to read. */
  function noteSeen(): void {
    if (!answer.value.seen) readAt.value = Date.now();
    for (const item of [...newsShown.value, answer.value]) if (!item.seen) Object.assign(item, { seen: true, shown: 0 });
  }
  /** Whether somebody is before the screen; undefined when nobody can tell. */
  async function somebodyThere(): Promise<boolean | undefined> {
    const lately = (at: number): boolean => Date.now() - at < LATELY_MS;
    if (!bridge || (talking.value && lately(saidAt.value))) return true;
    const idle = await bridge.idle().catch(() => null);
    if (idle === null) return lately(Math.max(touchedAt.value, saidAt.value)) || undefined;
    return idle <= NOBODY_THERE_S;
  }
  let before = Date.now();
  let triedAt = before;
  let looking = false;
  watch(now, async (time) => {
    // What a computer that slept had on its screen, nobody has seen for that long.
    const ms = Math.max(0, Math.min(time - before, 2_000));
    before = time;
    const { token, connected, connecting, reconnecting, authFailed, accessDenied } = gateway;
    if (token && !connected && !connecting && !reconnecting && !authFailed && !accessDenied && time - triedAt >= RETRY_MS) {
      triedAt = time;
      gateway.connect();
    }
    if (looking) return;
    const onShow = new Set<ToRead>([...(newsTold.value ? newsShown.value : []), ...(shown.value && inTalk.value ? [answer.value] : [])]);
    const open = [...news.value, answer.value].filter((item) => !item.seen || !isOver(item));
    looking = true;
    const there = open.some((item) => onShow.has(item)) && await somebodyThere();
    looking = false;
    for (const item of open) timeGoesBy(item, ms, { onShow: onShow.has(item), there });
    if (onShow.has(answer.value)) readAt.value = time;
    // Those that are read make room for the next.
    if (news.value.length > SHOWN_NEWS && news.value.some((item) => item.seen && isOver(item))) news.value = news.value.filter((item) => !item.seen || !isOver(item));
  });

  const unread = computed(() => (newsTold.value ? 0 : unseen.value.length + waiting.value.length) + (shown.value || answer.value.seen ? 0 : 1));
  watch(() => ({ signedIn: !needsSignIn.value && !another.value, unread: unread.value }), (state, last) => {
    if (state.signedIn !== last?.signedIn || state.unread !== last.unread) bridge?.tell(state);
  }, { immediate: true });

  watch([here, besideWindow], ([there, own], [wasThere]) => {
    bridge?.show(there, own);
    if (there) return;
    if (wasThere) voice.hush();
    // What somebody had in front of them is no news any more. What nobody has seen stays, and is counted next to the clock.
    news.value = unseen.value;
    composing.value = false;
    calledFor.value = undefined;
    begunHere.value &&= running.value;
  }, { immediate: true });

  /** It would lose something with a new version of this page. */
  const holds = computed(() => here.value || unseen.value.length > 0 || waiting.value.length > 0 || !answer.value.seen || (running.value && begunHere.value) || draft.value.trim() !== "");
  holdAppUpdate(() => Boolean(bridge) && holds.value);
  watch(() => appUpdatePending.value && !holds.value, (ready) => { if (ready) applyAppUpdate(); }, { immediate: true });

  const side = ref<"left" | "right">("right");
  bridge?.onEvent((event) => {
    if (event.type === "called") call(event.by);
    else if (event.type === "side") side.value = event.side;
    else if (event.type === "sight") {
      sight.value = event.sight;
      // Taken from under the pointer, it is not told that the pointer is gone.
      if (event.sight !== "shown") over.value = false;
    } else putAwayNow();
  });

  return {
    ...stage, here, over, side, news, newsShown, composing, inTalk, surfaces, words, finalWords, offline, tools,
    touch, putAwayNow, call, changeDraft, openWindow, dismiss, nextNews, run, open,
  };
}
