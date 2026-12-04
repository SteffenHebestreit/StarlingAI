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

The built-ins reproduce what the id tests used to decide. `src/tests/model-profiles.test.ts` holds them to a verbatim copy of the old functions, over 40 ids and every combination of `enableThinking` and `reasoningEffort`.

| Name | Matches | What it sets |
|------|---------|--------------|
| `qwen` | `*qwen*` | Thinking: on/off toggle on `enable_thinking`. Off also sends `reasoning_effort: "none"`. `medium`, `high` and `xhigh` veto an off-switch. Sampling: thinking 0.6 / 0.95, non-thinking 0.7 / 0.8. Vision: thinking off. |
| `glm` | `*glm*` | The same `enable_thinking` toggle. |
| `gemma` | `*gemma*` | No system role: the instructions go into the first user message. |
| `gemma-4` | `*gemma-4*` | The `enable_thinking` toggle. Vision: thinking off. |
| `qwen-effort` | `/qwen-?3\.(?:[89]\|\d{2,})/i` | Graded `reasoning_effort`. `high` is sent as `xhigh`, because Qwen 3.8 has no `high`. On means `medium`, off means `none`. Sampling: thinking 1.0 / 0.95, non-thinking 0.7 / 0.8. |
| `deepseek` | `*deepseek*` | Toggle on `chat_template_kwargs.thinking`. It is never sent as `false`, because that corrupts the answer. |
| `gpt-oss` | `*gpt-oss*`, `*gpt_oss*` | `reasoning_effort` low / medium / high (`xhigh` → `high`, `none` → `low`). It also goes out as a `Reasoning: <level>` system line. |
| `gemma-4-e4b-it` | `*gemma-4-e4b-it*` | The compact-execution block in sub-agent prompts. |
| `qwen3-embedding` | `/qwen\d*[-.]?\d*-?embedding/i` | The `Instruct: … Query: …` prefix on retrieval queries. Documents stay bare. |

No built-in names a tool-call prefill. A name match is no proof that the server's tool-call grammar takes the opener. The per-id `ModelConfig.toolCallPrefill` map stays the place for that, and a profile's `toolCalls.prefill` only applies where the map names nothing.

The Qwen4 selector (`qwen`, `qwen4-35b-a3b`) currently falls under `qwen`: on/off only. Its template takes `reasoning_effort` `low` / `high` / `xhigh` / `none` and answers `medium` with HTTP 400. Graded effort for it is a config profile; the example below shows one. Whether it pays off is measured before it ships.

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

The resolved profile records which profile set each field (`sources`, e.g. `"sampling.thinking.topK": "config:qwen4"`), for the profile page planned next.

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
- A level the endpoint refuses with HTTP 400 is remembered for that endpoint **and model**, and the next call steps down. Before 2026-12-04 that memory was kept per server, so on llama-swap one model's refusal stepped down every model.

**Sampling.**

- On a thinking call, the profile's thinking-mode temperature wins over an agent's temperature pin, because low temperatures loop with thinking on. The refusal is logged once.
- On a non-thinking call, the pin wins.
- An agent that pins `topP` has chosen its whole sampling, and the profile does not touch it.
- An agent's own `topK` / `minP` win over the profile's.

**Chat template kwargs.** These are sent on every chat call, with the thinking toggle laid over them.

**Vision.** `vision.disableThinking` sends `enable_thinking: false` on image-analysis calls. A thinking model can otherwise spend the whole budget reasoning and return no description.

## Example: Qwen4 with graded effort and its card's sampling

```jsonc
{
  "models": {
    "profiles": {
      "qwen4": {
        "description": "Qwen4-35B-A3B on llama-swap: graded effort, the model card's sampling.",
        "match": ["qwen", "qwen4", "qwen4-*"],
        "thinking": {
          "mechanism": "effort",
          "levels": { "none": "none", "low": "low", "high": "high", "xhigh": "xhigh" },
          "toggleOff": "none"
        },
        "sampling": {
          "thinking":    { "temperature": 1.0, "topP": 0.95, "topK": 20 },
          "nonThinking": { "temperature": 0.7, "topP": 0.8, "topK": 20, "presencePenalty": 1.5 }
        }
      }
    }
  }
}
```

With this profile:

- `reasoningEffort: "high"` sends `reasoning_effort: "high"`.
- `medium` sends nothing, so the model keeps its default, which is `high`.
- `enableThinking: false` sends `reasoning_effort: "none"`.
- `enable_thinking` is never combined with a graded level, which Qwen4 answers with HTTP 500.

## What comes next

- Read capabilities from the server: `/v1/models`, llama.cpp `/props`, chat template and context size.
- A probe that measures a model's thinking levels, tool calls and vision, and offers the result as a profile (`sai models probe <id>`).
- A warning when a selector's model changes behind the same id.
- A "Models" page in the dashboard that shows each field's source and saves to the runtime overlay, with an export to config.
