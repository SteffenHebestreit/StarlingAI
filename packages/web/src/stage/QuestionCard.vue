<template>
  <section class="st-card st-ask" role="alertdialog" aria-live="assertive" :aria-label="chatText.question(language)">
    <header class="st-card__head">
      <StageTile name="question" />
      <div class="st-card__name">
        <p class="st-label">{{ chatText.question(language) }}</p>
        <h2 class="st-card__title">{{ question.question }}</h2>
      </div>
      <span v-if="left" class="st-note">{{ left }}</span>
    </header>
    <p v-if="question.askedOf !== undefined" class="st-note">{{ chatText.askedOf(language, question.askedOf) }}</p>
    <div v-if="question.choices?.length" class="st-choices">
      <button v-for="choice in question.choices" :key="choice" type="button" class="st-choice" :disabled="!ready" @click="emit('answer', choice)">{{ choice }}</button>
    </div>
    <!-- One field for each question: typing on while the next takes the card's place would answer that one. -->
    <form class="st-ask__free" @submit.prevent="text.trim() && emit('answer', text.trim())">
      <input :key="question.inputId" v-model="text" type="text" class="st-field" :placeholder="chatText.answerPlaceholder(language)" :aria-label="chatText.answerPlaceholder(language)" />
      <button type="submit" class="st-button st-button--main" :disabled="!ready || !text.trim()">{{ chatText.send(language) }}</button>
    </form>
  </section>
</template>

<script setup lang="ts">
/** A question of the assistant's (ask_user), with its choices to click. */
import { chatText } from "@/composables/chatText";
import type { TurnLanguage } from "@/composables/turnText";
import type { PendingInputRequest } from "@/composables/turnPrompts";
import StageTile from "./StageTile.vue";

defineProps<{ question: PendingInputRequest; ready: boolean; left: string; language: TurnLanguage }>();
const emit = defineEmits<{ answer: [answer: string] }>();
const text = defineModel<string>({ required: true });
</script>
