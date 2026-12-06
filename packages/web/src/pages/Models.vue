<template>
  <div class="page-shell models-page">
    <header class="page-header">
      <div class="page-header__text">
        <h1 class="page-title">Models</h1>
        <p class="page-subtitle">
          How the swarm talks to each model: the profile in force and where each setting comes from, what the
          model's server says about it, and a probe that measures it. See <code>docs/model-profiles.md</code>.
        </p>
      </div>
      <div class="page-actions">
        <button v-if="catalog?.canChange" type="button" class="btn-ghost px-4 py-2 rounded-xl text-sm" @click="openNewProfile()">New profile</button>
        <button type="button" class="btn-ghost px-4 py-2 rounded-xl text-sm" :disabled="loading" @click="refresh">
          {{ loading ? "Refreshing…" : "Refresh" }}
        </button>
      </div>
    </header>

    <div v-if="errorMessage" class="notice notice--error models-page__notice" role="alert">{{ errorMessage }}</div>
    <p v-if="catalog && !catalog.canChange" class="notice models-page__notice">
      You can look, not change: saving a profile and running a probe take the admin role, because the model setup is shared by every user.
    </p>
    <p v-if="catalog && !catalog.separateRuntimeLayer" class="notice models-page__notice">
      The config is one file here, with no runtime overlay beside it: a save on this page writes that file.
    </p>

    <!-- A different model behind an id: the profile may no longer fit. -->
    <section v-if="catalog && catalog.fingerprintChanges.length > 0" class="models-section models-section--alert" aria-labelledby="models-changes-title">
      <h2 id="models-changes-title" class="models-section__title">A different model behind an id</h2>
      <p class="models-section__hint">
        These ids now serve another model file or chat template than when their profile was last seen to fit. Probe the
        new model; take the notice off once the profile fits.
      </p>
      <ul class="models-changes">
        <li v-for="change in catalog.fingerprintChanges" :key="change.key" class="models-change">
          <div class="models-change__text">
            <strong>{{ change.models.join(", ") }}</strong>
            <span class="models-change__what">{{ fingerprintSummary(change) }}</span>
            <span class="models-change__meta">
              instance <code>{{ change.instance }}</code>
              <template v-if="change.changed"> · seen <time :datetime="change.changed.at">{{ formatDateTime(change.changed.at) }}</time></template>
            </span>
          </div>
          <div v-if="catalog.canChange" class="models-change__actions">
            <button
              v-for="id in configuredIdsForChange(change, catalog.models)"
              :key="id"
              type="button"
              class="btn-ghost px-3 py-1.5 rounded-lg text-xs"
              @click="openProbeFromChange(id)"
            >Probe {{ id }}</button>
            <button type="button" class="btn-ghost px-3 py-1.5 rounded-lg text-xs" :disabled="busyKey === change.key" @click="acknowledge(change.key)">
              {{ busyKey === change.key ? "Taking off…" : "Take the notice off" }}
            </button>
          </div>
        </li>
      </ul>
    </section>

    <section class="models-section" aria-labelledby="models-inuse-title">
      <h2 id="models-inuse-title" class="models-section__title">Models in use</h2>
      <p class="models-legend" aria-label="What the source colours mean">
        Each setting names the profile it comes from:
        <span class="models-badge models-badge--builtin">built-in</span>
        <span class="models-badge models-badge--files">config files</span>
        <span class="models-badge models-badge--runtime">saved here</span>
        <span class="models-badge models-badge--files+runtime">config files, edited here</span>
        <span class="models-badge models-badge--default">default</span>
      </p>

      <div v-if="loading && !catalog" class="empty-state">Loading…</div>
      <div v-else-if="catalog && catalog.models.length === 0" class="empty-state">The config names no models.</div>

      <ul v-if="catalog" class="models-list">
        <li v-for="model in catalog.models" :key="model.id" class="model-card" :class="{ 'model-card--open': openModels.has(model.id) }">
          <button
            type="button"
            class="model-card__head"
            :aria-expanded="openModels.has(model.id)"
            :aria-controls="`model-body-${slug(model.id)}`"
            @click="toggleModel(model.id)"
          >
            <span class="model-card__id">{{ model.id }}</span>
            <span class="model-card__chips">
              <span v-for="use in model.uses" :key="use" class="models-chip">{{ use }}</span>
              <span class="models-chip models-chip--mechanism" :title="`Thinking control: ${model.mechanism}`">thinking: {{ model.mechanism }}</span>
            </span>
            <span class="model-card__applied">
              <template v-if="model.applied.length > 0">
                <span
                  v-for="source in model.applied"
                  :key="source"
                  class="models-badge"
                  :class="`models-badge--${badge(source).kind}`"
                  :title="badge(source).title"
                >{{ badge(source).label }}</span>
              </template>
              <span v-else class="models-badge models-badge--default" title="No profile fits this id: no thinking control is sent, default sampling">no profile</span>
            </span>
            <span class="model-card__chevron" aria-hidden="true">{{ openModels.has(model.id) ? "▾" : "▸" }}</span>
          </button>

          <div v-if="openModels.has(model.id)" :id="`model-body-${slug(model.id)}`" class="model-card__body">
            <p class="model-card__usedby">Used by: {{ model.usedBy.join(", ") }}</p>

            <div class="field-table__wrap">
              <table class="field-table">
                <thead>
                  <tr><th scope="col">Setting</th><th scope="col">Value</th><th scope="col">From</th></tr>
                </thead>
                <tbody v-for="group in groupFieldRows(model.fields)" :key="group.key">
                  <tr class="field-table__group"><th colspan="3" scope="colgroup">{{ group.label }}</th></tr>
                  <tr v-for="row in group.rows" :key="row.path">
                    <td class="field-table__path"><code>{{ row.label }}</code></td>
                    <td class="field-table__value"><code>{{ formatFieldValue(row.value) }}</code></td>
                    <td>
                      <span class="models-badge" :class="`models-badge--${badge(row.source).kind}`" :title="badge(row.source).title">{{ badge(row.source).label }}</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div class="model-card__actions">
              <button
                type="button"
                class="btn-ghost px-3 py-1.5 rounded-lg text-sm"
                :disabled="model.provider === 'anthropic' || serverLoading.has(model.id)"
                :title="model.provider === 'anthropic' ? 'The Anthropic provider has no model server to read' : 'Reads the model list and, on llama.cpp, the props of loaded instances. Never loads a model.'"
                @click="readServer(model.id)"
              >{{ serverLoading.has(model.id) ? "Reading…" : serverInfo[model.id] ? "Read the server again" : "Read the server" }}</button>
              <template v-if="catalog.canChange">
                <button
                  v-if="probeable(model)"
                  type="button"
                  class="btn-ghost px-3 py-1.5 rounded-lg text-sm"
                  :aria-expanded="probeFor === model.id"
                  @click="toggleProbe(model.id)"
                >{{ probeFor === model.id ? "Hide the probe" : "Probe…" }}</button>
                <button type="button" class="btn-ghost px-3 py-1.5 rounded-lg text-sm" @click="openNewProfile(model.id)">New profile for this model</button>
              </template>
            </div>

            <p v-if="serverErrors[model.id]" class="notice notice--error models-inline" role="alert">{{ serverErrors[model.id] }}</p>
            <div v-if="serverInfo[model.id]" class="server-info" aria-label="What the model's server says">
              <h3 class="server-info__title">The server</h3>
              <p class="server-info__line">
                {{ serverKindLabel(serverInfo[model.id]!.kind) }}
                <template v-if="!serverInfo[model.id]!.listed && serverWasRead(serverInfo[model.id]!)"> · <strong class="server-info__warn">its model list does not name this id</strong></template>
                <template v-if="serverInfo[model.id]!.status"> · {{ serverInfo[model.id]!.status }}</template>
                <template v-if="serverInfo[model.id]!.listedContextLength"> · listed context {{ serverInfo[model.id]!.listedContextLength }}</template>
              </p>
              <p v-if="serverInfo[model.id]!.targets?.length" class="server-info__line">Routes to {{ serverInfo[model.id]!.targets!.join(", ") }}</p>
              <ul v-if="serverInfo[model.id]!.instances.length > 0" class="server-info__instances">
                <li v-for="instance in serverInfo[model.id]!.instances" :key="instance.id">
                  <strong>{{ instance.id }}</strong>:
                  {{ instance.nCtx ?? "?" }} context per slot × {{ instance.totalSlots ?? "?" }} slots,
                  <code>{{ instance.modelFile ?? "file unknown" }}</code>,
                  vision {{ instance.vision === undefined ? "unknown" : instance.vision ? "yes" : "no" }}
                  <span v-if="instance.error" class="server-info__warn"> — {{ instance.error }}</span>
                  <div v-if="instance.template" class="server-info__template">
                    Chat template <code>{{ instance.template.hash }}</code>:
                    tool calls {{ instance.template.toolCallSyntax ?? "unknown" }},
                    thinking toggle {{ instance.template.thinkingToggle ?? "none" }},
                    reasoning_effort {{ effortLabel(instance.template) }},
                    system role {{ instance.template.systemRole ?? "unknown" }}
                  </div>
                </li>
              </ul>
              <p v-if="serverInfo[model.id]!.notLoaded.length > 0" class="server-info__line server-info__muted">
                Not loaded, so not read (reading would start them): {{ serverInfo[model.id]!.notLoaded.join(", ") }}
              </p>
              <ul v-if="serverInfo[model.id]!.errors.length > 0" class="server-info__errors">
                <li v-for="error in serverInfo[model.id]!.errors" :key="error">{{ error }}</li>
              </ul>
            </div>

            <!-- The probe: form, progress, result. -->
            <div v-if="probeFor === model.id && catalog.canChange" class="probe-panel" aria-label="Probe">
              <template v-if="!activeJob || activeJob.modelId !== model.id || (activeJob.state !== 'running' && probeFormOpen)">
                <fieldset class="probe-panel__parts">
                  <legend>Measure</legend>
                  <label v-for="part in PROBE_PARTS" :key="part" class="probe-panel__part">
                    <input v-model="probeForm.parts" type="checkbox" :value="part" />
                    {{ PART_LABELS[part] }}
                  </label>
                </fieldset>
                <label class="probe-panel__repeats">
                  Runs per thinking condition
                  <select v-model.number="probeForm.repeats" class="models-select">
                    <option :value="1">1 (does it accept each level)</option>
                    <option :value="3">3 (do the levels differ)</option>
                    <option :value="5">5</option>
                  </select>
                </label>
                <p class="probe-panel__warning">
                  Sends up to {{ probeRequestCount(probeForm.parts, probeForm.repeats) }} real requests to the model and takes minutes.
                  On llama-swap it loads the model, which can unload another one the swarm is using. One probe runs at a time.
                </p>
                <div class="probe-panel__actions">
                  <button
                    type="button"
                    class="btn-grad px-4 py-2 rounded-xl text-sm"
                    :disabled="probeForm.parts.length === 0 || starting || probeBusyElsewhere(model.id)"
                    :title="probeBusyElsewhere(model.id) ? `A probe of ${catalog.runningProbe?.modelId} is running` : ''"
                    @click="startProbe(model.id)"
                  >{{ starting ? "Starting…" : "Start the probe" }}</button>
                  <span v-if="probeBusyElsewhere(model.id)" class="probe-panel__muted">A probe of {{ catalog.runningProbe?.modelId }} is running.</span>
                </div>
              </template>

              <div v-if="activeJob && activeJob.modelId === model.id" class="probe-job" aria-live="polite">
                <p class="probe-job__state">
                  <template v-if="activeJob.state === 'running'">
                    <span class="probe-job__dot dot-pulse" aria-hidden="true"></span>
                    Probing {{ activeJob.parts.join(", ") }} · {{ activeJob.progress.length }} request{{ activeJob.progress.length === 1 ? "" : "s" }} so far
                  </template>
                  <template v-else-if="activeJob.state === 'done'">Probe finished.</template>
                  <template v-else-if="activeJob.state === 'cancelled'">Probe cancelled.</template>
                  <template v-else>Probe failed.</template>
                  <button
                    v-if="activeJob.state === 'running'"
                    type="button"
                    class="btn-ghost px-3 py-1 rounded-lg text-xs"
                    :disabled="cancelling"
                    @click="cancelProbe(activeJob.id)"
                  >{{ cancelling ? "Cancelling…" : "Cancel" }}</button>
                  <button
                    v-else-if="!probeFormOpen"
                    type="button"
                    class="btn-ghost px-3 py-1 rounded-lg text-xs"
                    @click="probeFormOpen = true"
                  >Probe again</button>
                </p>
                <p v-if="activeJob.error" class="notice notice--error models-inline" role="alert">{{ activeJob.error }}</p>
                <details v-if="activeJob.progress.length > 0" class="probe-job__progress" :open="activeJob.state === 'running'">
                  <summary>Requests ({{ activeJob.progress.length }})</summary>
                  <pre>{{ activeJob.progress.join("\n") }}</pre>
                </details>

                <div v-if="activeJob.result" class="probe-result">
                  <h3 class="probe-result__title">Findings</h3>
                  <ul class="probe-result__notes">
                    <li v-for="note in activeJob.result.suggestion.notes" :key="note">{{ note }}</li>
                  </ul>
                  <h3 class="probe-result__title">Suggested profile <code>{{ activeJob.result.suggestion.name }}</code></h3>
                  <pre class="probe-result__json">{{ JSON.stringify(activeJob.result.suggestion.profile, null, 2) }}</pre>
                  <template v-if="activeJob.result.changes.length > 0">
                    <h3 class="probe-result__title">Adopting it would change</h3>
                    <div class="field-table__wrap">
                      <table class="field-table">
                        <thead><tr><th scope="col">Setting</th><th scope="col">In force</th><th scope="col">Suggested</th></tr></thead>
                        <tbody>
                          <tr v-for="change in activeJob.result.changes" :key="change.path">
                            <td class="field-table__path"><code>{{ change.path }}</code></td>
                            <td class="field-table__value"><code>{{ formatFieldValue(change.current) }}</code></td>
                            <td class="field-table__value"><code>{{ formatFieldValue(change.suggested) }}</code></td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </template>
                  <p v-else class="probe-panel__muted">Adopting it changes nothing in the profile in force.</p>
                  <p class="probe-panel__muted">Sampling is never measured: take it from the model card. A change to how the swarm thinks is worth an eval before it stays.</p>
                  <div class="probe-panel__actions">
                    <button type="button" class="btn-grad px-4 py-2 rounded-xl text-sm" @click="adoptSuggestion()">Edit as a new profile…</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </li>
      </ul>
    </section>

    <section v-if="catalog" class="models-section" aria-labelledby="models-profiles-title">
      <header class="models-section__header">
        <h2 id="models-profiles-title" class="models-section__title">Profiles</h2>
        <button
          v-if="runtimeProfileCount > 0"
          type="button"
          class="btn-ghost px-3 py-1.5 rounded-lg text-sm"
          :disabled="exporting"
          @click="openExport"
        >{{ exporting ? "Exporting…" : `Export ${runtimeProfileCount} saved here as config` }}</button>
      </header>
      <p class="models-section__hint">
        Every profile whose match fits a model applies: the built-ins first, then the configured ones in the order they are
        written. A later one wins field by field, and <code>null</code> removes what an earlier one set. A configured profile
        named like a built-in edits that built-in.
      </p>

      <h3 class="models-subtitle">Configured</h3>
      <p v-if="catalog.configured.length === 0" class="empty-state models-empty">
        None yet. {{ catalog.canChange ? "A profile you add here is saved to the runtime overlay." : "" }}
      </p>
      <ul v-else class="profile-list">
        <li v-for="profile in catalog.configured" :key="profile.name" class="profile-row">
          <div class="profile-row__head">
            <code class="profile-row__name">{{ profile.name }}</code>
            <span class="models-badge" :class="`models-badge--${profile.origin}`" :title="ORIGIN_TITLES[profile.origin]">{{ ORIGIN_LABELS[profile.origin] }}</span>
            <span v-if="profile.editsBuiltin" class="models-badge models-badge--builtin" title="Named like a built-in, so it edits that built-in field by field">edits the built-in</span>
            <span class="profile-row__match">{{ matchLabel(profile) }}</span>
          </div>
          <p v-if="typeof profile.profile.description === 'string'" class="profile-row__desc">{{ profile.profile.description }}</p>
          <details class="profile-row__json">
            <summary>Fields</summary>
            <pre>{{ JSON.stringify(profile.profile, null, 2) }}</pre>
          </details>
          <div v-if="catalog.canChange" class="profile-row__actions">
            <button type="button" class="btn-ghost px-3 py-1.5 rounded-lg text-xs" @click="openEditProfile(profile)">Edit</button>
            <button
              v-if="profile.origin !== 'files' || !catalog.separateRuntimeLayer"
              type="button"
              class="btn-ghost px-3 py-1.5 rounded-lg text-xs"
              :disabled="busyName === profile.name"
              @click="revert(profile)"
            >{{ busyName === profile.name ? "Working…" : revertLabel(profile) }}</button>
          </div>
        </li>
      </ul>

      <h3 class="models-subtitle">Built-in</h3>
      <ul class="profile-list">
        <li v-for="builtin in catalog.builtins" :key="builtin.name" class="profile-row profile-row--builtin">
          <div class="profile-row__head">
            <code class="profile-row__name">{{ builtin.name }}</code>
            <span class="profile-row__match">{{ builtin.match.join(", ") }}</span>
          </div>
          <p v-if="builtin.description" class="profile-row__desc">{{ builtin.description }}</p>
          <details class="profile-row__json">
            <summary>Fields</summary>
            <pre>{{ JSON.stringify(builtin.profile, null, 2) }}</pre>
          </details>
          <div v-if="catalog.canChange && !configuredNames.has(builtin.name)" class="profile-row__actions">
            <button type="button" class="btn-ghost px-3 py-1.5 rounded-lg text-xs" @click="openBuiltinEdit(builtin)">Edit the built-in…</button>
          </div>
        </li>
      </ul>
    </section>

    <!-- The profile editor. -->
    <div
      v-if="editor"
      ref="editorEl"
      class="models-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="models-editor-title"
      @click.self="dismissEditor"
    >
      <form class="models-modal__card" @submit.prevent="saveEditor">
        <h2 id="models-editor-title" class="models-modal__title">{{ editor.isNew ? "New profile" : `Edit ${editor.name}` }}</h2>
        <label class="models-field">
          Name
          <input
            ref="editorNameEl"
            v-model="editor.name"
            type="text"
            class="input-box"
            :readonly="!editor.isNew"
            autocapitalize="off"
            spellcheck="false"
            maxlength="64"
          />
        </label>
        <p v-if="editorBuiltin" class="models-field__hint">
          Named like the built-in <code>{{ editorBuiltin.name }}</code>: it edits that built-in field by field and keeps its match
          (<code>{{ editorBuiltin.match.join(", ") }}</code>) unless you give one.
        </p>
        <label class="models-field">
          Profile (JSON)
          <textarea
            ref="editorTextEl"
            v-model="editor.text"
            class="input-box models-editor__text"
            rows="14"
            spellcheck="false"
            autocapitalize="off"
            @input="editor.preview = null"
          ></textarea>
        </label>
        <details v-if="editorBuiltin" class="profile-row__json">
          <summary>The built-in's fields</summary>
          <pre>{{ JSON.stringify(editorBuiltin.profile, null, 2) }}</pre>
        </details>
        <p class="models-field__hint">
          Fields: <code>match</code>, <code>extends</code>, <code>thinking</code>, <code>sampling</code>, <code>messages</code>,
          <code>chatTemplateKwargs</code>, <code>toolCalls</code>, <code>promptGuidance</code>, <code>vision</code>,
          <code>embedding</code>, <code>description</code>. Saved to the runtime overlay, it applies on the next model call.
        </p>

        <div v-if="editor.errors.length > 0" class="notice notice--error" role="alert">
          <ul class="models-errors"><li v-for="error in editor.errors" :key="error">{{ error }}</li></ul>
        </div>
        <div v-if="editor.preview" class="models-preview" aria-live="polite">
          <p v-if="editor.preview.length === 0" class="models-field__hint">Saving it changes nothing for the models in use.</p>
          <div v-for="entry in editor.preview" :key="entry.id" class="models-preview__model">
            <p class="models-preview__id">
              <code>{{ entry.id }}</code>
              <span class="models-preview__applied">{{ entry.appliedBefore.join(" + ") || "no profile" }} → {{ entry.appliedAfter.join(" + ") || "no profile" }}</span>
            </p>
            <div v-if="entry.changes.length > 0" class="field-table__wrap">
              <table class="field-table">
                <thead><tr><th scope="col">Setting</th><th scope="col">Now</th><th scope="col">After</th></tr></thead>
                <tbody>
                  <tr v-for="change in entry.changes" :key="change.path">
                    <td class="field-table__path"><code>{{ change.path }}</code></td>
                    <td class="field-table__value"><code>{{ formatFieldValue(change.before) }}</code></td>
                    <td class="field-table__value"><code>{{ formatFieldValue(change.after) }}</code></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <div class="models-modal__actions">
          <button type="button" class="btn-ghost px-4 py-2 rounded-xl text-sm" @click="closeEditor">Cancel</button>
          <button type="button" class="btn-ghost px-4 py-2 rounded-xl text-sm" :disabled="editor.busy" @click="previewEditor">Show what changes</button>
          <button type="submit" class="btn-grad px-4 py-2 rounded-xl text-sm" :disabled="editor.busy">{{ editor.busy ? "Working…" : "Save" }}</button>
        </div>
      </form>
    </div>

    <!-- The export. -->
    <div
      v-if="exportText !== null"
      ref="exportEl"
      class="models-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="models-export-title"
      @click.self="closeExport"
    >
      <div class="models-modal__card">
        <h2 id="models-export-title" class="models-modal__title">Profiles saved here, as config</h2>
        <p class="models-field__hint">
          Put them under <code>models.profiles</code> in a config file, run <code>sai config build</code>, then take each runtime copy
          off on this page so the file's version is the one in force.
        </p>
        <pre class="models-export">{{ exportText }}</pre>
        <div class="models-modal__actions">
          <button type="button" class="btn-ghost px-4 py-2 rounded-xl text-sm" @click="downloadExport">Download {{ EXPORT_FILE_NAME }}</button>
          <button type="button" class="btn-ghost px-4 py-2 rounded-xl text-sm" @click="copyExport">Copy</button>
          <button ref="exportCloseEl" type="button" class="btn-grad px-4 py-2 rounded-xl text-sm" @click="closeExport">Close</button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref } from "vue";
import { gatewayRestBaseUrl, useGatewayStore } from "@/stores/gateway";
import { formatDateTime } from "@/composables/formatDate";
import { confirmAction } from "@/composables/useConfirm";
import { useEscapeToClose } from "@/composables/useEscapeToClose";
import { useFocusTrap } from "@/composables/useFocusTrap";
import { useLoadWhenConnected } from "@/composables/useLoadWhenConnected";
import { useToast, errorText } from "@/composables/useToast";
import { writeClipboard } from "@/composables/clipboard";
import {
  EXPORT_FILE_NAME,
  PROBE_PARTS,
  configuredIdsForChange,
  fingerprintSummary,
  formatFieldValue,
  groupFieldRows,
  originsByName,
  parseProfileText,
  probeRequestCount,
  probeable,
  serverWasRead,
  sourceBadge,
  suggestedProfileName,
  type BuiltinProfile,
  type ChatTemplateFacts,
  type ConfiguredProfile,
  type ModelCatalog,
  type PreviewModel,
  type ProbeJob,
  type ProbePart,
  type ProfileOrigin,
  type ServerInfo,
  type SourceBadge,
} from "@/composables/modelProfiles";

const PART_LABELS: Record<ProbePart, string> = {
  thinking: "Thinking controls and levels",
  tools: "Tool calls",
  json: "JSON schema output",
  vision: "Vision",
};
const ORIGIN_LABELS: Record<ProfileOrigin, string> = { files: "config files", runtime: "saved here", "files+runtime": "config files, edited here" };
const ORIGIN_TITLES: Record<ProfileOrigin, string> = {
  files: "Written in the config files",
  runtime: "Saved on this page, in the runtime overlay",
  "files+runtime": "Written in the config files and edited on this page: the runtime overlay holds the edit",
};
const POLL_MS = 1500;

interface EditorState {
  isNew: boolean;
  name: string;
  text: string;
  /** The text it opened with: a click beside the dialog closes it only while unchanged. */
  initialText: string;
  errors: string[];
  preview: PreviewModel[] | null;
  busy: boolean;
}

const gateway = useGatewayStore();
const toast = useToast();

const catalog = ref<ModelCatalog | null>(null);
const loading = ref(false);
const errorMessage = ref<string | null>(null);
const openModels = ref(new Set<string>());
const serverInfo = reactive<Record<string, ServerInfo>>({});
const serverErrors = reactive<Record<string, string>>({});
const serverLoading = ref(new Set<string>());
const busyKey = ref<string | null>(null);
const busyName = ref<string | null>(null);

const probeFor = ref<string | null>(null);
const probeForm = reactive<{ parts: ProbePart[]; repeats: number }>({ parts: [...PROBE_PARTS], repeats: 1 });
const probeFormOpen = ref(true);
const activeJob = ref<ProbeJob | null>(null);
const starting = ref(false);
const cancelling = ref(false);
let pollTimer: ReturnType<typeof setTimeout> | undefined;

const editor = ref<EditorState | null>(null);
const editorEl = ref<HTMLElement | null>(null);
const editorNameEl = ref<HTMLInputElement | null>(null);
const editorTextEl = ref<HTMLTextAreaElement | null>(null);
const exportText = ref<string | null>(null);
const exporting = ref(false);
const exportEl = ref<HTMLElement | null>(null);
const exportCloseEl = ref<HTMLButtonElement | null>(null);

const origins = computed(() => originsByName(catalog.value?.configured ?? []));
const configuredNames = computed(() => new Set((catalog.value?.configured ?? []).map((profile) => profile.name)));
const runtimeProfileCount = computed(() => (catalog.value?.configured ?? []).filter((profile) => profile.origin !== "files").length);
const editorBuiltin = computed<BuiltinProfile | undefined>(() => {
  const name = editor.value?.name.trim();
  return name ? catalog.value?.builtins.find((builtin) => builtin.name === name) : undefined;
});

function badge(source: string): SourceBadge {
  return sourceBadge(source, origins.value);
}

function slug(id: string): string {
  return id.replace(/[^a-z0-9]+/gi, "-");
}

function serverKindLabel(kind: ServerInfo["kind"]): string {
  return { "llama-swap": "llama-swap", "llama-server": "llama.cpp server", "openai-compatible": "OpenAI-compatible server", unreachable: "Unreachable", refused: "Refused by a model-endpoint policy, not contacted" }[kind];
}

function effortLabel(template: ChatTemplateFacts): string {
  const effort = template.reasoningEffort;
  if (!effort) return "not read";
  const accepted = effort.accepted?.join(" | ") ?? "read";
  return `${accepted}${effort.default ? ` (default ${effort.default})` : ""}${effort.conflictsWithToggle ? ", refuses the toggle together with a level" : ""}`;
}

function matchLabel(profile: ConfiguredProfile): string {
  const match = profile.profile.match;
  if (Array.isArray(match) && match.length > 0) return match.join(", ");
  if (profile.editsBuiltin) return "the built-in's match";
  return typeof profile.profile.extends === "string" ? `only through extends` : "matches nothing";
}

function revertLabel(profile: ConfiguredProfile): string {
  if (!catalog.value?.separateRuntimeLayer) return "Delete";
  return profile.origin === "files+runtime" ? "Back to the config files' version" : "Take off";
}

// ── Requests ─────────────────────────────────────────────────────────────────

function apiBase(): string {
  return gatewayRestBaseUrl(gateway.wsUrl);
}

class RequestError extends Error {
  constructor(message: string, readonly status: number, readonly reasons: string[] = []) {
    super(message);
  }
}

async function request<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${apiBase()}${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(gateway.token ? { Authorization: `Bearer ${gateway.token}` } : {}),
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!res.ok) {
    const shaped = (body ?? {}) as { error?: string; errors?: string[] };
    const reasons = Array.isArray(shaped.errors) ? shaped.errors : [];
    throw new RequestError(shaped.error ?? reasons[0] ?? `The gateway answered ${res.status}`, res.status, reasons);
  }
  return body as T;
}

async function refresh(): Promise<void> {
  if (!gateway.token) {
    errorMessage.value = "Not signed in to the gateway — sign in, then refresh.";
    return;
  }
  loading.value = true;
  errorMessage.value = null;
  try {
    catalog.value = await request<ModelCatalog>("/api/models/profiles");
    // A probe started elsewhere (another tab, before a reload) is followed here too.
    const running = catalog.value.runningProbe;
    if (running && activeJob.value?.id !== running.id) {
      probeFor.value = running.modelId;
      openModels.value = new Set([...openModels.value, running.modelId]);
      probeFormOpen.value = false;
      void pollJob(running.id);
    }
  } catch (err) {
    errorMessage.value = `The models could not be loaded: ${errorText(err)}`;
  } finally {
    loading.value = false;
  }
}

function toggleModel(id: string): void {
  const next = new Set(openModels.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  openModels.value = next;
}

async function readServer(id: string): Promise<void> {
  serverLoading.value = new Set([...serverLoading.value, id]);
  delete serverErrors[id];
  try {
    const answer = await request<{ server: ServerInfo }>(`/api/models/server-info?id=${encodeURIComponent(id)}`);
    serverInfo[id] = answer.server;
  } catch (err) {
    serverErrors[id] = `The server could not be read: ${errorText(err)}`;
  } finally {
    const next = new Set(serverLoading.value);
    next.delete(id);
    serverLoading.value = next;
  }
}

async function acknowledge(key: string): Promise<void> {
  busyKey.value = key;
  try {
    catalog.value = await request<ModelCatalog>("/api/models/fingerprints/acknowledge", { method: "POST", body: { key } });
  } catch (err) {
    toast.error("Couldn't take the notice off", errorText(err));
  } finally {
    busyKey.value = null;
  }
}

// ── The probe ────────────────────────────────────────────────────────────────

function probeBusyElsewhere(id: string): boolean {
  const running = catalog.value?.runningProbe;
  return Boolean(running && running.state === "running" && running.modelId !== id);
}

function toggleProbe(id: string): void {
  if (probeFor.value === id) {
    probeFor.value = null;
    return;
  }
  probeFor.value = id;
  probeFormOpen.value = !(activeJob.value?.modelId === id);
}

function openProbeFromChange(id: string): void {
  openModels.value = new Set([...openModels.value, id]);
  probeFor.value = id;
  probeFormOpen.value = true;
  void nextTick(() => document.getElementById(`model-body-${slug(id)}`)?.scrollIntoView({ behavior: "smooth", block: "start" }));
}

async function startProbe(id: string): Promise<void> {
  starting.value = true;
  try {
    const answer = await request<{ job: ProbeJob }>("/api/models/probe", { method: "POST", body: { id, parts: probeForm.parts, repeats: probeForm.repeats } });
    activeJob.value = answer.job;
    probeFormOpen.value = false;
    if (catalog.value) catalog.value.runningProbe = answer.job;
    schedulePoll(answer.job.id);
  } catch (err) {
    toast.error("Couldn't start the probe", errorText(err));
  } finally {
    starting.value = false;
  }
}

function schedulePoll(id: string): void {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => { void pollJob(id); }, POLL_MS);
}

async function pollJob(id: string): Promise<void> {
  try {
    const answer = await request<{ job: ProbeJob }>(`/api/models/probe/${encodeURIComponent(id)}`);
    activeJob.value = answer.job;
    if (answer.job.state === "running") {
      schedulePoll(id);
      return;
    }
    if (catalog.value?.runningProbe?.id === id) catalog.value.runningProbe = null;
  } catch (err) {
    // A restarted gateway forgets its probes; anything else is worth another try.
    if (err instanceof RequestError && err.status === 404) {
      if (activeJob.value?.id === id) activeJob.value = { ...activeJob.value, state: "failed", error: "The gateway no longer knows this probe (it restarted)." };
      if (catalog.value?.runningProbe?.id === id) catalog.value.runningProbe = null;
      return;
    }
    schedulePoll(id);
  }
}

async function cancelProbe(id: string): Promise<void> {
  cancelling.value = true;
  try {
    const answer = await request<{ job: ProbeJob }>(`/api/models/probe/${encodeURIComponent(id)}/cancel`, { method: "POST" });
    activeJob.value = answer.job;
    clearTimeout(pollTimer);
    if (catalog.value?.runningProbe?.id === id) catalog.value.runningProbe = null;
  } catch (err) {
    toast.error("Couldn't cancel the probe", errorText(err));
  } finally {
    cancelling.value = false;
  }
}

function adoptSuggestion(): void {
  const result = activeJob.value?.result;
  if (!result) return;
  const name = configuredNames.value.has(result.suggestion.name)
    ? suggestedProfileName(result.suggestion.name, configuredNames.value)
    : result.suggestion.name;
  openEditor({ isNew: true, name, text: JSON.stringify(result.suggestion.profile, null, 2) });
}

onBeforeUnmount(() => clearTimeout(pollTimer));

// ── The editor ───────────────────────────────────────────────────────────────

function openEditor(start: { isNew: boolean; name: string; text: string }): void {
  editor.value = { ...start, initialText: start.text, errors: [], preview: null, busy: false };
  void nextTick(() => (start.isNew && !start.name ? editorNameEl.value : editorTextEl.value)?.focus());
}

function openNewProfile(modelId?: string): void {
  if (!modelId) {
    openEditor({ isNew: true, name: "", text: JSON.stringify({ match: [""] }, null, 2) });
    return;
  }
  const bare = modelId.includes("/") ? modelId.slice(modelId.indexOf("/") + 1) : modelId;
  openEditor({ isNew: true, name: suggestedProfileName(modelId, configuredNames.value), text: JSON.stringify({ match: [bare] }, null, 2) });
}

function openEditProfile(profile: ConfiguredProfile): void {
  openEditor({ isNew: false, name: profile.name, text: JSON.stringify(profile.profile, null, 2) });
}

function openBuiltinEdit(builtin: BuiltinProfile): void {
  // Starts empty: the edit lays only what it names over the built-in, so a later change to the
  // built-in in the code still reaches every field the edit leaves alone.
  openEditor({ isNew: true, name: builtin.name, text: "{\n  \n}" });
}

function closeEditor(): void {
  editor.value = null;
}

function dismissEditor(): void {
  if (editor.value && editor.value.text === editor.value.initialText && !editor.value.busy) closeEditor();
}

/** The editor's name and profile, or null with the reasons shown. */
function editorInput(): { name: string; profile: Record<string, unknown> } | null {
  const state = editor.value;
  if (!state) return null;
  const name = state.name.trim();
  const errors: string[] = [];
  if (!name) errors.push("Give the profile a name.");
  else if (state.isNew && configuredNames.value.has(name)) errors.push(`A configured profile named "${name}" exists: edit that one instead.`);
  const parsed = parseProfileText(state.text);
  if (!parsed.ok) errors.push(parsed.error);
  state.errors = errors;
  if (errors.length > 0 || !parsed.ok) return null;
  return { name, profile: parsed.value };
}

async function previewEditor(): Promise<void> {
  const state = editor.value;
  const input = editorInput();
  if (!state || !input) return;
  state.busy = true;
  try {
    const answer = await request<{ models: PreviewModel[] }>("/api/models/profiles/preview", { method: "POST", body: input });
    state.preview = answer.models;
    state.errors = [];
  } catch (err) {
    state.preview = null;
    state.errors = err instanceof RequestError && err.reasons.length > 0 ? err.reasons : [errorText(err)];
  } finally {
    state.busy = false;
  }
}

async function saveEditor(): Promise<void> {
  const state = editor.value;
  const input = editorInput();
  if (!state || !input) return;
  state.busy = true;
  try {
    catalog.value = await request<ModelCatalog>(`/api/models/profiles/${encodeURIComponent(input.name)}`, { method: "PUT", body: { profile: input.profile } });
    closeEditor();
    toast.success(`Saved "${input.name}"`, "It applies on the next model call.");
  } catch (err) {
    state.errors = err instanceof RequestError && err.reasons.length > 0 ? err.reasons : [errorText(err)];
    state.busy = false;
  }
}

async function revert(profile: ConfiguredProfile): Promise<void> {
  const separate = catalog.value?.separateRuntimeLayer ?? true;
  const confirmed = await confirmAction(
    !separate
      ? { title: `Delete the profile "${profile.name}"?`, message: "It is removed from the config file. The models it fits fall back to the profiles left.", confirmLabel: "Delete", danger: true }
      : profile.origin === "files+runtime"
        ? { title: `Go back to the config files' "${profile.name}"?`, message: "The edit saved on this page is dropped; the version in the config files is in force again.", confirmLabel: "Drop the edit", danger: true }
        : { title: `Take "${profile.name}" off?`, message: "It was saved on this page only, so it is gone afterwards. Export it first to keep a copy.", confirmLabel: "Take off", danger: true },
  );
  if (!confirmed) return;
  busyName.value = profile.name;
  try {
    catalog.value = await request<ModelCatalog>(`/api/models/profiles/${encodeURIComponent(profile.name)}`, { method: "DELETE" });
    if (!separate) toast.success(`Deleted "${profile.name}"`, "The models it fitted fall back to the profiles left.");
    else if (profile.origin === "files+runtime") toast.success(`"${profile.name}" is the config files' version again`, "The edit saved on this page is dropped.");
    else toast.success(`Took "${profile.name}" off`, "The models it fitted fall back to the profiles left.");
  } catch (err) {
    toast.error(`Couldn't change "${profile.name}"`, errorText(err));
  } finally {
    busyName.value = null;
  }
}

useEscapeToClose(() => editor.value !== null, closeEditor);
useFocusTrap(editorEl);

// ── The export ───────────────────────────────────────────────────────────────

async function openExport(): Promise<void> {
  exporting.value = true;
  try {
    const answer = await request<{ names: string[]; text: string }>("/api/models/profiles/export");
    exportText.value = answer.text;
    void nextTick(() => exportCloseEl.value?.focus());
  } catch (err) {
    toast.error("Couldn't export the profiles", errorText(err));
  } finally {
    exporting.value = false;
  }
}

function closeExport(): void {
  exportText.value = null;
}

async function copyExport(): Promise<void> {
  if (exportText.value === null) return;
  try {
    await writeClipboard(exportText.value);
    toast.success("Copied", "The profiles are on the clipboard.");
  } catch (err) {
    toast.error("Couldn't copy", errorText(err));
  }
}

function downloadExport(): void {
  if (exportText.value === null) return;
  const url = URL.createObjectURL(new Blob([exportText.value], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = EXPORT_FILE_NAME;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

useEscapeToClose(() => exportText.value !== null, closeExport);
useFocusTrap(exportEl);

useLoadWhenConnected(refresh);
</script>

<style scoped>
.models-page__notice { margin-bottom: 1rem; }
.models-inline { margin-top: 0.75rem; }

.models-section {
  border: 1px solid var(--hairline);
  border-radius: 0.75rem;
  padding: 1rem 1.25rem;
  background: var(--surface-1);
}
.models-section + .models-section { margin-top: 1.5rem; }
.models-section--alert { border-color: rgba(251, 191, 36, 0.45); }
.models-section__header { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; flex-wrap: wrap; }
.models-section__title { margin: 0 0 0.5rem; font-size: 1rem; font-weight: 600; }
.models-section__header .models-section__title { margin: 0; }
.models-section__hint { margin: 0.25rem 0 0.9rem; font-size: 0.85rem; color: rgb(156 163 175); line-height: 1.5; }
.models-subtitle { margin: 1rem 0 0.5rem; font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.06em; color: rgb(156 163 175); }
.models-empty { text-align: left; padding: 0.25rem 0; }

.models-legend { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem; margin: 0 0 0.9rem; font-size: 0.8rem; color: rgb(156 163 175); }

.models-badge {
  display: inline-block;
  font-size: 0.72rem;
  line-height: 1.3;
  padding: 0.1rem 0.5rem;
  border-radius: 999px;
  border: 1px solid transparent;
  white-space: nowrap;
}
.models-badge--builtin { background: rgba(71, 85, 105, 0.35); color: rgb(203 213 225); border-color: rgba(148, 163, 184, 0.3); }
.models-badge--files { background: rgba(30, 58, 138, 0.4); color: rgb(147 197 253); border-color: rgba(59, 130, 246, 0.3); }
.models-badge--runtime { background: rgba(120, 53, 15, 0.45); color: rgb(252 211 77); border-color: rgba(245, 158, 11, 0.35); }
.models-badge--files\+runtime { background: rgba(120, 53, 15, 0.45); color: rgb(252 211 77); border-color: rgba(59, 130, 246, 0.55); }
.models-badge--default { background: transparent; color: rgb(148 163 184); border-color: rgba(148, 163, 184, 0.25); border-style: dashed; }

.models-chip { font-size: 0.72rem; padding: 0.1rem 0.45rem; border-radius: 0.35rem; background: rgba(55, 65, 81, 0.55); color: rgb(209 213 219); }
.models-chip--mechanism { background: rgba(34, 211, 238, 0.12); color: rgb(165 243 252); }

.models-list, .profile-list, .models-changes { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.6rem; }

.model-card { border: 1px solid var(--hairline); border-radius: 0.6rem; background: var(--surface-2); }
.model-card--open { border-color: var(--hairline-strong); }
.model-card__head {
  width: 100%;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.5rem 0.75rem;
  padding: 0.7rem 0.9rem;
  text-align: left;
  background: transparent;
  border: 0;
  color: inherit;
  cursor: pointer;
  border-radius: 0.6rem;
}
.model-card__head:focus-visible { outline: 2px solid rgba(var(--accent-purple), 0.6); outline-offset: 2px; }
.model-card__id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9rem; font-weight: 600; word-break: break-all; }
.model-card__chips, .model-card__applied { display: flex; flex-wrap: wrap; gap: 0.3rem; }
.model-card__applied { margin-left: auto; }
.model-card__chevron { color: rgb(156 163 175); }
.model-card__body { padding: 0 0.9rem 0.9rem; }
.model-card__usedby { margin: 0 0 0.6rem; font-size: 0.8rem; color: rgb(156 163 175); }
.model-card__actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.75rem; }

.field-table__wrap { overflow-x: auto; }
.field-table { width: 100%; border-collapse: collapse; font-size: 0.82rem; }
.field-table th, .field-table td { padding: 0.3rem 0.5rem; text-align: left; vertical-align: top; border-bottom: 1px solid rgba(75, 85, 99, 0.3); }
.field-table thead th { font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.06em; color: rgb(156 163 175); font-weight: 600; }
.field-table__group th { padding-top: 0.6rem; font-size: 0.75rem; color: rgb(209 213 219); font-weight: 600; border-bottom: 0; }
.field-table__path code { color: rgb(209 213 219); }
.field-table__value code { color: rgb(165 243 252); overflow-wrap: anywhere; }
/* A phone has no room for three columns: each setting's name on its own line, its value and source below. */
@media (max-width: 560px) {
  .field-table thead { display: none; }
  .field-table tbody tr:not(.field-table__group) {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    column-gap: 0.5rem;
    padding: 0.3rem 0;
    border-bottom: 1px solid rgba(75, 85, 99, 0.3);
  }
  .field-table tbody tr:not(.field-table__group) td { border-bottom: 0; padding: 0.05rem 0.25rem; }
  .field-table__path { grid-column: 1 / -1; }
  .field-table__group th { padding-left: 0.25rem; }
}

.server-info, .probe-panel { margin-top: 0.9rem; padding: 0.75rem 0.9rem; border-radius: 0.5rem; background: rgba(15, 23, 42, 0.55); border: 1px solid rgba(75, 85, 99, 0.4); }
.server-info__title, .probe-result__title { margin: 0 0 0.4rem; font-size: 0.85rem; font-weight: 600; }
.probe-result__title { margin-top: 0.8rem; }
.server-info__line { margin: 0.2rem 0; font-size: 0.82rem; }
.server-info__muted, .probe-panel__muted { color: rgb(156 163 175); font-size: 0.8rem; }
.server-info__warn { color: rgb(252 211 77); }
.server-info__instances, .server-info__errors, .probe-result__notes, .models-errors { margin: 0.3rem 0; padding-left: 1.1rem; font-size: 0.82rem; display: flex; flex-direction: column; gap: 0.25rem; }
.server-info__errors { color: rgb(252 165 165); }
.server-info__template { margin-top: 0.15rem; color: rgb(156 163 175); }

.probe-panel__parts { border: 0; padding: 0; margin: 0 0 0.6rem; display: flex; flex-wrap: wrap; gap: 0.4rem 1rem; font-size: 0.85rem; }
.probe-panel__parts legend { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.06em; color: rgb(156 163 175); margin-bottom: 0.3rem; }
.probe-panel__part { display: inline-flex; align-items: center; gap: 0.35rem; }
.probe-panel__repeats { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; font-size: 0.85rem; }
.probe-panel__warning { margin: 0.6rem 0; font-size: 0.8rem; color: rgb(252 211 77); line-height: 1.5; }
.probe-panel__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.6rem; margin-top: 0.6rem; }
.models-select { background: rgba(15, 23, 42, 0.7); border: 1px solid var(--hairline-strong); color: rgb(229 231 235); padding: 0.35rem 0.6rem; border-radius: 0.5rem; font-size: 0.85rem; }

.probe-job__state { display: flex; flex-wrap: wrap; align-items: center; gap: 0.6rem; margin: 0; font-size: 0.85rem; }
.probe-job__dot { display: inline-block; width: 0.5rem; height: 0.5rem; border-radius: 999px; background: rgb(52 211 153); }
.probe-job__progress { margin-top: 0.5rem; font-size: 0.8rem; }
.probe-job__progress summary, .profile-row__json summary { cursor: pointer; color: rgb(156 163 175); font-size: 0.8rem; }
.probe-job__progress pre, .probe-result__json, .profile-row__json pre, .models-export {
  margin: 0.4rem 0 0;
  max-height: 16rem;
  overflow: auto;
  padding: 0.6rem 0.75rem;
  border-radius: 0.4rem;
  background: rgba(2, 6, 23, 0.6);
  font-size: 0.78rem;
  line-height: 1.45;
  white-space: pre;
}

.models-change { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0.6rem; padding: 0.6rem 0.75rem; border-radius: 0.5rem; background: rgba(120, 53, 15, 0.18); }
.models-change__text { display: flex; flex-direction: column; gap: 0.15rem; font-size: 0.85rem; }
.models-change__what { color: rgb(253 230 138); }
.models-change__meta { font-size: 0.75rem; color: rgb(156 163 175); }
.models-change__actions { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 0.4rem; }

.profile-row { padding: 0.6rem 0.75rem; border-radius: 0.5rem; background: var(--surface-2); border: 1px solid var(--hairline); }
.profile-row__head { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem 0.6rem; }
.profile-row__name { font-weight: 600; }
.profile-row__match { font-size: 0.78rem; color: rgb(156 163 175); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.profile-row__desc { margin: 0.3rem 0 0; font-size: 0.82rem; color: rgb(209 213 219); }
.profile-row__json { margin-top: 0.35rem; }
.profile-row__actions { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.5rem; }

.models-modal {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.6);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 50;
  padding: 1rem;
}
.models-modal__card {
  width: 100%;
  max-width: 44rem;
  max-height: calc(100vh - 2rem);
  overflow-y: auto;
  background: rgba(15, 23, 42, 0.97);
  border: 1px solid var(--hairline-strong);
  border-radius: 16px;
  padding: 1.25rem 1.4rem;
  display: flex;
  flex-direction: column;
  gap: 0.8rem;
  box-shadow: 0 30px 60px -20px rgba(0, 0, 0, 0.6);
}
.models-modal__title { margin: 0; font-size: 1.05rem; font-weight: 600; }
.models-modal__actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0.5rem; }
.models-field { display: flex; flex-direction: column; gap: 0.3rem; font-size: 0.85rem; }
.models-field__hint { margin: 0; font-size: 0.8rem; color: rgb(156 163 175); line-height: 1.5; }
.models-editor__text { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8rem; line-height: 1.45; resize: vertical; min-height: 12rem; }
.models-preview { display: flex; flex-direction: column; gap: 0.6rem; }
.models-preview__id { margin: 0 0 0.3rem; display: flex; flex-wrap: wrap; gap: 0.5rem; font-size: 0.82rem; }
.models-preview__applied { color: rgb(156 163 175); }
.models-export { max-height: 24rem; }
</style>
