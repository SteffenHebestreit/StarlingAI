<template>
  <div class="approval-args">
    <!-- With the keys as well: it takes the focus. -->
    <div ref="box" class="approval-args__box" tabindex="0">
      <dl v-if="shown.length" class="approval-args__list">
        <template v-for="[name, value] in shown" :key="name"><dt>{{ name }}</dt><dd>{{ value }}</dd></template>
      </dl>
      <p v-else class="approval-args__none">{{ chatText.approvalNoArguments(language) }}</p>
      <div ref="end" class="approval-args__end" />
    </div>
    <p v-if="more" class="approval-args__more" aria-hidden="true">{{ chatText.approvalGoesOn(language) }}</p>
  </div>
</template>

<script setup lang="ts">
/**
 * What a call that waits for an approval would be given: a text as the text it is, whole, with its own lines, and wrapped
 * where it is too long for the card. As JSON on lines that did not wrap, the end of a long command was out of sight, and
 * nothing said so. The card of the chat, of the stage and of the figure on the desktop all show it with this.
 */
import { computed, ref } from "vue";
import { shownArgs, withHiddenShown } from "@/composables/approvalArgs";
import { chatText } from "@/composables/chatText";
import { useMoreBelow } from "@/composables/moreBelow";
import type { TurnLanguage } from "@/composables/turnText";

const props = defineProps<{ args: Readonly<Record<string, unknown>>; language: TurnLanguage }>();
const shown = computed(() => Object.entries(shownArgs(props.args, props.language)).map(([name, value]) =>
  [withHiddenShown(name), withHiddenShown(typeof value === "string" ? value : JSON.stringify(value, null, 2))] as const));
const box = ref<HTMLElement | null>(null);
const end = ref<HTMLElement | null>(null);
const more = useMoreBelow(box, end);
</script>

<style scoped>
/* Each card sets how high the box may get, and what it stands on. */
.approval-args { position: relative; display: flex; flex-direction: column; overflow: hidden; }
.approval-args__box { flex: 0 1 auto; min-height: 0; max-height: var(--args-height); padding: var(--args-room, 0); overflow: auto; }
/* A name can be as long as whoever made the call likes. It must not take the width from its value. */
.approval-args__list { display: grid; grid-template-columns: fit-content(40%) minmax(0, 1fr); gap: 0.25rem 1rem; margin: 0; }
.approval-args__list dt { min-width: 6rem; overflow-wrap: anywhere; color: var(--args-names); }
.approval-args__list dd { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--font-mono, ui-monospace, monospace); font-variant-ligatures: none; }
.approval-args__none { margin: 0; color: var(--args-names); }
.approval-args__end { height: 1px; }
/* Over the lowest line, not below it: coming and going it must not move the buttons under somebody's hand. */
.approval-args__more { position: absolute; inset: auto 0 0; margin: 0; padding: 1.1rem 0.75rem 0.3rem; background: linear-gradient(transparent, var(--args-ground) 55%); color: var(--args-more); font-size: 0.78rem; font-weight: 600; text-align: center; pointer-events: none; }
</style>
