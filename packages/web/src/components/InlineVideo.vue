<template>
  <!-- A clip in the chat: its first frame with a play button until it is played. The MP4 is fetched only
       then — a turn may make several, each several megabytes, and most are watched once if at all. The
       workspace file route needs the Authorization header, so the bytes come as a blob, not a <video src> URL. -->
  <figure class="inline-video">
    <video
      v-if="src"
      :src="src"
      :poster="attachment.posterDataUrl"
      class="inline-video__player"
      controls
      autoplay
      playsinline
    />
    <button
      v-else
      type="button"
      class="inline-video__poster"
      :disabled="loading"
      :aria-label="chatText.playVideo(language, attachment.filename)"
      :title="chatText.playVideo(language, attachment.filename)"
      @click="play"
    >
      <img v-if="attachment.posterDataUrl" :src="attachment.posterDataUrl" alt="" class="inline-video__poster-img" />
      <span v-else class="inline-video__poster-blank" />
      <span class="inline-video__play" aria-hidden="true">{{ loading ? "…" : "▶" }}</span>
    </button>
    <figcaption class="inline-video__caption">
      <span class="inline-video__name">{{ attachment.filename }}<template v-if="attachment.size"> · {{ sizeLabel }}</template></span>
      <span v-if="error" class="inline-video__error">{{ error }}</span>
      <button type="button" class="inline-video__download" @click="emit('download')">{{ chatText.download(language) }}</button>
    </figcaption>
  </figure>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { chatText } from "@/composables/chatText";
import type { TurnLanguage } from "@/composables/turnText";
import { useGatewayStore, type ChatAttachment } from "@/stores/gateway";

const props = defineProps<{ attachment: ChatAttachment; language: TurnLanguage }>();
const emit = defineEmits<{ download: [] }>();

const gateway = useGatewayStore();
const src = ref<string | null>(null);
const loading = ref(false);
const error = ref("");

const sizeLabel = computed(() => {
  const bytes = props.attachment.size ?? 0;
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
});

async function play(): Promise<void> {
  if (!props.attachment.relativePath || loading.value) return;
  loading.value = true;
  error.value = "";
  try {
    const { blob } = await gateway.fetchWorkspaceArtifactBlob(props.attachment.relativePath, { disposition: "inline" });
    // The type the <video> element plays by: the route names it, a blob without one would not play everywhere.
    const typed = blob.type.startsWith("video/") ? blob : new Blob([blob], { type: "video/mp4" });
    src.value = URL.createObjectURL(typed);
  } catch (caught) {
    error.value = chatText.videoLoadFailed(props.language, caught instanceof Error ? caught.message : String(caught));
  } finally {
    loading.value = false;
  }
}

onBeforeUnmount(() => {
  if (src.value) URL.revokeObjectURL(src.value);
});
</script>

<style scoped>
.inline-video {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin: 0;
  max-width: min(100%, 520px);
}
.inline-video__player {
  width: 100%;
  max-height: 420px;
  border-radius: 0.5rem;
  border: 1px solid rgba(139, 92, 246, 0.25);
  background: #000;
}
.inline-video__poster {
  position: relative;
  display: block;
  width: 100%;
  padding: 0;
  border: 1px solid rgba(139, 92, 246, 0.25);
  border-radius: 0.5rem;
  background: #0b0b12;
  cursor: pointer;
  overflow: hidden;
}
.inline-video__poster:disabled { cursor: progress; }
.inline-video__poster:focus-visible {
  outline: 2px solid rgba(var(--logo-cyan), 0.8);
  outline-offset: 2px;
}
.inline-video__poster-img {
  display: block;
  width: 100%;
  max-height: 420px;
  object-fit: contain;
}
.inline-video__poster-blank {
  display: block;
  width: 100%;
  aspect-ratio: 16 / 9;
}
.inline-video__play {
  position: absolute;
  inset: 50% auto auto 50%;
  transform: translate(-50%, -50%);
  width: 3.2rem;
  height: 3.2rem;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 1.3rem;
  color: #fff;
  background: rgba(15, 10, 30, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.35);
  padding-left: 0.2rem;
}
.inline-video__poster:hover .inline-video__play { background: rgba(139, 92, 246, 0.85); }
.inline-video__caption {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}
.inline-video__name {
  color: #cdbce6;
  font-size: 0.72rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* MessageBubble's .artifact-action, which is scoped to that component. */
.inline-video__download {
  border: 1px solid rgba(125, 211, 252, 0.24);
  background: rgba(125, 211, 252, 0.08);
  color: #dff7ff;
  border-radius: 999px;
  padding: 0.28rem 0.7rem;
  font-size: 0.72rem;
  flex-shrink: 0;
  transition: background 0.15s, border-color 0.15s;
}
.inline-video__download:hover {
  background: rgba(125, 211, 252, 0.16);
  border-color: rgba(125, 211, 252, 0.4);
}
.inline-video__error {
  color: #f87171;
  font-size: 0.72rem;
}
</style>
