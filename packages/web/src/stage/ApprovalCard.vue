<template>
  <section class="st-card st-ask st-ask--approval" role="alertdialog" aria-live="assertive" :aria-label="chatText.approvalRequired(language)">
    <header class="st-card__head">
      <StageTile name="approval" />
      <div class="st-card__name">
        <p class="st-label">
          {{ chatText.approvalRequired(language) }}<template v-if="waiting > 1"> · {{ chatText.approvalsWaiting(language, waiting) }}</template>
        </p>
        <h2 class="st-card__title">{{ toolLabel(approval.toolName, language) }}</h2>
      </div>
      <span v-if="left" class="st-note">{{ left }}</span>
    </header>
    <p v-if="approval.askedOf !== undefined" class="st-note">{{ chatText.askedOf(language, approval.askedOf) }}</p>
    <p v-if="approval.reason">{{ approval.reason }}</p>
    <ApprovalArgs class="st-ask__args" :args="approval.args" :language="language" />
    <p v-if="bySpeech !== undefined" class="st-note">{{ bySpeech ? chatText.approvalBySpeech(language) : chatText.approvalNeedsClick(language) }}</p>
    <div class="st-card__actions">
      <button type="button" class="st-button st-button--main" :disabled="!ready" @click="emit('answer', true)">{{ chatText.approve(language) }}</button>
      <button type="button" class="st-button" :disabled="!ready" @click="emit('answer', false)">{{ chatText.deny(language) }}</button>
    </div>
  </section>
</template>

<script setup lang="ts">
/**
 * An approval the turn waits for. The page draws it from the gateway's own event, with the call's real
 * name and arguments. No surface of the assistant's gets this look, nor these buttons.
 */
import ApprovalArgs from "@/components/ApprovalArgs.vue";
import { chatText } from "@/composables/chatText";
import { toolLabel, type TurnLanguage } from "@/composables/turnText";
import type { PendingApproval } from "@/composables/turnPrompts";
import StageTile from "./StageTile.vue";

defineProps<{
  approval: PendingApproval;
  waiting: number;
  /** The card takes an answer now (composables/cardAnswer.ts). */
  ready: boolean;
  left: string;
  /** In a conversation by voice: whether a spoken yes counts. */
  bySpeech?: boolean;
  language: TurnLanguage;
}>();
const emit = defineEmits<{ answer: [approved: boolean] }>();
</script>
