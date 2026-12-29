<template>
  <section class="st-card" :class="[`st-card--${surface.kind}`, side ? 'st-card--side' : 'st-card--main']" :aria-label="title">
    <header class="st-card__head">
      <StageTile :name="surface.kind" />
      <div class="st-card__name">
        <p v-if="surface.title" class="st-label">{{ stageText.kind(language, surface.kind) }}</p>
        <h2 class="st-card__title">{{ title }}</h2>
      </div>
      <button v-if="side || canOpen" type="button" class="st-link" :aria-label="`${stageText.kind(language, surface.kind)}: ${title}`" @click="emit('open')">⤢</button>
    </header>

    <!-- Text from outside, drawn as text: a mustache escapes it, and nothing here reads Markdown or HTML. -->
    <div v-if="surface.kind === 'table'" class="st-card__body st-table" tabindex="0">
      <table>
        <thead v-if="surface.columns?.some(Boolean)">
          <tr><th v-for="(column, at) in surface.columns" :key="at" scope="col" :class="{ 'st-number': figures[at] }">{{ column }}</th></tr>
        </thead>
        <tbody>
          <tr v-for="(row, at) in surface.rows" :key="at"><td v-for="(cell, place) in row" :key="place" :class="{ 'st-number': figures[place] }">{{ cell }}</td></tr>
        </tbody>
      </table>
    </div>
    <pre v-else-if="surface.kind === 'output'" ref="output" class="st-card__body st-output" tabindex="0">{{ surface.text }}</pre>
    <template v-else-if="surface.kind === 'draft'">
      <dl v-if="surface.to || surface.subject" class="st-draft__to">
        <template v-if="surface.to"><dt>{{ stageText.to(language) }}</dt><dd>{{ surface.to }}</dd></template>
        <template v-if="surface.subject"><dt>{{ stageText.subject(language) }}</dt><dd>{{ surface.subject }}</dd></template>
      </dl>
      <div class="st-card__body st-text" tabindex="0">{{ surface.text }}</div>
    </template>
    <!-- eslint-disable-next-line vue/no-v-html -- sanitized in answerMarkup.ts -->
    <div v-else-if="surface.kind === 'answer'" class="st-card__body st-text st-answer prose prose-invert" tabindex="0" v-html="answerHtml(surface.id, surface.text ?? '')" />
    <div v-else class="st-card__body st-text" tabindex="0">{{ surface.text }}</div>

    <footer class="st-card__foot">
      <span class="st-note">{{ [stageText.from(language, surface), cut].filter(Boolean).join(" · ") }}</span>
      <span v-if="!side" class="st-card__actions">
        <button v-if="surface.kind !== 'table'" type="button" class="st-button" @click="copy">{{ copyLabel }}</button>
        <template v-if="surface.kind === 'draft' && live">
          <button type="button" class="st-button" @click="emit('change')">{{ stageText.change(language) }}</button>
          <button v-if="surface.to" type="button" class="st-button st-button--main" :disabled="busy" @click="emit('send')">{{ stageText.sendDraft(language) }}</button>
        </template>
      </span>
    </footer>
  </section>
</template>

<script setup lang="ts">
/** One surface of the stage (stageModel.ts), large or beside the large one. */
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { writeClipboard } from "@/composables/clipboard";
import type { TurnLanguage } from "@/composables/turnText";
import { answerHtml } from "./answerMarkup";
import { figureColumns, type StageSurface } from "./stageModel";
import { stageText } from "./stageText";
import StageTile from "./StageTile.vue";

const props = defineProps<{
  surface: StageSurface;
  language: TurnLanguage;
  side?: boolean;
  /** There is a larger place for it, also where it is no small one beside another. */
  canOpen?: boolean;
  /** It stands on the stage now. An earlier one can be read, but its buttons would speak of something long past. */
  live?: boolean;
  /** A turn runs: a draft is not sent into it. */
  busy?: boolean;
}>();
const emit = defineEmits<{ open: []; change: []; send: [] }>();

const title = computed(() => props.surface.title || stageText.kind(props.language, props.surface.kind));
const cut = computed(() => {
  const { cutFrom, columnsCutFrom, kind, rows, columns } = props.surface;
  if (kind === "table") {
    return [
      ...(cutFrom ? [stageText.firstRows(props.language, rows?.length ?? 0, cutFrom)] : []),
      ...(columnsCutFrom ? [stageText.firstColumns(props.language, columns?.length || (rows?.[0]?.length ?? 0), columnsCutFrom)] : []),
    ].join(" · ");
  }
  if (!cutFrom) return "";
  return kind === "output" ? stageText.lastPart(props.language) : stageText.firstPart(props.language);
});
const figures = computed(() => figureColumns(props.surface.rows ?? []));

const output = ref<HTMLElement | null>(null);
/** How it went is said at the end of an output. */
const toEnd = (): void => { if (output.value) output.value.scrollTop = output.value.scrollHeight; };
onMounted(toEnd);
watch(() => props.surface.text, () => nextTick(toEnd));

const copyState = ref<"" | "done" | "failed">("");
const copyLabel = computed(() => (copyState.value === "done" ? stageText.copied : copyState.value === "failed" ? stageText.copyFailed : stageText.copy)(props.language));
watch(() => props.surface.id, () => { copyState.value = ""; });
async function copy(): Promise<void> {
  copyState.value = await writeClipboard(props.surface.text ?? "").then(() => "done" as const, () => "failed" as const);
}
</script>
