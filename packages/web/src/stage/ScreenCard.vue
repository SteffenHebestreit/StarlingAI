<template>
  <section class="st-card st-screen" :class="side ? 'st-card--side' : 'st-card--main'" :aria-label="stageText.screen(language)">
    <header class="st-card__head">
      <StageTile name="screen" />
      <h2 class="st-card__title st-card__name">{{ stageText.screen(language) }}<small v-if="picture?.activeWindow?.title"> · {{ picture.activeWindow.title }}</small></h2>
      <button type="button" class="st-button st-button--stop" :disabled="halting" @click="halt">{{ stageText.halt(language) }}</button>
    </header>
    <div class="st-card__body st-screen__view">
      <img v-if="picture?.dataUrl.startsWith('data:image/')" :src="picture.dataUrl" :alt="stageText.screen(language)" />
      <p v-else class="st-note">{{ stageText.screenWaiting(language) }}</p>
    </div>
    <p v-if="failed" class="st-error" role="alert">{{ stageText.haltFailed(language, failed) }}</p>
  </section>
</template>

<script setup lang="ts">
/** The computer the assistant works on, live, with a button that ends that session at once. */
import { computed, ref } from "vue";
import { useComputerStore } from "@/stores/computer";
import type { TurnLanguage } from "@/composables/turnText";
import { stageText } from "./stageText";
import StageTile from "./StageTile.vue";

const props = defineProps<{ sessionId: string; language: TurnLanguage; side?: boolean }>();
const computer = useComputerStore();
const picture = computed(() => (computer.latestScreenshot?.computerSessionId === props.sessionId ? computer.latestScreenshot : null));
const halting = ref(false);
const failed = ref("");
async function halt(): Promise<void> {
  halting.value = true;
  failed.value = "";
  try {
    await computer.emergencyStop(props.sessionId);
  } catch (error) {
    failed.value = error instanceof Error ? error.message : String(error);
  } finally {
    halting.value = false;
  }
}
</script>
