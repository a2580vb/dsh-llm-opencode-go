# Local gateway

> Back to [README](../README.md).

The local gateway is an opt-in HTTP listener owned by this plugin. It lets a program on this machine — an OpenAI-compatible client, an Anthropic client, or another DSH instance — use the models this route already serves, without being handed the OpenCode Go key.

It is off by default. `gatewayEnabled` starts it; `gatewayHost` selects one interface and defaults to `127.0.0.1`; `gatewayPort` defaults to `8787` and may be `0` for an OS-assigned port. When the switch is off, the plugin creates no listener and keeps no request buffer. The wildcard addresses `0.0.0.0` and `::` are refused: a model endpoint is a listening surface, and "every interface" is a decision a reader has to make by naming one.

## Endpoints

| Endpoint | What it does |
|---|---|
| `POST /v1/chat/completions` | forwards to the Chat Completions endpoint derived from `baseURL` |
| `POST /v1/responses` | forwards to the Responses endpoint |
| `POST /v1/messages` | forwards to the Messages endpoint |
| `GET /v1/models` | answers from the catalog this plugin already built |

The paths without `/v1` are accepted too, for a client whose base URL is the gateway root.

## The token

Every call needs the gateway token, as `Authorization: Bearer <token>` or `x-api-key: <token>` (both are accepted on every endpoint). The configuration page generates one, or a token can be pasted there; a headless deployment can supply a plaintext token through `gatewayTokenEnv`.

A generated token is displayed **once**. What the plugin stores is its SHA-256 verifier — never the token itself — in the credential store under `gatewayTokenEnv`. The page reports whether the effective value is a verifier or a plaintext token supplied by the launching environment, and it never returns the value again. Losing a token means generating a new one, which invalidates the old one on the next request.

A gateway with no token still listens, but every call answers `503`. A token supplied by the launching environment wins over the store; the page names that layer instead of offering a token that would not be read.

## Client examples

```sh
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $OPENCODE_GO_GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"glm-5.3","stream":true,"messages":[{"role":"user","content":"hello"}]}'
```

An OpenAI-compatible client uses `http://127.0.0.1:8787/v1` as its base URL and the gateway token as its API key. An Anthropic client uses `http://127.0.0.1:8787` and the same token. A second DSH instance can point this plugin's `baseURL` at `http://127.0.0.1:8787/v1`, set `modelSource: discover`, and store the gateway token under its own `apiKeyEnv`; the gateway's `/v1/models` carries the `limit`, reasoning ladder and `api` keys that discovery reads.

## Variants and usage

`<model>@<variant>` is accepted as a model id. It is rewritten to the base id, and the variant's effort is injected when the client did not state one. For Messages the thinking budget is injected only when the body carries a `max_tokens` that can hold it; the JSON is otherwise left alone. Variants appear in `/v1/models` unless `gatewayExposeVariants` is false.

Gateway calls are recorded in the same local usage table under the `gateway` source, so the usage surfaces show a **By source** split: what the DSH client asked for, and what the gateway asked for. The quota the service meters is shared by both, because both spend the same subscription. A call the client abandons is not counted; an upstream refusal is counted as a failure.

## What the gateway does not do

- **No protocol conversion.** The client's path chooses the protocol; the body crosses unchanged except for the variant alias and, on Chat Completions streams with `gatewayRecordUsage`, `stream_options.include_usage`.
- **No protocol fallback and no automatic retry.** An upstream refusal is passed back with its status and body.
- **No tool execution.** Tool calls are the client's to dispatch; the gateway never runs anything.
- **No Harness surface.** It does not expose the web client, sessions, files, or the plugin's settings endpoints.

## Security

The listener binds one concrete address, loopback by default. Requests carrying `Origin` are refused, CORS is not offered, and a loopback bind admits only a loopback authority. On a non-loopback bind every caller still needs the token, and the traffic is plain HTTP over that network; use TLS termination or a tunnel if the path is not trusted.

The gateway token is a spending capability: anyone who has it can call the models on this account. Rotate it by generating a new one, and keep it out of logs and shell history.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `503 gateway_token_missing` | `gatewayEnabled` is on but no token is configured; generate one on the page |
| `401 gateway_unauthorized` | the client sent no token, or a token that does not match the stored verifier |
| `503 credential_unavailable` | the plugin's own OpenCode Go key cannot be resolved; the gateway does not have a separate upstream credential |
| `EADDRINUSE` on the page | another process owns the port; choose another `gatewayPort` |
| the client connects but gets `404` | the base URL is wrong; OpenAI clients need `/v1` appended, Anthropic clients do not |
