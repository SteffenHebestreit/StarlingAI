/**
 * What the figure on the desktop does (pages/Companion.vue): when it comes and goes, what it has to tell,
 * and the conversation that is held with it. The app says what the person sees of it (desktop/bridge.ts).
 *
 * What it has to tell, news or the answer to what was asked here, waits until somebody has had the time to
 * read it, and is counted next to the clock till then. The app's window tells the same news (told.ts).
 */
import { computed, nextTick, ref, shallowReactive, watch } from "vue";
import { appUpdatePending, applyAppUpdate, holdAppUpdate } from "../composables/appUpdate";
import type { CompanionBridge, Sight } from "../desktop/bridge";
import { arrange, type StageSurface } from "../stage/stageModel";
import { stageText } from "../stage/stageText";
import { useStage } from "../stage/useStage";
import { useNotificationStore, type BrowserNotificationItem } from "../stores/notifications";
import {
  CALL_WAITS_MS, CALLED_MS, CONVERSATION_MS, ELSEWHERE_MS, isHere, LATELY_MS, NEWS_MS, readingMs, SHOWN_NEWS, timeGoesBy, toRead, WINDOW_TELLS_MS,
  type Reason, type ToRead,
} from "./companionModel";
import { accountOf, ANSWER, holderOf, keepNews, keptNews } from "./keptNews";
import { joinTold, matterOf, PROMPT, questionsOf } from "./told";

const KEPT_NEWS = 20;
/** As many as the window can have told before this page hears of them. */
const KEPT_TOLD = 200;
/** A talk nobody goes on with ends, whatever else the figure is there for: the microphone is not left open. */
const TALK_MS = 40_000;
/** They wait for what they have asked for. */
const TALK_WAITS_MS = 180_000;
/** Somebody speaks, or is spoken to. */
const IN_WORDS: ReadonlySet<string> = new Set(["hearing", "transcribing", "speaking"]);
const TYPED_MS = 120_000;
/** The store gives up a connection after some attempts, until somebody looks at the page. Nobody looks at a figure that does not come. */
const RETRY_MS = 30_000;
/** What somebody does with it: sent away, it is over, and nothing to be remembered. */
const THEIR_DOING: ReadonlySet<string> = new Set(["talk", "typed", "called", "over"]);

export interface News extends BrowserNotificationItem, ToRead { from: number }
const newsKey = ({ id, createdAt }: Pick<BrowserNotificationItem, "id" | "createdAt">): string => `news:${id}:${createdAt}`;
interface Answer extends ToRead {
  key: string;
  /** What is kept of it, in case this page is gone before somebody comes. */
  notice?: BrowserNotificationItem;
}
const noAnswer = (): Answer => ({ key: "", ...toRead(0), seen: true, over: true });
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
  const { gateway, voice, lang, now, needsSignIn, scene, caption, imageSettings, draft, note, sending, startAnew, talking, phase, activity, canTalk, lookForSpeech, voiceNotice } = stage;

  // ── Coming and going ────────────────────────────────────────────────────────
  /** A turn runs that was asked for here. One that another page began in this conversation is that page's to tell. */
  const begunHere = ref(false);
  /** One matter, from the Enter to the answer: words on their way, the turn, and what was added to it and goes out as the next one. */
  const underWay = computed(() => sending.value || gateway.isLoading || gateway.messages.some(({ steer }) => steer?.state === "held"));
  const turns = ref(0);
  /** Until its answer is here, too: a turn often ends together with the last thing it was there for. */
  const running = ref(false);
  const answer = ref<Answer>(noAnswer());
  /** When somebody last had the conversation before them. */
  const readAt = ref(0);
  const news = ref<News[]>([]);
  /** They are to write or to speak: the field is there. */
  const composing = ref(!bridge);
  /** What they called it for is still to be done: the app has yet to show it, or the gateway to answer. */
  const calledFor = ref<{ word: string | undefined; at: number; away: readonly string[] }>();
  /** Called by voice, it could not listen. */
  const deaf = ref(false);
  const touchedAt = ref(0);
  const saidAt = ref(0);
  const typedAt = ref(0);
  const talkedAt = ref(0);
  const over = ref(false);
  const putAway = shallowReactive(new Set<string>());
  /** When each question was first seen here. */
  const askedAt = shallowReactive(new Map<string, number>());

  const waiting = computed(() => questionsOf(gateway));
  watch(waiting, (ids) => {
    for (const id of askedAt.keys()) if (!ids.includes(id)) askedAt.delete(id);
    for (const id of ids) if (!askedAt.has(id)) askedAt.set(id, Date.now());
  }, { immediate: true });

  /** What somebody has had before them in the app's window, and when they first did. */
  const toldThere = shallowReactive(new Map<string, number>());
  /** The window has some time for what it tells as well. Noticed there by then, it is its matter; the rest comes with the figure, beside it. */
  const inWindow = (matter: string | undefined, from: number): boolean => matter !== undefined && (toldThere.get(matter) ?? now.value) < from + WINDOW_TELLS_MS;
  const talkEnds = computed(() => talkedAt.value + (phase.value === "thinking" ? TALK_WAITS_MS : TALK_MS));

  const reasons = computed<Reason[]>(() => [
    ...waiting.value.map((id) => {
      const from = (askedAt.get(id) ?? now.value) + ELSEWHERE_MS;
      return { key: `waits:${id}`, ...(begunHere.value ? {} : { from, inWindow: inWindow(PROMPT + id, from) }) };
    }),
    ...news.value.filter(({ over }) => !over).map((item) => ({ key: newsKey(item), from: item.from, inWindow: item.shown === 0 && inWindow(matterOf(item), item.from) })),
    ...(running.value && begunHere.value ? [{ key: `turn:${turns.value}` }] : []),
    ...(answer.value.over ? [] : [{ key: answer.value.key }]),
    ...(activity.value && begunHere.value ? [{ key: `voice:${turns.value}` }] : []),
    ...(talking.value ? [{ key: "talk", until: talkEnds.value }] : []),
    { key: "typed", until: draft.value.trim() ? typedAt.value + TYPED_MS : 0 },
    { key: "called", until: touchedAt.value + CALLED_MS },
    ...(over.value ? [{ key: "over" }] : []),
  ]);
  const here = computed(() => !bridge || isHere(reasons.value, putAway, now.value));
  const besideWindow = computed(() => isHere(reasons.value.filter(({ inWindow }) => !inWindow), putAway, now.value));
  const shown = computed(() => sight.value === "shown");

  /** What they called it for is done in another way, or no more. */
  function forgetCall(): void {
    // Until somebody fetches what was said since, the app does not listen for the word.
    if (calledFor.value?.word !== undefined) void bridge?.heard();
    calledFor.value = undefined;
  }
  /** They use it. */
  function touch(): void {
    touchedAt.value = Date.now();
    forgetCall();
    noteSeen();
  }
  let pointerAt: { screenX: number; screenY: number } | undefined;
  /** The pointer is there, or has left it. One that rests where the figure has come is no hand on it. */
  function pointed(at?: { screenX: number; screenY: number }): void {
    const moved = at && pointerAt && (at.screenX !== pointerAt.screenX || at.screenY !== pointerAt.screenY);
    // Nor does it come back for a hand that has just sent it away.
    over.value = Boolean(here.value && at && (over.value || moved));
    pointerAt = at && { screenX: at.screenX, screenY: at.screenY };
  }
  function putAwayNow(): void {
    noteSeen();
    for (const { key } of reasons.value) if (!THEIR_DOING.has(key)) putAway.add(key);
    // Nor does it come back to say how far the turn is.
    putAway.add(`voice:${turns.value}`);
    voice.quietTurn();
    forgetCall();
    [touchedAt.value, typedAt.value, talkedAt.value, over.value] = [0, 0, 0, false];
  }
  watch(draft, () => { typedAt.value = Date.now(); });
  // What it says of its work meanwhile asks for no answer, and is no phase of the talk: it does not keep the microphone open.
  watch([talking, phase], () => { talkedAt.value = Date.now(); });
  watch(underWay, (loading) => {
    running.value = loading;
    if (loading) {
      turns.value += 1;
      answer.value = noAnswer();
      return;
    }
    if (!begunHere.value) return;
    const { caption: said } = scene.value;
    const beside = surfaces.value.reduce((sum, { text, rows }) => sum + (text?.length ?? (rows?.length ?? 0) * 30), 0);
    const { currentSessionId: sessionId } = gateway;
    answer.value = {
      key: `answer:${turns.value}`, ...toRead(readingMs(said.length + beside)), seen: !said && surfaces.value.length === 0,
      ...(sessionId ? { notice: {
        id: ANSWER + sessionId, title: stageText.answerCame(lang), message: said || stageText.somethingToSee(lang), level: "info", createdAt: new Date().toISOString(), source: "local", sessionId, targetPath: "/",
      } } : {}),
    };
    // Back with it, it may stay for as long as it reads it out.
    putAway.delete(`voice:${turns.value}`);
  });
  // Another conversation, or none: what the last one has brought is told there.
  watch(() => gateway.currentSessionId, () => { answer.value = noAnswer(); });

  // ── Called ──────────────────────────────────────────────────────────────────
  /** By hand, or by the wake word. */
  function call({ word }: { word?: string } = {}): void {
    // By hand, they have not waited for the talk they called for.
    if (word === undefined) forgetCall();
    const away = [...putAway];
    putAway.clear();
    if (!goesOn.value && gateway.currentSessionId) gateway.leaveSession();
    // Since a reload the last answer is only a notice. The conversation goes on here, and shows it itself.
    const kept = news.value.find(({ id }) => id === ANSWER + gateway.currentSessionId);
    if (kept) {
      remove(kept);
      answer.value = { key: newsKey(kept), ...toRead(NEWS_MS), notice: kept };
    }
    touchedAt.value = Date.now();
    composing.value = true;
    calledFor.value = { word, at: Date.now(), away };
    deaf.value = false;
    lookForSpeech();
    if (gateway.token && !gateway.connected && !gateway.connecting && !gateway.accessDenied) gateway.connect();
  }
  watch([calledFor, shown, inSight, () => gateway.connected, canTalk, now], async () => {
    const called = calledFor.value;
    if (!called) return;
    const { word, at, away } = called;
    /** Perhaps nobody has called. What was sent away does not stand there for whoever comes by. */
    const sendAway = (): void => { for (const key of away) putAway.add(key); };
    if (word === undefined && shown.value) {
      // It may have been covered since, and the person gone.
      if (Date.now() - at <= CALL_WAITS_MS) noteSeen();
      if (!gateway.connected) return;
      calledFor.value = undefined;
      await nextTick();
      focusField();
    } else if (word !== undefined && Date.now() - at > CALL_WAITS_MS) {
      calledFor.value = undefined;
      deaf.value = true;
      sendAway();
    } else if (word !== undefined && inSight.value && gateway.connected && canTalk.value) {
      calledFor.value = undefined;
      await voice.answerCall({ word, sound: () => bridge!.heard(), inVain: ({ cannotHear }) => {
        // Without a microphone nobody has fetched what was said since.
        void bridge?.heard();
        // It goes again when nobody was there who called, unless somebody has clicked on it meanwhile.
        const used = touchedAt.value > at;
        // That it cannot hear them is still to be read.
        if (cannotHear) touchedAt.value = Date.now();
        else if (!used) touchedAt.value = 0;
        if (!used) sendAway();
      } });
    }
  });

  // ── The conversation ────────────────────────────────────────────────────────
  const lastWord = computed(() => Math.max(readAt.value, gateway.messages.at(-1)?.timestamp.getTime() ?? 0));
  /** Words of theirs that no turn has read yet are on this page and nowhere else. */
  const unheard = computed(() => sending.value || gateway.messages.some(({ steer }) => steer && steer.state !== "consumed"));
  /** What was said last still belongs to now, is still to be read, or waits for an answer. */
  const goesOn = computed(() => underWay.value || unheard.value || waiting.value.length > 0 || !answer.value.seen || lastWord.value > now.value - CONVERSATION_MS);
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
    if (!composing.value) return "";
    return deaf.value && !canTalk.value ? stageText.cannotListen(lang) : stageText.greeting(lang);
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
    if (unheard.value) {
      openBeside(session ? { session } : {});
      return;
    }
    bridge?.open(session && goesOn.value ? { session } : {});
    putAwayNow();
    begunHere.value = false;
    gateway.leaveSession();
  }
  /** The window shows something, and the conversation stays here. */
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
  /** Whose news and conversation are on this page. */
  let holder = holderOf(gateway.token);
  /** Somebody else has signed in, and the page begins anew for them. */
  const another = ref(false);
  /** The gateway's time up to which every notice has arrived here. */
  const since = ref<string>();
  function recall(): void {
    const account = bridge && accountOf(gateway.token);
    if (!account) return;
    const kept = keptNews(account);
    since.value = kept.since;
    for (const notice of [...kept.news].reverse()) {
      if (notice.id?.startsWith(ANSWER)) notifications.pushLocalNotification(notice);
      else notifications.pushServerNotification(notice);
    }
  }
  recall();
  if (bridge) gateway.catchUpOnNotices({ since: () => since.value, until: (time) => { since.value = later(since.value, time); } });
  // One signs in and out in the app's window, which shares its storage with this page. Signed out, the store lets go of the connection.
  watch(() => gateway.token, (token) => {
    if (!token) return;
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
  const newsShown = computed(() => [...news.value].sort((one, other) => Number(one.over) - Number(other.over)).slice(0, SHOWN_NEWS));
  const unseen = computed(() => news.value.filter(({ seen }) => !seen));
  const onCard = computed(() => waiting.value.map((id) => PROMPT + id));
  const isQuestion = ({ id }: BrowserNotificationItem): boolean => id.startsWith(PROMPT);
  let known = new Set<string>();
  // The store takes a notice down after some seconds, seen or not. Here it waits for somebody to be there.
  watch(() => notifications.items, (items) => {
    for (const { source, createdAt } of items) if (source === "server") since.value = later(since.value, createdAt);
    const told = items.filter(({ id }) => !onCard.value.includes(id));
    const come = told.filter((item) => !known.has(newsKey(item)) && (isQuestion(item) || !toldThere.has(matterOf(item) ?? ""))).map((item): News => (
      { ...item, ...toRead(NEWS_MS), from: Date.now() + (isQuestion(item) ? ELSEWHERE_MS : 0) }));
    known = new Set(told.map(newsKey));
    // A question is over when its notice is. The same matter told anew takes the place of what was said before.
    const kept = news.value.filter((item) => !come.some(({ id }) => item.id === id) && (!isQuestion(item) || told.some(({ id }) => item.id === id)));
    if (come.length > 0 || kept.length !== news.value.length) news.value = [...come, ...kept].slice(0, KEPT_NEWS);
  }, { immediate: true });
  const keptAnswer = computed(() => (answer.value.seen || !answer.value.notice ? [] : [answer.value.notice]));
  watch([unseen, since, keptAnswer], () => {
    const account = bridge && accountOf(gateway.token);
    // Somebody else may have signed in: these are not theirs.
    if (account && account === holder) keepNews(account, { since: since.value, news: [...keptAnswer.value, ...unseen.value] });
  });

  function remove(item: BrowserNotificationItem): void {
    news.value = news.value.filter(({ id }) => id !== item.id);
    notifications.dismiss(item.id);
  }
  const tellWindow = bridge && joinTold(({ matter, done }) => {
    // Told again when it stands on another of its pages: what was noticed in time stays noticed in time.
    if (!toldThere.has(matter)) toldThere.set(matter, Date.now());
    if (toldThere.size > KEPT_TOLD) toldThere.delete(toldThere.keys().next().value!);
    const item = news.value.find((one) => matterOf(one) === matter);
    if (!item || (isQuestion(item) && !done)) return;
    // What stands here by now stays for its time: they may be reading it.
    if (item.shown > 0 && !done) item.seen = true;
    else remove(item);
  });
  /** Somebody has dealt with it here, and need not once more in the window. */
  function drop(item: BrowserNotificationItem): void {
    remove(item);
    const matter = matterOf(item);
    if (matter) tellWindow?.({ matter, done: true });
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
  /** What it is about: a conversation goes on right here, everything else has a page of its own in the window, or is on the stage as on all of them. */
  async function open(item: BrowserNotificationItem): Promise<void> {
    const session = item.targetPath === "/" ? item.sessionId : undefined;
    // For another conversation this one would be left, with the answer that is still to come, or with words that are nowhere else.
    if (session && ((running.value && begunHere.value) || unheard.value)) openBeside({ session });
    else if (session && await gateway.switchSession(session).then(() => true, () => false)) {
      // However long ago its last word was: they want to go on with it.
      [begunHere.value, composing.value, touchedAt.value, readAt.value] = [true, true, Date.now(), Date.now()];
    } else openBeside(session ? { session } : { path: item.targetPath || "/stage" });
    // Last of all: the next piece of news moves up into its place, and nobody has seen that one.
    drop(item);
  }

  // ── Read or not ─────────────────────────────────────────────────────────────
  /** They deal with it: what is on show is seen, and stays for as long as it takes to read. */
  function noteSeen(): void {
    if (!shown.value) return;
    if (!answer.value.seen) readAt.value = Date.now();
    for (const item of [...newsShown.value, answer.value]) if (!item.seen) Object.assign(item, { seen: true, shown: 0, over: false });
  }
  /** So long nobody has used this computer; undefined when nobody can tell. */
  async function unusedFor(): Promise<number | undefined> {
    const lately = (at: number): boolean => Date.now() - at < LATELY_MS;
    if (!bridge) return 0;
    const idle = await bridge.idle().catch(() => null);
    if (idle === null) return lately(Math.max(touchedAt.value, saidAt.value)) ? 0 : undefined;
    // Who talks with it needs no key for that. On a locked screen they see nothing of it all the same.
    return talking.value && lately(saidAt.value) && idle !== Infinity ? 0 : idle * 1_000;
  }
  let before = Date.now();
  // Never yet: whoever signs in after the app has looked for that, and before this page is there to hear of it, is found at the first look.
  let triedAt = 0;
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
    if (IN_WORDS.has(phase.value)) talkedAt.value = time;
    else if (talking.value && time >= talkEnds.value) voice.hush();
    if (looking) return;
    const onShow = new Set<ToRead>(shown.value ? [...newsShown.value, ...(inTalk.value ? [answer.value] : [])] : []);
    const open = [...news.value, answer.value].filter((item) => !item.seen || !item.over);
    looking = true;
    const unused = open.some((item) => onShow.has(item)) ? await unusedFor() : undefined;
    looking = false;
    for (const item of open) timeGoesBy(item, ms, { onShow: onShow.has(item), unused });
    if (onShow.has(answer.value)) readAt.value = time;
    // Those that are read make room for the next.
    if (news.value.length > SHOWN_NEWS && news.value.some(({ seen, over }) => seen && over)) news.value = news.value.filter(({ seen, over }) => !seen || !over);
  });

  // While the window is in front, it has its time to tell them.
  const unread = computed(() => (shown.value || sight.value === "window" ? 0 : unseen.value.length + waiting.value.length) + (shown.value || answer.value.seen ? 0 : 1));
  watch([() => !needsSignIn.value && !another.value, unread, talking], ([signedIn, count, listens]) => bridge?.tell({ signedIn, unread: count, listens }), { immediate: true });

  watch([here, besideWindow], ([there, own], [wasThere]) => {
    bridge?.show(there, own);
    if (there) return;
    if (wasThere) voice.hush();
    // What somebody had in front of them is no news any more. What nobody has seen stays, and is counted next to the clock.
    news.value = unseen.value;
    composing.value = false;
    calledFor.value = undefined;
    begunHere.value &&= running.value;
    // What it said of itself was for this time. Why words were not sent stays with them in the field.
    voiceNotice.value = "";
    if (!draft.value.trim()) note.value = "";
  }, { immediate: true });

  /** It would lose something with a new version of this page. */
  const holds = computed(() => here.value || unheard.value || unseen.value.length > 0 || waiting.value.length > 0 || !answer.value.seen || (running.value && begunHere.value) || draft.value.trim() !== "");
  holdAppUpdate(() => Boolean(bridge) && holds.value);
  watch(() => appUpdatePending.value && !holds.value, (ready) => { if (ready) applyAppUpdate(); }, { immediate: true });

  const side = ref<"left" | "right">("right");
  bridge?.onEvent((event) => {
    if (event.type === "called") call(event.by === "word" ? { word: event.word } : {});
    else if (event.type === "side") side.value = event.side;
    else if (event.type === "sight") {
      sight.value = event.sight;
      // Taken from under the pointer, it is not told that the pointer is gone.
      pointed();
    } else putAwayNow();
  });

  return {
    ...stage, here, over, side, news, newsShown, composing, inTalk, surfaces, words, finalWords, offline, tools,
    touch, pointed, putAwayNow, call, changeDraft, openWindow, dismiss, nextNews, run, open,
  };
}
