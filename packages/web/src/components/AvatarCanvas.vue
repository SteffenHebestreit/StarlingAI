<template>
  <div ref="host" class="avatar-canvas">
    <slot v-if="absent" />
  </div>
</template>

<script setup lang="ts">
/**
 * An avatar in place of the orb, for an interface of one's own (docs/avatar.md): it takes the same
 * `ai-state` as OrbCanvas.vue and fills its parent the same way. What stands in the slot is shown
 * where there is no avatar, where it is long in coming, or where this browser cannot draw it.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { AvatarVoice } from "@/avatar/avatarActor";
import { AvatarStage } from "@/avatar/avatarStage";
import { heardNow } from "@/speech/audioOutput";
import { browserVoiceSounds } from "@/speech/browserVoice";
import { gatewayRestBaseUrl, useGatewayStore } from "@/stores/gateway";

const props = defineProps<{
  /** What goes on, in the orb's words: listening, waiting, activity, output. At any other the avatar rests. Its mouth follows the voice and not this. */
  aiState?: string;
  /** What stands at its foot, in the interface's words: that this is an AI. Empty where the interface says so itself, before the avatar speaks. */
  label: string;
  /** The address of the folder with the avatar's files. Without it, the avatar of this installation. */
  src?: string;
  /** What is heard right now, from an interface with a voice of its own. Without it the avatar follows the page's voice (speech/). */
  voice?: () => AvatarVoice;
}>();
const emit = defineEmits<{ shown: [shown: boolean] }>();

const gateway = useGatewayStore();
/** The gateway's address may be corrected while signing in. */
const folder = computed(() => props.src ?? `${gatewayRestBaseUrl(gateway.wsUrl)}/api/avatar/`);
const host = ref<HTMLElement | null>(null);
/** Without an avatar, as far as is known. */
const absent = ref(false);
let stage: AvatarStage | null = null;

const pageVoice = (): AvatarVoice => heardNow() ?? (browserVoiceSounds() ? "unknown" : null);

function begin(): void {
  stage?.dispose();
  stage = new AvatarStage({
    host: host.value!,
    folder: folder.value,
    voice: () => (props.voice ?? pageVoice)(),
    onShown: (shown) => {
      absent.value = !shown;
      emit("shown", shown);
    },
  });
  stage.state = props.aiState;
  stage.label = props.label;
}

onMounted(begin);
watch(folder, begin);
watch(() => props.aiState, (state) => { if (stage) stage.state = state; });
watch(() => props.label, (words) => { if (stage) stage.label = words; });
onBeforeUnmount(() => stage?.dispose());
</script>

<style>
/* Whoever puts it into a page may give it a size and a place of its own. */
:where(.avatar-canvas) { position: relative; width: 100%; height: 100%; }
</style>
