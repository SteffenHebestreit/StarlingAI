# Model profiles

A model profile says **how to talk to a model**: which field switches its thinking on and off, which reasoning levels its chat template accepts and how it spells them, what sampling its model card recommends, whether it has a system role. It is kept apart from **which model** an agent uses. The agent's model block (`agents.defaults.model`, a sub-agent's `model`) names the model and what the agent wants from it in abstract terms: `enableThinking`, `reasoningEffort` (`none` / `low` / `medium` / `high` / `xhigh`). The profile turns that into the request.

Profiles live in `models.profiles` in config (schema: `packages/core/src/config/schemas/models.ts`). The resolver and the built-in profiles are in `packages/core/src/providers/model-profiles.ts`.

## Why

Before profiles, every per-model decision was a test on the model id:

- `includes("qwen")` chose the sampling;
- a version regex chose graded effort;
- `includes("gemma")` chose the system-role fold;
- another regex chose the embedding query instruction.

A llama-swap selector such as `qwen` hides the model behind it. When the cluster swapped Qwen3.6 for Qwen4 on 2026-12-04, the code went on treating `qwen` as 3.6. Saying otherwise took a code change. Now it takes a config entry.

## Built-in profiles

The built-ins reproduce what the id tests used to decide. `src/tests/model-profiles.test.ts` holds them to a verbatim copy of the old functions, over 40 ids and every combination of `enableThinking` and `reasoningEffort`. The one deliberate exception is `qwen4`, which no id test ever decided; the test names the ids it takes out of the comparison.

| Name | Matches | What it sets |
|------|---------|--------------|
| `qwen` | `*qwen*` | Qwen3 up to 3.7. Thinking: on/off toggle on `enable_thinking`. Off also sends `reasoning_effort: "none"`. `medium`, `high` and `xhigh` veto an off-switch. Sampling: thinking 0.6 / 0.95, non-thinking 0.7 / 0.8. Vision: thinking off. |
| `glm` | `*glm*` | The same `enable_thinking` toggle. |
| `gemma` | `*gemma*` | No system role: the instructions go into the first user message. |
| `gemma-4` | `*gemma-4*` | The `enable_thinking` toggle. Vision: thinking off. |
| `qwen-effort` | `/qwen-?3\.(?:[89]\|\d{2,})/i` | Graded `reasoning_effort`. `high` is sent as `xhigh`, because Qwen 3.8 has no `high`. On means `medium`, off means `none`. Sampling: thinking 1.0 / 0.95, non-thinking 0.7 / 0.8. |
| `qwen4` | `/qwen-?4(?!\d)/i` | Qwen4. `reasoning_effort` only, never the toggle: the template answers the toggle next to a level with HTTP 500, and `medium` with 400. Every thinking call goes out at `high`, the template's default: on, `low`, `medium` and `high` all send `high`, because low reasoning has issues on this version. `xhigh` stays `xhigh`, off is `none`, which the server renders exactly as the template's `off`. `vetoLevels` medium / high / xhigh, so the low effort tier keeps its off-switch. No sampling of its own: the `qwen` values hold (the card's were measured and not adopted, see below). Vision: thinking off (from `qwen`). |
| `deepseek` | `*deepseek*` | Toggle on `chat_template_kwargs.thinking`. It is never sent as `false`, because that corrupts the answer. |
| `gpt-oss` | `*gpt-oss*`, `*gpt_oss*` | `reasoning_effort` low / medium / high (`xhigh` → `high`, `none` → `low`). It also goes out as a `Reasoning: <level>` system line. |
| `gemma-4-e4b-it` | `*gemma-4-e4b-it*` | The compact-execution block in sub-agent prompts. |
| `qwen3-embedding` | `/qwen\d*[-.]?\d*-?embedding/i` | The `Instruct: … Query: …` prefix on retrieval queries. Documents stay bare. |

No built-in names a tool-call prefill. A name match is no proof that the server's tool-call grammar takes the opener. The per-id `ModelConfig.toolCallPrefill` map stays the place for that, and a profile's `toolCalls.prefill` only applies where the map names nothing.

A versioned Qwen4 id such as `qwen4-35b-a3b` gets `qwen4` by itself. The cluster's `qwen` selector does not, because the id hides the version, so this deployment's config names it (`config/providers/10-providers.jsonc`, below). `qwen4` was adopted after a lab A/B against the `qwen` toggle; see [How the qwen4 profile was measured](#how-the-qwen4-profile-was-measured).

## How profiles combine

1. **Every profile whose `match` fits the model id applies.** The built-ins come first, in the order of the table above. The configured profiles follow, in the order they are written.
2. **A later profile wins field by field.** Objects merge; scalars and arrays replace.
3. **`null` removes** what an earlier profile set: `sampling: null` means no recommendation, and `offEffort: null` means send nothing with the off-switch.
4. **Naming `thinking.mechanism` replaces the whole thinking block.** A profile that only edits a thinking field keeps the rest. So a mechanism never inherits another mechanism's fields.
5. **A configured profile named like a built-in edits that built-in.** It keeps the built-in's `match` unless it gives its own.
6. **`extends: "<name>"` starts from another profile's fields** (built-in or configured) but not from its `match`. A profile without `match` applies only through `extends`. A cycle is ignored with a warning.

Matching:

- An exact id or a glob (`*`, `?`) ignores case.
- A leading `provider/` is optional on either side, so `lmstudio/qwen4-35b-a3b` and `qwen4-35b-a3b` match each other.
- A pattern written `/…/flags` is a regular expression, tested against the id the server receives. The schema rejects one that does not compile.

The resolved profile records which profile set each field (`sources`, e.g. `"sampling.thinking.topK": "config:qwen4"`). The dashboard's Models page shows it beside every field.

## Fields

```jsonc
{
  "models": {
    "profiles": {
      "<name>": {
        "description": "…",
        "match": ["qwen4*", "/^my-model-v\\d+$/i"],
        "extends": "qwen",
        "thinking": {
          "mechanism": "none | toggle | effort",
          // toggle
          "toggleKey": "enable_thinking",      // the chat_template_kwargs key
          "sendOff": true,                     // send the flag as false when thinking is off
          "offEffort": "none",                 // reasoning_effort sent with the off-switch
          // toggle and effort
          "vetoLevels": ["medium", "high", "xhigh"], // levels that keep an off-switch from going out
          // effort
          "levels": { "none": "none", "low": "low", "medium": "medium", "high": "high", "xhigh": "xhigh" },
          "toggleOn": "medium",                // enableThinking:true with no level pinned
          "toggleOff": "none",                 // enableThinking:false with no level pinned
          "systemLine": "Reasoning: {effort}"  // also as a system line
        },
        "sampling": {
          "thinking":    { "temperature": 0.6, "topP": 0.95, "topK": 20, "minP": 0, "presencePenalty": 0 },
          "nonThinking": { "temperature": 0.7, "topP": 0.8 }
        },
        "messages": { "systemMessages": "head | in-first-user" },
        "chatTemplateKwargs": { "preserve_thinking": false },
        "toolCalls": { "prefill": "qwen-xml" },
        "promptGuidance": "compact-specialist",
        "vision": { "disableThinking": true },
        "embedding": { "queryInstruction": "Given a web search query, retrieve relevant passages that answer the query" }
      }
    }
  }
}
```

**Thinking.**

- `toggle` sends an on/off flag in `chat_template_kwargs` and never sends a graded level.
- `effort` sends `reasoning_effort` with the value `levels` gives for the level asked for. A level left out of `levels` (or `null`) sends nothing, so the model keeps its default.
- `vetoLevels` works on both. With `enableThinking: false`, a pinned level inside the list keeps thinking on, and a pinned level outside it gives way to the off-switch (`toggleOff` on `effort`). The low effort tier pins `{ enableThinking: false, reasoningEffort: "low" }`, so on `qwen4` it goes out as `none`, not as `high`. An `effort` profile without `vetoLevels` lets the pin win, as `qwen-effort` and `gpt-oss` do.
- A level the endpoint refuses with HTTP 400 is remembered for that endpoint **and model**, and the next call steps down. Before 2026-12-04 that memory was kept per server, so on llama-swap one model's refusal stepped down every model.

**Sampling.**

- On a thinking call, the profile's thinking-mode temperature wins over an agent's temperature pin, because low temperatures loop with thinking on. The refusal is logged once.
- On a non-thinking call, the pin wins.
- An agent that pins `topP` has chosen its whole sampling, and the profile does not touch it.
- An agent's own `topK` / `minP` win over the profile's.

**Chat template kwargs.** These are sent on every chat call, with the thinking toggle laid over them.

**Vision.** `vision.disableThinking` sends `enable_thinking: false` on image-analysis calls. A thinking model can otherwise spend the whole budget reasoning and return no description.

## Example: naming a selector

A llama-swap selector carries no version, so no built-in can tell what it serves. This deployment names its `qwen` selector in `config/providers/10-providers.jsonc`:

```jsonc
{
  "models": {
    "profiles": {
      "qwen-selector": {
        "description": "The cluster's `qwen` selector serves Qwen4-35B-A3B.",
        "match": ["qwen"],
        "extends": "qwen4"
      }
    }
  }
}
```

`extends` takes every field of `qwen4` but not its match, so the entry applies to `qwen` (and `lmstudio/qwen`) only. `sai models list` shows it as `builtin:qwen + builtin:qwen4 + config:qwen-selector`. When the selector moves to another model, change or drop the entry, and run `sai models probe qwen` to see what the new model takes. The fingerprint watch below says when that happens.

## Finding the right profile: `sai models`

Run these from the repo root. They read the compiled config and `.env`, talk to the model server only, and write nothing. Addresses and keys are never printed.

```
sai models list                      # every configured chat model, the profiles that apply, its thinking family
sai models info <id> [--json]        # what the server says about it, plus the profile in force
sai models probe <id> [--parts thinking,tools,json,vision] [--repeats N] [--json]
```

`<id>` is a configured id (`lmstudio/qwen`) or the bare server id (`qwen`, read as `lmstudio/qwen`).

**`info`** reads the OpenAI model list and, on llama.cpp, each instance's `/props`: context per slot, slots, model file, vision, and the chat template's declared conventions (the tool-call syntax, the thinking toggle, the `reasoning_effort` values it accepts and its default, whether it refuses the toggle together with a level, whether it has a system role). It never loads a model. Behind llama-swap, `/upstream/<id>/props` starts a model that is not running, so props are read only for instances llama-swap lists as loaded. The others are named as not loaded.

**`probe`** sends real requests and reads the answers. For thinking it tries no control, the toggle off and on, every `reasoning_effort` level, and the toggle off together with a level. It also checks tool calls (`auto`, `required`, and the qwen-xml opener when the template uses that syntax), `json_schema`, and whether the model names the colour of a generated picture. Then it prints findings, a suggested profile and the diff against the profile in force.

The suggestion is conservative:

- It proposes `effort` only on evidence that the levels mean something: the template declares them, the server refuses one, or repeated runs (`--repeats 3` or more) separate the levels by more than they vary within one. A server that accepts every level is not enough. Qwen3.6 took every level with HTTP 200 and reasoned the same amount at each. Otherwise it proposes the toggle.
- A refused level maps to `null`, so it sends nothing.
- It proposes the qwen-xml prefill only when a prefilled call came back parsed.
- It proposes `vision.disableThinking` only for a model that sees and thinks by default.
- A model that reasons under no control gets no thinking controls at all.
- Sampling is never measured: take it from the model card.

A suggestion is never named after a built-in. A configured profile with a built-in's name edits that built-in, so the name gets a `-probed` suffix. Adopting a suggestion means copying it into `models.profiles` and running `sai config build`, or saving it on the Models page. A change to the swarm's thinking is still eval-gated.

**Endpoint policies.** `info`, `probe`, the Models page and the fingerprint watch reach the model server like any other model call, so a core extension's model-endpoint policy judges them first (`packages/core/src/providers/endpoint-policy.ts`):

- Reading the server only asks, the way the status probes do. A refused server gets no request and no key. `info` reports it as refused, and the Models page says the same.
- A probe of a refused server does not start. Each request a probe sends is judged as a chat call, or as a vision call for a model used only for image analysis. A refusal while it runs ends the probe, and no suggestion is made.
- No redirect is followed, so the key reaches only the judged host.

`sai models info` and `sai models probe` load the core extensions first, as the gateway does. When a product's required extension is missing, they stop.

## Noticing a different model behind the same id

An id on llama-swap is a name the operator moves. Every ten minutes the gateway reads the fingerprint of each loaded instance behind the configured chat and vision models: the model file and a hash of the chat template. It reads the same way `info` does and never loads anything. When an instance's fingerprint changes, it logs a warning naming the ids that route to the instance and says to run `sai models probe <id>`.

Fingerprints are kept per instance in `<workspace>/.starlingai/model-fingerprints.json`. A server is keyed by a hash of its URL, so the file holds no address. An instance seen for the first time is recorded but not reported. An instance that unloads is not a change. `models.watchFingerprints: false` turns the watch off; then nothing is read or written.

## The Models page

The dashboard's **Manage → Models** page (`/models`) shows the same things without a terminal:

- **Models in use.** Every model the config names: agents' chat models (defaults, fallbacks, tiers, presets, sub-agents), the image-analysis model and the embedding model, with who uses each. Opened, a model lists every field of its resolved profile and the profile that set it. The colours: a built-in, the config files, saved on this page, the config files edited on this page, or the default.
- **The server.** What `sai models info` reads. It never loads a model.
- **The probe.** What `sai models probe` runs, as a background job the page follows. Only one runs at a time, because on llama-swap it loads the model it measures. A finished probe shows its findings, the suggested profile and what adopting it would change. "Edit as a new profile" opens the suggestion in the editor.
- **A different model behind an id.** The fingerprint watch's changes, each with a probe of the ids it names and a button that takes the notice off once the profile fits. Taking it off keeps the instance's current fingerprint, so only a later change is reported.
- **Profiles.** The configured ones, with where each is written, and the built-ins.
  - The editor takes a profile as JSON. "Show what changes" lists, per model in use, the fields that would change, before anything is saved. A field the schema does not know is refused by name, not dropped.
  - A save goes to the runtime overlay. When the config files hold a profile of the same name, the overlay keeps only the difference. It applies on the next model call.
  - A runtime copy can be taken off again, which puts the config files' version back in force.
  - "Export … as config" gives the runtime profiles as config text, each whole as it is in force, to move into a config file.

Reading takes a signed-in user. Saving, taking off, probing and taking a notice off follow the model-preset rule: under multi-user auth they take the `admin` role. The routes are listed in [api.md](api.md#model-profiles).

## How the qwen4 profile was measured

2026-12-07, Qwen4-35B-A3B behind the `qwen` selector. The harness lab ran whole turns (`harness-lab probe`, in the lab container, with its own stores) on the 14 corpus tasks that need no e2e site: the guard and language tasks, the code tasks, live-web research, and four builds (document, chart, deck, diagram). Each arm had its own scratch copy of the compiled config. The arms ran interleaved, the order alternating by round. The live gateway was not touched.

| Arm | What it sent | Runs | Checks passed | Turn s / run | Completion tokens / run | Reasoning chars / run |
|-----|--------------|------|---------------|--------------|-------------------------|------------------------|
| A | the `qwen` toggle: `enable_thinking`, thinking 0.6 / 0.95 | 42 | 73.8 % | 39.6 | 1,098 | 769 |
| B | `high` + the card's sampling (thinking 1.0 / top_k 20, non-thinking top_k 20 / presence_penalty 1.5) | 70 | 72.9 % | 47.8 | 1,501 | 1,358 |
| C | `high` + the `qwen` sampling (what was adopted) | 28 | 78.6 % | 44.6 | 1,467 | 1,323 |

- **Checks.** The tasks that failed failed in every arm, for reasons no profile touches: the orchestrator answered a static-analysis task itself instead of delegating, and the document build went to the wrong agent. Paired by round, A–B came out 2 : 1 with 39 ties, and B–C 1 : 2 with 25 ties.
- **The card's sampling.** It did not pass more checks. Its outputs were longer, it reasoned more, and the ungrounded-claim judge flagged more answers: 5 of 70 B runs took a research detour, against 1 of 42 in A and 1 of 28 in C. Against C it took about 10 % more turn time (geometric mean of the paired ratios 0.90 for C/B, not significant at this size). Generation speed was the same in every arm, 46–57 tokens per second. So the card's sampling was not adopted.
- **Explicit `high`.** Measured on the server with `sai models probe qwen --parts thinking --repeats 3` on the same prompt: no control about 520 reasoning chars, `enable_thinking: true` about 545, `reasoning_effort: "high"` about 690, `xhigh` about 690, `low` about 240. So the template's default is not what the toggle gets, and `high` has to be sent. `medium` is answered with 400, and the toggle next to a level with 500. `none` and the template's `off` render the same prompt (same prompt_tokens, 0 reasoning).
- **`low`.** Not sent: low reasoning has issues on this version. The low effort tier keeps `none` through `vetoLevels`; the lab tasks run at the default tier, so the tier itself was not part of the A/B.

## What comes next

- Image generation and the reranker as model profiles.
