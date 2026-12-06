/**
 * The local gateway: a real loopback listener over a fake upstream.
 *
 * Every case drives the server over HTTP, so the fence, the auth gate, the
 * routing, the body normalization, and the byte-level response path are
 * exercised as a client sees them. The upstream is a function the case owns, so
 * no credential and no network are needed.
 */

import { createServer, request as httpRequest } from 'node:http'

import { resolveConfig } from '../../lib/config.js'
import { createGateway } from '../../lib/gateway/index.js'
import { verifierFor } from '../../lib/gateway/token.js'
import { equal, is, ok } from '../helpers.mjs'

/** The token every case uses unless it is testing a missing or wrong one. */
const TOKEN = 'gateway-token-1234567890'

/** A catalog with a listed model, a variant, and a hidden one. */
const SNAPSHOT = {
  models: [
    {
      id: 'glm-5.3',
      name: 'GLM 5.3',
      hidden: false,
      protocols: ['chat-completions', 'responses', 'anthropic'],
      contextWindow: 200_000,
      maxTokens: 131_072,
      reasoning: true,
      efforts: ['low', 'medium', 'high', 'max'],
      inputModalities: ['text', 'image'],
      variant: null,
    },
    {
      id: 'glm-5.3@fast',
      name: 'GLM 5.3 (fast)',
      hidden: false,
      protocols: ['chat-completions'],
      contextWindow: 200_000,
      maxTokens: 32_768,
      reasoning: true,
      efforts: ['max'],
      inputModalities: ['text'],
      variant: { of: 'glm-5.3', name: 'fast', label: 'GLM 5.3 (fast)', offered: true },
    },
    {
      id: 'space-bunny-free',
      name: 'Space Bunny Free',
      hidden: true,
      protocols: ['chat-completions'],
      contextWindow: 131_072,
      maxTokens: 32_768,
      reasoning: false,
      efforts: [],
      inputModalities: ['text'],
      variant: null,
    },
  ],
}

/** A resolved gateway config with an OS-assigned test port. */
function gatewayConfig(overrides = {}) {
  const resolved = resolveConfig({
    gatewayEnabled: true,
    gatewayHost: '127.0.0.1',
    gatewayTokenEnv: 'DSH_TEST_GATEWAY_TOKEN',
    modelVariants: [{ model: 'glm-5.3', name: 'fast', effort: 'max' }],
    ...overrides,
  })
  return { ...resolved, gatewayPort: 0 }
}

/** Wait until a predicate holds, or fail with the last observed value. */
async function until(predicate, message = 'condition did not settle') {
  const deadline = Date.now() + 3_000
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** A JSON response for the fake upstream. */
function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** An SSE response for the fake upstream. */
function sseResponse(lines) {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line))
      controller.close()
    },
  }), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

/** Start one gateway and return everything a case needs to drive it. */
async function startGateway({
  config = gatewayConfig(),
  fetch: fetchImpl,
  resolveApiKey = async () => 'sk-upstream',
  token = TOKEN,
  snapshot = async () => SNAPSHOT,
} = {}) {
  const calls = []
  const recorded = []
  const activity = []
  const upstream = fetchImpl ?? (async (url, init) => {
    return jsonResponse({ id: 'r', choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } })
  })
  const gateway = createGateway({
    config,
    resolveApiKey,
    resolveToken: async () => (token === null ? undefined : verifierFor(token)),
    describeToken: async () => ({ configured: token !== null, mode: token === null ? null : 'verifier' }),
    snapshot,
    usage: { record: (call) => recorded.push(call) },
    subscription: { noteActivity: () => activity.push(1) },
    logger: { info: () => {}, warn: () => {} },
    fetch: async (url, init) => {
      calls.push({ url, init })
      return upstream(url, init)
    },
  })
  gateway.start()
  await until(
    () => gateway.status().listening || gateway.status().state === 'error' || gateway.status().state === 'disabled',
    'the gateway did not settle',
  )
  return { gateway, calls, recorded, activity, base: gateway.status().url, token, config }
}

/** One request through the real listener. */
async function send(base, path, { method = 'GET', headers = {}, body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })
  const text = await response.text()
  return { response, status: response.status, text }
}

/** One raw request, for headers fetch will not let a case set. */
function raw(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => resolve({
        status: response.statusCode,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    request.on('error', reject)
    if (body !== undefined) request.write(body)
    request.end()
  })
}

export default {
  name: 'local gateway',
  cases: [
    {
      name: 'disabled means no listener at all',
      async run() {
        const config = { ...gatewayConfig(), gatewayEnabled: false }
        const { gateway, base } = await startGateway({ config })
        const status = gateway.status()
        is(status.enabled, false)
        is(status.listening, false)
        is(base, undefined)
        await gateway.stop()
      },
    },
    {
      name: 'the model list hides hidden rows, keeps variants, and carries discovery facts',
      async run() {
        const { gateway, base, token } = await startGateway()
        const answer = await send(base, '/v1/models', { headers: { authorization: `Bearer ${token}` } })
        is(answer.status, 200)
        const list = JSON.parse(answer.text)
        equal(list.data.map((row) => row.id), ['glm-5.3', 'glm-5.3@fast'])
        const baseRow = list.data[0]
        equal(baseRow.api, ['chat-completions', 'responses', 'messages'])
        equal(baseRow.limit, { context: 200_000, output: 131_072 })
        equal(baseRow.capabilities.reasoning.effort, ['low', 'medium', 'high', 'max'])
        equal(baseRow.modalities.input, ['text', 'image/png'])
        const anthropic = await send(base, '/v1/models', {
          headers: { authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01' },
        })
        const anthropicList = JSON.parse(anthropic.text)
        equal(anthropicList.data[0].type, 'model')
        equal(anthropicList.data[0].id, 'glm-5.3')
        await gateway.stop()
      },
    },
    {
      name: 'a token is required, either header spelling is accepted, and a missing one is a 503',
      async run() {
        const { gateway, base, token } = await startGateway()
        is((await send(base, '/v1/models')).status, 401)
        is((await send(base, '/v1/models', { headers: { authorization: 'Bearer wrong' } })).status, 401)
        is((await send(base, '/v1/models', { headers: { 'x-api-key': token } })).status, 200)
        await gateway.stop()

        const missing = await startGateway({ token: null })
        is((await send(missing.base, '/v1/models')).status, 503)
        await missing.gateway.stop()
      },
    },
    {
      name: 'the fence refuses browser origins and a foreign authority',
      async run() {
        const { gateway, base, token } = await startGateway()
        is((await send(base, '/v1/models', {
          headers: { authorization: `Bearer ${token}`, origin: 'https://evil.test' },
        })).status, 403)
        is((await send(base, '/v1/models', {
          headers: { authorization: `Bearer ${token}`, 'sec-fetch-site': 'cross-site' },
        })).status, 403)
        const foreign = await raw(gateway.status().port, '/v1/models', {
          headers: { host: 'evil.test:8787', authorization: `Bearer ${token}` },
        })
        is(foreign.status, 403)
        const local = await raw(gateway.status().port, '/v1/models', {
          headers: { host: `127.0.0.1:${String(gateway.status().port)}`, authorization: `Bearer ${token}` },
        })
        is(local.status, 200)
        await gateway.stop()
      },
    },
    {
      name: 'routing and body checks answer the protocol they were asked for',
      async run() {
        const { gateway, base, token } = await startGateway()
        const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
        is((await send(base, '/v1/nope', { headers })).status, 404)
        is((await send(base, '/v1/chat/completions', { headers })).status, 405)
        is((await send(base, '/v1/models', { method: 'POST', headers, body: '{}' })).status, 405)
        is((await send(base, '/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
          body: '{"model":"glm-5.3"}',
        })).status, 415)
        is((await send(base, '/v1/chat/completions', {
          method: 'POST',
          headers,
          body: 'not json',
        })).status, 400)
        const messages = await send(base, '/v1/messages', {
          method: 'POST',
          headers,
          body: '{}',
        })
        is(messages.status, 400)
        equal(JSON.parse(messages.text).type, 'error')
        await gateway.stop()
      },
    },
    {
      name: 'a chat call is forwarded with the variant effort and usage is counted',
      async run() {
        const sse = sseResponse([
          'data: {"id":"r","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n',
          'data: {"id":"r","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\n',
          'data: [DONE]\n\n',
        ])
        const { gateway, base, token, calls, recorded, activity } = await startGateway({
          fetch: async () => sse,
        })
        const answer = await send(base, '/v1/chat/completions', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'x-opencode-session': 'session-abc',
          },
          body: {
            model: 'glm-5.3@fast',
            stream: true,
            messages: [{ role: 'user', content: 'hello' }],
          },
        })
        is(answer.status, 200)
        ok(answer.text.includes('"delta":{"content":"hi"}'))
        ok(answer.text.includes('[DONE]'))
        is(calls.length, 1)
        ok(calls[0].url.endsWith('/inference/go/openai/v1/chat/completions'))
        const body = JSON.parse(calls[0].init.body)
        is(body.model, 'glm-5.3')
        is(body.reasoning_effort, 'max')
        equal(body.stream_options, { include_usage: true })
        is(calls[0].init.headers.authorization, 'Bearer sk-upstream')
        is(calls[0].init.headers['x-opencode-session'], 'session-abc')
        is(calls[0].init.headers['accept-encoding'], 'identity')
        is(recorded.length, 1)
        is(recorded[0].source, 'gateway')
        is(recorded[0].model, 'glm-5.3@fast')
        is(recorded[0].ok, true)
        is(recorded[0].usage.inputTokens, 7)
        is(recorded[0].usage.outputTokens, 2)
        is(activity.length, 1)
        await gateway.stop()
      },
    },
    {
      name: 'a Responses call reads usage from response.completed',
      async run() {
        const sse = sseResponse([
          'event: response.completed\n',
          'data: {"type":"response.completed","response":{"usage":{"input_tokens":7,"output_tokens":2,"input_tokens_details":{"cached_tokens":1}}}}\n\n',
        ])
        const { gateway, base, token, calls, recorded } = await startGateway({
          fetch: async () => sse,
        })
        const answer = await send(base, '/v1/responses', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: { model: 'glm-5.3', stream: true, input: 'hello' },
        })
        is(answer.status, 200)
        ok(calls[0].url.endsWith('/inference/go/openai/v1/responses'))
        is(recorded.length, 1)
        is(recorded[0].source, 'gateway')
        is(recorded[0].ok, true)
        is(recorded[0].usage.inputTokens, 6, 'the cached part is taken out of the prompt')
        is(recorded[0].usage.cacheReadTokens, 1)
        await gateway.stop()
      },
    },
    {
      name: 'a Messages call uses x-api-key upstream and only injects thinking with a cap',
      async run() {
        const messagesSse = () => sseResponse([
          'data: {"type":"message_start","message":{"usage":{"input_tokens":11,"cache_read_input_tokens":3}}}\n\n',
          'data: {"type":"message_delta","usage":{"output_tokens":4}}\n\n',
          'data: {"type":"message_stop"}\n\n',
        ])
        const { gateway, base, token, calls, recorded } = await startGateway({
          fetch: async () => messagesSse(),
        })
        const answer = await send(base, '/v1/messages', {
          method: 'POST',
          headers: {
            'x-api-key': token,
            'content-type': 'application/json',
            'anthropic-version': '2023-06-01',
          },
          body: {
            model: 'glm-5.3@fast',
            max_tokens: 4096,
            stream: true,
            messages: [{ role: 'user', content: 'hello' }],
          },
        })
        is(answer.status, 200)
        ok(calls[0].url.endsWith('/inference/go/anthropic/v1/messages'))
        is(calls[0].init.headers['x-api-key'], 'sk-upstream')
        is(calls[0].init.headers.authorization, undefined)
        is(calls[0].init.headers['anthropic-version'], '2023-06-01')
        const body = JSON.parse(calls[0].init.body)
        is(body.model, 'glm-5.3')
        equal(body.thinking, { type: 'enabled', budget_tokens: 4095 })
        is(recorded[0].ok, true)
        is(recorded[0].usage.inputTokens, 11)
        is(recorded[0].usage.outputTokens, 4)
        is(recorded[0].usage.cacheReadTokens, 3)

        // The same alias without an output cap must not carry a budget that the
        // API would refuse for exceeding it.
        const { gateway: second, base: secondBase, token: secondToken, calls: secondCalls } = await startGateway({
          fetch: async () => messagesSse(),
        })
        await send(secondBase, '/v1/messages', {
          method: 'POST',
          headers: {
            'x-api-key': secondToken,
            'content-type': 'application/json',
            'anthropic-version': '2023-06-01',
          },
          body: { model: 'glm-5.3@fast', stream: true, messages: [{ role: 'user', content: 'hello' }] },
        })
        is(JSON.parse(secondCalls[0].init.body).thinking, undefined)
        await second.stop()
        await gateway.stop()
      },
    },
    {
      name: 'a non-streaming answer is passed through and its usage counted',
      async run() {
        const { gateway, base, token, recorded } = await startGateway()
        const answer = await send(base, '/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: { model: 'glm-5.3', messages: [{ role: 'user', content: 'hello' }] },
        })
        is(answer.status, 200)
        is(JSON.parse(answer.text).choices[0].message.content, 'ok')
        is(recorded.length, 1)
        is(recorded[0].ok, true)
        is(recorded[0].usage.inputTokens, 3)
        is(recorded[0].usage.outputTokens, 1)
        await gateway.stop()
      },
    },
    {
      name: 'an upstream refusal keeps its status and body, and is counted as a failure',
      async run() {
        const { gateway, base, token, recorded } = await startGateway({
          fetch: async () => jsonResponse({ error: { message: 'slow down', type: 'rate_limit' } }, 429),
        })
        const answer = await send(base, '/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: { model: 'glm-5.3', messages: [] },
        })
        is(answer.status, 429)
        is(JSON.parse(answer.text).error.message, 'slow down')
        is(recorded.length, 1)
        is(recorded[0].ok, false)
        is(recorded[0].usage, undefined)
        await gateway.stop()
      },
    },
    {
      name: 'an unreachable upstream is a 502 and a failed count',
      async run() {
        const { gateway, base, token, recorded } = await startGateway({
          fetch: async () => {
            throw new Error('connection refused')
          },
        })
        const answer = await send(base, '/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: { model: 'glm-5.3', messages: [] },
        })
        is(answer.status, 502)
        is(recorded.length, 1)
        is(recorded[0].ok, false)
        await gateway.stop()
      },
    },
    {
      name: 'a missing upstream credential is a 503 and spends no call',
      async run() {
        const { gateway, base, token, recorded } = await startGateway({
          resolveApiKey: async () => {
            throw new Error('no key configured')
          },
        })
        const answer = await send(base, '/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: { model: 'glm-5.3', messages: [] },
        })
        is(answer.status, 503)
        is(recorded.length, 0)
        await gateway.stop()
      },
    },
    {
      name: 'a body over the configured ceiling is a 413',
      async run() {
        const { gateway, base, token } = await startGateway({
          config: gatewayConfig({ gatewayMaxBodyBytes: 16 }),
        })
        const answer = await send(base, '/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: { model: 'glm-5.3', messages: [{ role: 'user', content: 'a long prompt' }] },
        })
        is(answer.status, 413)
        await gateway.stop()
      },
    },
    {
      name: 'usage accounting can be switched off without changing the forwarded stream',
      async run() {
        const sse = sseResponse([
          'data: {"id":"r","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
        const { gateway, base, token, calls, recorded } = await startGateway({
          config: gatewayConfig({ gatewayRecordUsage: false }),
          fetch: async () => sse,
        })
        const answer = await send(base, '/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: { model: 'glm-5.3', stream: true, messages: [{ role: 'user', content: 'hello' }] },
        })
        is(answer.status, 200)
        const body = JSON.parse(calls[0].init.body)
        is(body.stream_options, undefined, 'the gateway does not ask for usage when it will not record it')
        is(recorded.length, 0, 'no call is counted')
        await gateway.stop()
      },
    },
    {
      name: 'variants can be hidden from the model list without disabling the alias',
      async run() {
        const { gateway, base, token, calls } = await startGateway({
          config: gatewayConfig({ gatewayExposeVariants: false }),
        })
        const list = await send(base, '/v1/models', { headers: { authorization: `Bearer ${token}` } })
        equal(JSON.parse(list.text).data.map((row) => row.id), ['glm-5.3'])
        const answer = await send(base, '/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: { model: 'glm-5.3@fast', messages: [{ role: 'user', content: 'hello' }] },
        })
        is(answer.status, 200)
        is(JSON.parse(calls[0].init.body).model, 'glm-5.3', 'the alias still resolves')
        await gateway.stop()
      },
    },
    {
      name: 'stopping releases the port for the next activation',
      async run() {
        const first = await startGateway()
        const port = first.gateway.status().port
        await first.gateway.stop()
        const second = await startGateway({
          config: { ...gatewayConfig(), gatewayPort: port },
        })
        is(second.gateway.status().listening, true)
        is(second.gateway.status().port, port)
        await second.gateway.stop()
      },
    },
    {
      name: 'a port already in use is reported, and the plugin can still stop',
      async run() {
        const blocker = createServer((_request, response) => response.end('busy'))
        await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve))
        const { port } = blocker.address()
        const { gateway } = await startGateway({
          config: { ...gatewayConfig(), gatewayPort: port },
        })
        await until(() => gateway.status().state === 'error', 'the bind failure was not reported')
        is(gateway.status().error.code, 'EADDRINUSE')
        await gateway.stop()
        await new Promise((resolve) => blocker.close(resolve))
      },
    },
  ],
}
