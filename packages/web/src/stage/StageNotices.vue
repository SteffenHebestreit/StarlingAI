<template>
  <div v-if="gateway.modelUnreachable || gateway.accessDenied || latest.length > 0" class="st-notices">
    <p v-if="gateway.modelUnreachable" class="st-notice st-notice--warn" role="alert">{{ stageText.modelUnreachable(language) }}</p>
    <p v-if="gateway.accessDenied" class="st-notice st-notice--warn" role="alert">
      {{ stageText.accessDenied(language) }} <RouterLink to="/" class="st-link">{{ stageText.toDashboard(language) }}</RouterLink>
    </p>
    <section v-for="item in latest" :key="item.id" class="st-notice" :class="`st-notice--${item.level}`" role="status">
      <strong>{{ item.title }}</strong>
      <p>{{ item.message }}</p>
      <div class="st-card__actions">
        <button v-if="item.action" type="button" class="st-link" @click="run(item)">{{ item.action.label }}</button>
        <button v-else-if="ofConversation(item)" type="button" class="st-link" @click="open(item)">{{ stageText.openNotice(language) }}</button>
        <RouterLink v-else-if="item.targetPath && item.targetPath !== '/'" :to="item.targetPath" class="st-link">{{ stageText.openNotice(language) }}</RouterLink>
        <button type="button" class="st-link" @click="takeDown(item)">{{ chatText.dismiss(language) }}</button>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
/**
 * What the dashboard tells in its toasts and banners. A bare page has none of them (App.vue), and an
 * approval that was over when it was clicked, or one that waits in another conversation, is told nowhere else.
 */
import { computed } from "vue";
import { useRouter } from "vue-router";
import { matterOf, PROMPT, questionsOf, useToldHere } from "@/companion/told";
import { chatText } from "@/composables/chatText";
import type { TurnLanguage } from "@/composables/turnText";
import { useGatewayStore } from "@/stores/gateway";
import { useNotificationStore, type BrowserNotificationItem } from "@/stores/notifications";
import { stageText } from "./stageText";

defineProps<{ language: TurnLanguage }>();
const gateway = useGatewayStore();
const notifications = useNotificationStore();
const router = useRouter();
/** What the store calls the notice of a card (gateway.ts promptNotice): said twice where the card stands on this page. */
const onCard = computed(() => [gateway.pendingApproval?.approvalId, gateway.pendingInputRequest?.inputId].map((id) => `prompt:${id}`));
/** As many as fit over the figure; the next one comes up when one of them goes. */
const latest = computed(() => notifications.items.filter(({ id }) => !onCard.value.includes(id)).slice(0, 3));
const { takeDown } = useToldHere(() => [...latest.value.map(matterOf), ...questionsOf(gateway).map((id) => PROMPT + id)]);

function run(item: BrowserNotificationItem): void {
  takeDown(item);
  item.action?.run();
}
/** Whether it is about another conversation of the person's. A job's notice names a session too, the job's
 *  own: what they say next would go into it. That one leads to the jobs. */
const ofConversation = ({ sessionId, targetPath }: BrowserNotificationItem): boolean =>
  targetPath === "/" && Boolean(sessionId) && sessionId !== gateway.currentSessionId;

/** The conversation a notice is about, on this page. One that is gone opens in the list, which says so. */
async function open(item: BrowserNotificationItem): Promise<void> {
  const sessionId = item.sessionId!;
  takeDown(item);
  await gateway.switchSession(sessionId).catch(() => router.push({ path: "/sessions", query: { sessionId } }));
}
</script>
