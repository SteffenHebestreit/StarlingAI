<template>
  <section class="st-card" :class="side ? 'st-card--side' : 'st-card--main'" :aria-label="stageText.work(language)">
    <header class="st-card__head">
      <StageTile name="work" />
      <h2 class="st-card__title st-card__name">{{ stageText.work(language) }}</h2>
    </header>
    <ol class="st-card__body st-work">
      <li v-for="item in items" :key="item.id" class="st-work__item" :class="`st-work__item--${item.status}`">
        <span class="st-work__mark" role="img" :aria-label="stageText.workStatus(language, item.status)">{{ MARKS[item.status] }}</span>
        <span class="st-work__title">{{ item.title }}<small v-if="item.note">{{ item.note }}</small></span>
        <span class="st-note">{{ item.durationMs === undefined ? "" : formatDuration(item.durationMs) }}</span>
      </li>
    </ol>
  </section>
</template>

<script setup lang="ts">
/** What the running turn does, a line each (stageModel.ts workBoard). The page draws it from the turn's events. */
import { formatDuration } from "@/composables/turnSteps";
import type { TurnLanguage } from "@/composables/turnText";
import type { WorkItem } from "./stageModel";
import { stageText } from "./stageText";
import StageTile from "./StageTile.vue";

defineProps<{ items: WorkItem[]; language: TurnLanguage; side?: boolean }>();
const MARKS: Record<WorkItem["status"], string> = { running: "●", done: "✓", failed: "✕", stopped: "■", skipped: "–", waiting: "○" };
</script>
