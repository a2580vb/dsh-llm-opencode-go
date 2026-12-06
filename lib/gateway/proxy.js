/**
 * The native-protocol path: read one client request, normalize only the model
 * alias and its effort, forward it to the configured API root, and pipe the
 * answer back.
 *
 * There is no second translation here. The client already speaks one of the
 * three protocols this plugin speaks, so messages, tools, reasoning, images,
 * tool results and finish reasons cross this module unchanged. What it adds is
 * the part a local gateway owes its deployment: the plugin's credential and
 * identity headers, the variant alias, a body bound, an upstream idle guard,
 * and a byte-level observation of the usage the provider reported.
 *
 * @module dsh-llm-opencode-go/gateway/proxy
 */

import { mapOpenAiUsage } from '../protocol/shared.js'
import {
  FRESH_CONNECTION_BYTES,
  PROTOCOLS,
  inferenceBase,
} from '../config.js'
import { identityHeaders } from '../session/headers.js'
import {
  API_VERSION as ANTHROPIC_VERSION,
  PATH as ANTHROPIC_PATH,
} from '../protocol/anthropic-messages.js'
import { PATH as CHAT_PATH } from '../protocol/chat-completions.js'
import { PATH as RESPONSES_PATH } from '../protocol/responses.js'
import { reasoningFields } from '../transform/reasoning.js'
import { headerValue } from '../ui/http.js'

/** The upstream path each protocol owns. */
const PATHS = Object.freeze({
  [PROTOCOLS.CHAT]: CHAT_PATH,
  [PROTOCOLS.RESPONSES]: RESPONSES_PATH,
  [PROTOCOLS.ANTHROPIC]: ANTHROPIC_PATH,
})

/**
 * Response headers a client may see.
 *
 * An allowlist rather than a denylist: hop-by-hop headers, cookies, and a
 * content length or encoding that no longer describe the bytes this process
 * writes must not travel. Request ids and rate-limit hints are the provider's
 * facts and are useful to the caller.
 */
const PASS_RESPONSE_HEADERS = new Set([
  'content-type',
  'retry-after',
  'request-id',
  'x-request-id',
  'openai-processing-ms',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'anthropic-ratelimit-requests-limit',
  'anthropic-ratelimit-requests-remaining',
  'anthropic-ratelimit-requests-reset',
  'anthropic-ratelimit-tokens-limit',
  'anthropic-ratelimit-tokens-remaining',
  'anthropic-ratelimit-tokens-reset',
])

/** How much of a refusal body is read for the client. */
const MAX_ERROR_BYTES = 1024 * 1024

/** How much of a non-streaming success body is kept for usage parsing. */
const MAX_JSON_BYTES = 64 * 1024 * 1024

/** The longest SSE line the usage observer keeps before dropping it. */
const MAX_LINE_BYTES = 1024 * 1024

/** A session id an upstream header may carry: opaque, bounded, header-safe. */
const SESSION_VALUE = /^[A-Za-z0-9._:-]{1,128}$/

/** An Anthropic API version as a client writes it. */
const ANTHROPIC_VERSION_VALUE = /^\d{4}-\d{2}-\d{2}$/

/**
 * Read one request body with a hard bound.
 *
 * @param {AsyncIterable<Uint8Array | string>} request - the node request stream.
 * @param {number} limit - the largest accepted body, in bytes.
 * @returns {Promise<string>} the body as UTF-8 text.
 * @throws {Error} with `code: 'body-too-large'` when the body exceeds the limit.
 */
export async function readRequestBody(request, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    size += bytes.length
    if (size > limit) {
      const error = new Error('body-too-large')
      error.code = 'body-too-large'
      throw error
    }
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Parse one request body and apply the two changes the gateway owns.
 *
 * A variant is a local alias: the client selected `<model>@<name>`, and the
 * service only knows the base id. The variant's effort is applied only when the
 * client did not state one, and — for Messages — only when the output cap can
 * hold the thinking budget. Everything else is passed through untouched.
 *
 * @param {string} text - the request body.
 * @param {string} protocol - the protocol the client's path selected.
 * @param {object} config - the resolved plugin configuration.
 * @returns {{ok: true, body: object, requestedModel: string} | {ok: false, status: number, code: string, message: string}} the normalized request.
 */
export function normalizeRequest(text, protocol, config) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, status: 400, code: 'invalid_json', message: 'the request body is not valid JSON' }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, code: 'invalid_request', message: 'the request body must be a JSON object' }
  }
  if (typeof parsed.model !== 'string' || parsed.model.trim() === '') {
    return { ok: false, status: 400, code: 'invalid_request', message: 'the request must name a model' }
  }

  const requestedModel = parsed.model.trim()
  let body = parsed
  const variant = config.modelVariants.find((entry) => `${entry.model}@${entry.name}` === requestedModel)
  if (variant !== undefined) {
    body = { ...parsed, model: variant.model }
    if (variant.effort !== undefined) {
      const maxTokens = Number.isInteger(body.max_tokens) && body.max_tokens > 0 ? body.max_tokens : undefined
      // The Messages API has no effort vocabulary. Its budget must stay below
      // `max_tokens`, so without a cap there is no request the budget is safe
      // to join; leave the client's body alone rather than send one it refuses.
      if (protocol !== PROTOCOLS.ANTHROPIC || maxTokens !== undefined) {
        const fields = reasoningFields({ protocol, effort: variant.effort, maxTokens })
        if (protocol === PROTOCOLS.CHAT && body.reasoning_effort === undefined) {
          body = { ...body, ...fields }
        } else if (protocol === PROTOCOLS.RESPONSES && body.reasoning === undefined) {
          body = { ...body, ...fields }
        } else if (protocol === PROTOCOLS.ANTHROPIC && body.thinking === undefined && maxTokens !== undefined) {
          body = { ...body, ...fields }
        }
      }
    }
  }

  // Chat Completions reports usage only when asked to. The gateway asks on the
  // client's behalf so its counters can see the tokens the call spent; the
  // extra terminal chunk is part of the OpenAI stream contract, and a client
  // that stated its own `stream_options` keeps its answer.
  if (protocol === PROTOCOLS.CHAT
    && config.gatewayRecordUsage === true
    && body.stream === true
    && (body.stream_options === undefined || body.stream_options === null)) {
    body = { ...body, stream_options: { include_usage: true } }
  } else if (protocol === PROTOCOLS.CHAT
    && config.gatewayRecordUsage === true
    && body.stream === true
    && typeof body.stream_options === 'object'
    && !Array.isArray(body.stream_options)
    && body.stream_options.include_usage === undefined) {
    body = { ...body, stream_options: { ...body.stream_options, include_usage: true } }
  }

  return { ok: true, body, requestedModel }
}

/**
 * The URL one protocol posts to under the configured base.
 *
 * @param {object} config - the resolved plugin configuration.
 * @param {string} protocol - one of {@link PROTOCOLS}.
 * @returns {string} the absolute upstream URL.
 */
export function upstreamUrl(config, protocol) {
  return `${inferenceBase(config.baseURL, protocol)}${PATHS[protocol]}`
}

/** The client's `x-opencode-session`, when it is safe to forward. */
function sessionIdFrom(headers) {
  const raw = headerValue({ headers }, 'x-opencode-session')
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  return SESSION_VALUE.test(value) ? value : undefined
}

/** The Anthropic version to send: the client's own, or the one this adapter speaks. */
function anthropicVersion(headers) {
  const raw = headerValue({ headers }, 'anthropic-version')
  if (typeof raw === 'string' && ANTHROPIC_VERSION_VALUE.test(raw.trim())) return raw.trim()
  return ANTHROPIC_VERSION
}

/**
 * The headers one upstream request carries.
 *
 * The gateway's own credential and identity are authoritative. A client's
 * `authorization`, `x-api-key`, `host`, cookies, and forwarding headers never
 * travel; only the protocol-specific beta flags and the session id do.
 *
 * @param {object} input - the request facts.
 * @param {object} input.config - the resolved plugin configuration.
 * @param {string} input.protocol - the protocol being attempted.
 * @param {string} input.apiKey - the resolved OpenCode Go credential.
 * @param {object} input.sessionState - process-lifetime session state.
 * @param {Record<string, string | string[] | undefined>} input.clientHeaders - the client's headers.
 * @param {number} input.requestBytes - the serialized body size.
 * @param {boolean} input.stream - whether the client asked for a stream.
 * @returns {Record<string, string>} the headers to send.
 */
export function upstreamHeaders({ config, protocol, apiKey, sessionState, clientHeaders, requestBytes, stream }) {
  const headers = {
    'content-type': 'application/json',
    accept: stream ? 'text/event-stream' : 'application/json',
    // Fetch decompresses a response and leaves the transport's encoding out of
    // the caller's hands; asking for the identity encoding keeps the bytes on
    // the wire and the bytes handed back the same ones.
    'accept-encoding': 'identity',
    ...identityHeaders(config, sessionState, config.userAgent, sessionIdFrom(clientHeaders)),
  }
  if (protocol === PROTOCOLS.ANTHROPIC) {
    headers['x-api-key'] = apiKey
    headers['anthropic-version'] = anthropicVersion(clientHeaders)
    const beta = headerValue({ headers: clientHeaders }, 'anthropic-beta')
    if (typeof beta === 'string' && beta.trim() !== '') headers['anthropic-beta'] = beta.trim()
  } else {
    headers.authorization = `Bearer ${apiKey}`
    const beta = headerValue({ headers: clientHeaders }, 'openai-beta')
    if (typeof beta === 'string' && beta.trim() !== '') headers['openai-beta'] = beta.trim()
  }
  if (config.freshConnectionOnLargeBody === true && requestBytes >= FRESH_CONNECTION_BYTES) {
    headers.connection = 'close'
  }
  return headers
}

/** The OpenAI error type for one status. */
function openAiErrorType(status) {
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 429) return 'rate_limit_error'
  if (status >= 500) return 'server_error'
  return 'invalid_request_error'
}

/** The Anthropic error type for one status. */
function anthropicErrorType(status) {
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 413) return 'request_too_large'
  if (status === 429) return 'rate_limit_error'
  if (status === 503) return 'overloaded_error'
  if (status === 504) return 'timeout_error'
  if (status >= 500) return 'api_error'
  return 'invalid_request_error'
}

/** One local error, in the protocol shape the client's path expects. */
export function sendError(response, protocol, status, code, message, headers = {}) {
  if (response.headersSent) {
    response.destroy()
    return
  }
  const payload = protocol === PROTOCOLS.ANTHROPIC
    ? { type: 'error', error: { type: anthropicErrorType(status), message } }
    : { error: { message, type: openAiErrorType(status), code } }
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  for (const [name, value] of Object.entries(headers)) response.setHeader(name, value)
  if (status === 401) response.setHeader('www-authenticate', 'Bearer realm="opencode-go gateway"')
  if (status === 429) response.setHeader('retry-after', '1')
  response.end(JSON.stringify(payload))
}

/** Copy the response headers a client may see, and the ones this proxy owns. */
function forwardResponseHeaders(upstream, response, stream) {
  for (const [name, value] of upstream.headers) {
    if (PASS_RESPONSE_HEADERS.has(name.toLowerCase())) response.setHeader(name, value)
  }
  if (!response.hasHeader('content-type')) {
    response.setHeader('content-type', stream ? 'text/event-stream' : 'application/json')
  }
  response.setHeader('cache-control', 'no-store')
  if (stream) response.setHeader('x-accel-buffering', 'no')
}

/** Read at most `limit` bytes of a refusal body. */
async function readCapped(upstream, limit) {
  if (upstream.body === null) return ''
  const reader = upstream.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const bytes = Buffer.from(value)
      if (size + bytes.length > limit) {
        chunks.push(bytes.subarray(0, limit - size))
        break
      }
      chunks.push(bytes)
      size += bytes.length
    }
  } catch {
    // The status is already known; a body that cannot be read is an empty one.
  } finally {
    try {
      await reader.cancel()
    } catch {
      // The body is being released; a failed release adds nothing.
    }
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Wait for a write to drain, or reject when the client goes away. */
function drained(response) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      response.off('drain', onDrain)
      response.off('close', onClose)
    }
    const onDrain = () => {
      cleanup()
      resolve()
    }
    const onClose = () => {
      cleanup()
      reject(new Error('client closed'))
    }
    response.on('drain', onDrain)
    response.on('close', onClose)
  })
}

/**
 * Observe the usage a provider reports, without changing a byte of the stream.
 *
 * Each protocol states usage differently and at a different moment; this class
 * keeps only the latest usage object and whether a terminal event was seen. A
 * malformed line is ignored: usage is a report, not the response.
 */
export class UsageProbe {
  /**
   * @param {string} protocol - the protocol being observed.
   * @param {object} input - the observation settings.
   * @param {boolean} input.stream - whether the response is SSE.
   * @param {boolean} input.enabled - whether the deployment records usage.
   */
  constructor(protocol, { stream, enabled }) {
    this.protocol = protocol
    this.stream = stream === true
    this.enabled = enabled === true
    this.line = ''
    this.json = ''
    this.usage = undefined
    this.terminal = false
  }

  /** Feed one chunk of response bytes. */
  feed(bytes) {
    if (!this.enabled) return
    if (!this.stream) {
      if (this.json.length < MAX_JSON_BYTES) this.json += Buffer.from(bytes).toString('utf8')
      return
    }
    this.line += Buffer.from(bytes).toString('utf8')
    let index
    while ((index = this.line.indexOf('\n')) !== -1) {
      const line = this.line.slice(0, index)
      this.line = this.line.slice(index + 1)
      this.#line(line)
    }
    if (this.line.length > MAX_LINE_BYTES) this.line = ''
  }

  /** Parse what a non-streaming body held, once the body is complete. */
  finish() {
    if (!this.enabled) return
    if (this.stream) return
    try {
      const parsed = JSON.parse(this.json)
      if (parsed?.usage !== undefined) this.usage = parsed.usage
      this.terminal = true
    } catch {
      this.terminal = false
    }
  }

  /** One SSE line. */
  #line(line) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) return
    const payload = trimmed.slice(5).trim()
    if (payload === '') return
    if (payload === '[DONE]') {
      this.terminal = true
      return
    }
    let event
    try {
      event = JSON.parse(payload)
    } catch {
      return
    }
    this.#event(event)
  }

  /** One decoded event. */
  #event(event) {
    if (event === null || typeof event !== 'object') return
    switch (this.protocol) {
      case PROTOCOLS.CHAT:
        if (event.usage !== undefined && event.usage !== null) this.usage = event.usage
        if (Array.isArray(event.choices)
          && event.choices.some((choice) => choice?.finish_reason !== null && choice?.finish_reason !== undefined)) {
          this.terminal = true
        }
        break
      case PROTOCOLS.RESPONSES:
        if (event.type === 'response.completed' || event.type === 'response.incomplete') {
          if (event.response?.usage !== undefined) this.usage = event.response.usage
          this.terminal = true
        } else if (event.type === 'response.failed' || event.type === 'error') {
          this.terminal = false
        }
        break
      case PROTOCOLS.ANTHROPIC:
        if (event.type === 'message_start' && event.message?.usage !== undefined) {
          this.usage = { ...(this.usage ?? {}), ...event.message.usage }
        } else if (event.type === 'message_delta' && event.usage !== undefined) {
          this.usage = { ...(this.usage ?? {}), ...event.usage }
        } else if (event.type === 'message_stop') {
          this.terminal = true
        } else if (event.type === 'error') {
          this.terminal = false
        }
        break
      default:
        break
    }
  }
}

/** Count one forwarded call in the plugin's own table. */
function recordOutcome(deps, config, requestedModel, input) {
  if (config.gatewayRecordUsage !== true) return
  try {
    deps.usage?.record({
      model: requestedModel,
      ok: input.ok,
      usage: input.usage === undefined ? undefined : mapOpenAiUsage(input.usage),
      source: 'gateway',
    })
    deps.subscription?.noteActivity()
  } catch (error) {
    deps.logger?.warn?.(
      'dsh-llm-opencode-go: the gateway could not count a call: %s',
      error?.message ?? String(error),
    )
  }
}

/** Pipe one upstream body, enforcing the idle budget while waiting for reads. */
async function pipeBody(upstream, response, { controller, config, probe }) {
  const reader = upstream.getReader()
  try {
    for (;;) {
      const idle = setTimeout(() => controller.abort(new Error('idle')), config.streamIdleTimeoutMs)
      let result
      try {
        result = await reader.read()
      } finally {
        clearTimeout(idle)
      }
      if (result.done) break
      const bytes = Buffer.from(result.value)
      probe.feed(bytes)
      if (!response.write(bytes)) await drained(response)
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      // The transport is already being torn down.
    }
  }
}

/**
 * Read, normalize, forward and observe one inference request.
 *
 * @param {object} input - the request.
 * @param {object} input.request - the node request.
 * @param {object} input.response - the node response.
 * @param {string} input.protocol - the protocol the path selected.
 * @param {object} input.config - the resolved plugin configuration.
 * @param {object} input.deps - the gateway's collaborators.
 * @returns {Promise<void>} resolves when the client's response is finished.
 */
export async function handleInference({ request, response, protocol, config, deps }) {
  let text
  try {
    text = await readRequestBody(request, config.gatewayMaxBodyBytes)
  } catch (error) {
    if (error?.code === 'body-too-large') {
      return sendError(response, protocol, 413, 'body_too_large', `the request body exceeds ${String(config.gatewayMaxBodyBytes)} bytes`)
    }
    if (response.destroyed || response.writableEnded) return
    deps.logger?.warn?.('dsh-llm-opencode-go: the gateway could not read a request body: %s', error?.message ?? String(error))
    return sendError(response, protocol, 400, 'invalid_request', 'the request body could not be read')
  }
  const normalized = normalizeRequest(text, protocol, config)
  if (normalized.ok !== true) {
    return sendError(response, protocol, normalized.status, normalized.code, normalized.message)
  }
  return forwardInference({
    request,
    response,
    protocol,
    config,
    deps,
    body: normalized.body,
    requestedModel: normalized.requestedModel,
  })
}

/** Forward one already-normalized request. */
async function forwardInference({ request, response, protocol, config, deps, body, requestedModel }) {
  const stream = body.stream === true
  let apiKey
  try {
    apiKey = await deps.resolveApiKey()
  } catch (error) {
    deps.logger?.warn?.('dsh-llm-opencode-go: the gateway has no upstream credential: %s', error?.message ?? String(error))
    return sendError(response, protocol, 503, 'credential_unavailable', 'the gateway has no usable OpenCode Go credential')
  }

  const serialized = JSON.stringify(body)
  const requestBytes = Buffer.byteLength(serialized)
  const headers = upstreamHeaders({
    config,
    protocol,
    apiKey,
    sessionState: deps.sessionState,
    clientHeaders: request.headers,
    requestBytes,
    stream,
  })
  const controller = new AbortController()
  const deadline = setTimeout(() => controller.abort(new Error('deadline')), config.timeoutMs)
  let clientGone = false
  const onClose = () => {
    if (!response.writableEnded) {
      clientGone = true
      controller.abort(new Error('client closed'))
    }
  }
  response.on('close', onClose)
  const probe = new UsageProbe(protocol, { stream, enabled: config.gatewayRecordUsage === true })
  try {
    const upstream = await deps.fetch(upstreamUrl(config, protocol), {
      method: 'POST',
      headers,
      body: serialized,
      redirect: 'error',
      signal: controller.signal,
    })
    if (!upstream.ok) {
      const refusal = await readCapped(upstream, MAX_ERROR_BYTES)
      if (clientGone) return
      forwardResponseHeaders(upstream, response, false)
      response.statusCode = upstream.status
      response.end(refusal)
      recordOutcome(deps, config, requestedModel, { ok: false })
      return
    }
    if (upstream.body === null) {
      if (!clientGone) sendError(response, protocol, 502, 'empty_response', 'the upstream returned no response body')
      recordOutcome(deps, config, requestedModel, { ok: false })
      return
    }
    if (clientGone) {
      await upstream.body.cancel().catch(() => {})
      return
    }
    // The deadline covered connection and headers; the stream that follows is
    // guarded by the idle watchdog, so a long generation is not cut off.
    clearTimeout(deadline)
    forwardResponseHeaders(upstream, response, stream)
    response.statusCode = upstream.status
    response.flushHeaders?.()
    await pipeBody(upstream.body, response, { controller, config, probe })
    probe.finish()
    if (!response.writableEnded) response.end()
    if (clientGone) return
    recordOutcome(deps, config, requestedModel, {
      ok: probe.terminal,
      usage: probe.usage,
    })
  } catch (error) {
    if (clientGone) return
    const timedOut = controller.signal.aborted
    if (!response.headersSent) {
      sendError(
        response,
        protocol,
        timedOut ? 504 : 502,
        timedOut ? 'upstream_timeout' : 'upstream_unreachable',
        timedOut ? 'the upstream did not answer in time' : 'the upstream could not be reached',
      )
    } else if (!response.writableEnded) {
      response.destroy()
    }
    recordOutcome(deps, config, requestedModel, { ok: false })
  } finally {
    clearTimeout(deadline)
    response.off('close', onClose)
  }
}
