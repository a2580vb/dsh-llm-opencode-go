# Wire protocol

> Back to [README](../README.md).

This page describes what crosses the wire: the three endpoints and their auth, the session affinity header, and how reasoning and tool calls are translated per protocol.

## Endpoints and auth

Each protocol posts to a base derived from `baseURL`; the rule is in [Configuration](configuration.md#endpoint-layout). Under the default per-API layout:

| Protocol | Path | Auth |
|---|---|---|
| Chat Completions | `POST https://opencode.ai/inference/go/openai/v1/chat/completions` | `Authorization: Bearer <key>` |
| Responses | `POST https://opencode.ai/inference/go/openai/v1/responses` | `Authorization: Bearer <key>` |
| Messages | `POST https://opencode.ai/inference/go/anthropic/v1/messages` | `x-api-key: <key>` + `anthropic-version: 2023-06-01` |

Under any other base — a self-hosted gateway, or an explicit legacy base — each protocol appends its own path to `baseURL`:

| Protocol | Path |
|---|---|
| Chat Completions | `POST {baseURL}/chat/completions` |
| Responses | `POST {baseURL}/responses` |
| Messages | `POST {baseURL}/messages` |

The Messages endpoint uses its own header set: it refuses a bearer token with `AuthError: Missing API key`.

All three endpoints accept every Go text model: the catalogue's `api` map and `recommended_api` name one preferred native entry per model, not a whitelist. The official Go documentation states that Console translates every Go text model onto the other APIs; a probe on 2026-11-08 accepted all three protocols for every id then served, and a sweep on 2026-11-18 repeated that on the per-API layout for all 32 ids the service served that day, `gemini-4-argon` included. Discovery admits only `type: "chat"` rows; decision and embedding models use their own APIs and are not offered as conversation models. The map also names a per-protocol SDK base URL; this plugin derives those paths itself rather than reading the map's `api[*].base_url`, so a row cannot redirect a request to another host. Preference order and the fallback on `ModelProtocolUnsupported` are described in [Models](models.md#protocol-selection-is-per-model).

Every request also carries:

```http
User-Agent: dsh-opencode-go/0.4.0
x-opencode-session: <stable per-conversation id>
x-opencode-client: dsh-opencode-go
```

Both product tokens above are the `userAgentProduct` default, and their value differs from the package name `dsh-llm-opencode-go`; set `userAgentProduct` to any value you want instead.

## `x-opencode-session`

OpenCode's relay pins every request sharing one `x-opencode-session` value to the same upstream backend, which is how the turns of one conversation keep hitting the same prompt cache. The value only has to be opaque and stable **per conversation** — one fixed value for every session would put them all on a shared cache lineage. The plugin derives it from the DSH session id that already travels with each call:

- `session-id` (default) — the DSH session id: unique per conversation, stable across turns, compaction, retries, and process restarts.
- `uuid` — an opaque random UUID derived once per session id and remembered for the process, for deployments that would rather not send the harness id.
- `off` — send nothing. The plugin warns at startup: OpenCode may then refuse the request or lose cache affinity.

An auxiliary call with no session id (session-title generation) still gets a per-process fallback value rather than an absent header.

## System prompts

A request carries both sources of system guidance: `GenerateOptions.system`, used by one-shot callers, and `system` messages, which are how the agent loop supplies the current prompt and plan-mode policy. Neither source is dropped. Responses and Messages join the non-empty texts in that order as their top-level `instructions` and `system` fields; Chat Completions sends the request-level text first and then the system messages. Responses never emits a `system` item inside `input`.

## Reasoning

Each protocol spells thinking differently, and the relay validates the spelling, so one function owns the translation:

| Protocol | Field | Accepted levels |
|---|---|---|
| Chat Completions | `reasoning_effort` | `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| Responses | `reasoning.effort` | `low`, `medium`, `high`, `xhigh`, `max` (`minimal` is refused) |
| Messages | `thinking.budget_tokens` | mapped from the level: 1024 / 4096 / 8192 / 16384 / 32768 / 64000 |

A model's resolved metadata advertises the levels the service publishes for that model (`capabilities.reasoning.effort`), narrowed to the ones its preferred protocol can express, because the runtime validates a requested effort against that set before any network I/O. `none` is the service's switch-off level and is expressed here by omitting the parameter, so it is never advertised; `xhigh` is a level like any other. A model the service marks as reasoning-capable without giving a ladder keeps the built-in list. The Anthropic budget is clamped strictly below `max_tokens`; if the output cap cannot hold even the smallest budget, thinking is omitted rather than sent as a request the API would reject.

Reasoning **history** is replayed where the protocol supports it: Chat Completions takes `reasoning_content` back, and Messages takes thinking blocks with the signature the provider issued, associated by the message and content-block position it was issued for rather than by text — two turns can say the same thing and hold different signatures — and degraded to plain text when no signature was retained. On the Responses wire it is replayed for the models whose upstream requires it — the `deepseek-*` family, whose thinking mode refuses a request that carries tools unless every earlier turn's reasoning comes back — as a plain-text `reasoning` item, in a `summary` part, immediately ahead of the assistant message it belongs to. Every other provider on that wire (OpenAI, xAI) keeps its own reasoning state and validates a replayed item against it, so their requests still send none; the condition lives on the catalog record (`requiresReasoningReplay`), not in the protocol. Set `disableReasoningReplay: true` to send no reasoning history on any protocol.

An assistant turn that holds nothing but reasoning is not replayed on any wire: Chat Completions refuses a message with neither `content` nor `tool_calls`, and the other two have nowhere to put the reasoning of a turn that produced no answer. Such a turn — an interrupted step can leave one behind — is omitted whole, reasoning included.

## Tool calling

Tools cross the wire in each protocol's own spelling — flat declarations with a `function_call`/`function_call_output` pair on Responses, the `function` wrapper with `tool_calls` and `role: "tool"` on Chat Completions, `tool_use`/`tool_result` blocks on Messages — and a conversation is replayed the same way it was answered.

A result's content converts the way a user turn's does, which is what lets a tool hand back an image: `read_image` answers with an envelope and the picture itself. On Responses and Messages the picture travels inside the result — as `output` parts on the `function_call_output` item, or as `content` blocks inside the `tool_result`. Chat Completions takes a tool message as a plain string, so the result carries the text and the picture follows in its own `user` turn, after the last result of a parallel group. A result that carries no image is a plain string on every wire. Both shapes can be re-checked against the live service; see [Models](models.md#modalities-what-the-model-takes-versus-what-a-route-can-send).

One rule governs all three translations, because all three wires enforce it: **a call and its result are sent together or not at all.** The Responses API answers an unanswered call with `400 No tool output found for tool call <id>`, Chat Completions requires the turn after an assistant's `tool_calls` to answer every id it issued, and Messages refuses a `tool_use` block with no `tool_result`. A history can hold a call with no result — the harness records the model's `tool-call`, and a process that stops before dispatch never appends one — so the converters survey the whole history before emitting anything and omit the half that has no partner. See [Reliability](reliability.md#limits).
