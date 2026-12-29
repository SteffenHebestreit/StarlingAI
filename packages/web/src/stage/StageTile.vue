<template>
  <span class="st-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path :d="SHAPES[name]" /></svg></span>
</template>

<script setup lang="ts">
/** What kind of card this is, as a small picture. The card says it in words as well. */
import type { StageSurface } from "./stageModel";

defineProps<{ name: StageSurface["kind"] | "work" | "screen" | "approval" | "question" }>();

const SHAPES = {
  statement: "M5 5h14v11h-7l-4 3.5V16H5zM9 9h6M9 12h4",
  answer: "M5 6h14M5 10h14M5 14h14M5 18h8",
  table: "M4 5h16v14H4zM4 10h16M4 14.5h16M10 10v9",
  output: "M4 5h16v14H4zM7.5 9.5l2.5 2.5-2.5 2.5M12.5 15h4",
  draft: "M4 6h16v12H4zM4.5 7l7.5 6 7.5-6",
  work: "M10 6.5h10M10 12h10M10 17.5h10M4 6.5l1.3 1.3L7.5 5.5M4 12l1.3 1.3L7.5 11M4 17.5l1.3 1.3 2.2-2.3",
  screen: "M4 5h16v11H4zM12 16v3.5M8.5 19.5h7",
  approval: "M12 3l7.5 2.8v5.4c0 4.6-3.1 8-7.5 9.8-4.4-1.8-7.5-5.2-7.5-9.8V5.8zM8.8 12l2.3 2.3 4.2-4.4",
  question: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17M9.5 9.5a2.5 2.5 0 1 1 3.6 2.2c-.8.4-1.1.9-1.1 1.8M12 16.5v.1",
} as const;
</script>
