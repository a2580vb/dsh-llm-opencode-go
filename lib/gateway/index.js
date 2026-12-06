/**
 * The local model gateway: a small HTTP listener this plugin owns.
 *
 * It exists for programs on this machine that speak one of the three protocols
 * the OpenCode Go service speaks, and it forwards them to the same API root the
 * adapter uses. It is not a second authentication path into the harness: it
 * carries model calls only, uses the plugin's own upstream credential, and
 * never exposes the web client, the Session store, or tool execution.
 *
 * The listener is created only when `gatewayEnabled` is true. Turning it off
 * leaves no socket, no timer, and no request buffer behind. When it is on but no
 * token verifier is configured, it listens and refuses every request: that is
 * what lets a generated token take effect without a restart while keeping the
 * window before generation closed.
 *
 * @module dsh-llm-opencode-go/gateway
 */

import { createServer } from 'node:http'
import { isIP } from 'node:net'

import { PROTOCOLS } from '../config.js'
import { createSessionState } from '../session/headers.js'
import {
  headerValue,
  isLoopbackHostname,
  parseAuthority,
  sendJson,
} from '../ui/http.js'
import { anthropicModelList, openAiModelList } from './models.js'
import { handleInference, sendError } from './proxy.js'
import { verifyToken } from './token.js'

/** The paths a client may use for each protocol, with and without `/v1`. */
const INFERENCE_PATHS = Object.freeze({
  '/v1/chat/completions': PROTOCOLS.CHAT,
  '/chat/completions': PROTOCOLS.CHAT,
  '/v1/responses': PROTOCOLS.RESPONSES,
  '/responses': PROTOCOLS.RESPONSES,
  '/v1/messages': PROTOCOLS.ANTHROPIC,
  '/messages': PROTOCOLS.ANTHROPIC,
})

/** The paths a client may use to list models. */
const MODEL_PATHS = new Set(['/v1/models', '/models'])

/** A bearer token in the authorization header, whatever the scheme's case. */
const BEARER = /^Bearer\s+(.+)$/i

/** A request's path, or undefined when the target cannot be parsed. */
function pathnameOf(request) {
  try {
    const pathname = new URL(String(request?.url ?? '/'), 'http://localhost').pathname
    return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  } catch {
    return undefined
  }
}

/** Whether a configured bind address is this machine's loopback. */
function isLoopbackBind(host) {
  return host === '::1' || /^127\./.test(String(host))
}

/** A host as a URL authority writes it. */
function authority(host) {
  return isIP(host) === 6 ? `[${host}]` : host
}

/** The token a request presented, if it presented one. */
function presentedToken(request) {
  const authorization = headerValue(request, 'authorization')
  if (typeof authorization === 'string') {
    const match = BEARER.exec(authorization.trim())
    if (match !== null && match[1].trim() !== '') return match[1].trim()
  }
  const apiKey = headerValue(request, 'x-api-key')
  if (typeof apiKey === 'string' && apiKey.trim() !== '') return apiKey.trim()
  return undefined
}

/** Answer a request that failed the host/origin fence with no further facts. */
function refuse(response, status) {
  response.statusCode = status
  response.end()
}

/**
 * Build one gateway over the plugin's live collaborators.
 *
 * @param {object} deps - injected collaborators.
 * @param {object} deps.config - the resolved plugin configuration snapshot.
 * @param {() => Promise<string>} deps.resolveApiKey - the upstream credential.
 * @param {() => Promise<string | undefined>} deps.resolveToken - the effective gateway token or verifier.
 * @param {() => Promise<object>} deps.describeToken - the token facts a page may show.
 * @param {() => Promise<object>} deps.snapshot - the adapter's catalog snapshot.
 * @param {object} [deps.usage] - the plugin's counters.
 * @param {object} [deps.subscription] - the quota reader.
 * @param {object} [deps.logger] - a Cordis-style logger.
 * @param {typeof fetch} [deps.fetch] - the fetch implementation, for tests.
 * @returns {object} the gateway: `start`, `stop`, `status`, `describe`, and `handle`.
 */
export function createGateway(deps) {
  const config = deps.config
  const logger = deps.logger ?? console
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const sessionState = createSessionState()

  let server
  let state = config.gatewayEnabled === true ? 'starting' : 'disabled'
  let listening = false
  let boundPort = config.gatewayPort
  let failure
  let inFlight = 0
  /** Whether a stop has been asked for, so a late listen event cannot revive it. */
  let stopped = false

  /** The gateway's current state, without resolving anything. */
  function status() {
    return {
      enabled: config.gatewayEnabled === true,
      state,
      listening,
      host: config.gatewayHost,
      port: boundPort,
      url: listening ? `http://${authority(config.gatewayHost)}:${String(boundPort)}` : undefined,
      error: failure,
    }
  }

  /** The state plus the token facts a page renders. */
  async function describe() {
    let token
    if (typeof deps.describeToken === 'function') {
      try {
        token = await deps.describeToken()
      } catch (error) {
        token = { configured: false, error: error?.message ?? String(error) }
      }
    }
    return { ...status(), token }
  }

  /**
   * The request fence.
   *
   * A browser page is the one caller this endpoint must not serve: an `Origin`
   * header is a refusal, a cross-site fetch is a refusal, and a loopback bind
   * only admits a loopback authority. The token check is the authentication;
   * this is the confused-deputy guard in front of it.
   */
  function admitted(request, response) {
    if (headerValue(request, 'origin') !== undefined) {
      refuse(response, 403)
      return false
    }
    if (headerValue(request, 'sec-fetch-site') === 'cross-site') {
      refuse(response, 403)
      return false
    }
    if (isLoopbackBind(config.gatewayHost)) {
      const parsed = parseAuthority(headerValue(request, 'host'))
      if (parsed === undefined || !isLoopbackHostname(parsed.hostname)) {
        refuse(response, 403)
        return false
      }
    }
    return true
  }

  /** The authentication gate, answered before any body is read. */
  async function authenticated(request, response, protocol) {
    let stored
    try {
      stored = await deps.resolveToken()
    } catch (error) {
      logger.warn?.('dsh-llm-opencode-go: the gateway could not resolve its token: %s', error?.message ?? String(error))
      sendError(response, protocol, 503, 'gateway_token_unavailable', 'the gateway cannot resolve its token')
      return false
    }
    if (typeof stored !== 'string' || stored.trim() === '') {
      sendError(
        response,
        protocol,
        503,
        'gateway_token_missing',
        'the gateway has no token; generate one in the plugin settings before calling it',
      )
      return false
    }
    const presented = presentedToken(request)
    if (presented === undefined || !verifyToken(presented, stored)) {
      sendError(response, protocol, 401, 'gateway_unauthorized', 'a valid gateway token is required')
      return false
    }
    return true
  }

  /** One HTTP request, from fence to answer. */
  async function handle(request, response) {
    try {
      if (!admitted(request, response)) return
      const pathname = pathnameOf(request)
      if (pathname === undefined) {
        return sendError(response, PROTOCOLS.CHAT, 400, 'invalid_request', 'the request target could not be read')
      }
      if (MODEL_PATHS.has(pathname)) {
        if (request.method !== 'GET') {
          return sendError(response, PROTOCOLS.CHAT, 405, 'method_not_allowed', 'this endpoint answers GET', { allow: 'GET' })
        }
        if (!(await authenticated(request, response, PROTOCOLS.CHAT))) return
        let snapshot
        try {
          snapshot = await deps.snapshot()
        } catch (error) {
          logger.warn?.('dsh-llm-opencode-go: the gateway could not read the catalog: %s', error?.message ?? String(error))
          return sendError(response, PROTOCOLS.CHAT, 503, 'catalog_unavailable', 'the model catalog is unavailable')
        }
        const shape = headerValue(request, 'anthropic-version') === undefined
          ? openAiModelList(snapshot, config)
          : anthropicModelList(snapshot, config)
        return sendJson(response, 200, shape)
      }

      const protocol = INFERENCE_PATHS[pathname]
      if (protocol === undefined) {
        return sendError(response, PROTOCOLS.CHAT, 404, 'not_found', 'no such gateway endpoint')
      }
      if (request.method !== 'POST') {
        return sendError(response, protocol, 405, 'method_not_allowed', 'this endpoint answers POST', { allow: 'POST' })
      }
      const contentType = headerValue(request, 'content-type')
      if (typeof contentType !== 'string' || !/^application\/json(?:\s*;|$)/i.test(contentType.trim())) {
        return sendError(response, protocol, 415, 'unsupported_media_type', 'the request body must be application/json')
      }
      if (!(await authenticated(request, response, protocol))) return
      if (inFlight >= config.gatewayMaxConcurrent) {
        return sendError(response, protocol, 429, 'gateway_busy', 'the gateway has too many calls in flight')
      }
      inFlight += 1
      try {
        await handleInference({
          request,
          response,
          protocol,
          config,
          deps: {
            ...deps,
            fetch: fetchImpl,
            sessionState,
          },
        })
      } finally {
        inFlight -= 1
      }
    } catch (error) {
      logger.warn?.('dsh-llm-opencode-go: the gateway failed to answer: %s', error?.message ?? String(error))
      if (!response.headersSent) {
        sendError(response, PROTOCOLS.CHAT, 500, 'gateway_error', 'the gateway could not answer')
      } else if (!response.writableEnded) {
        response.destroy()
      }
    }
  }

  /** Start listening, when this deployment enabled the gateway. */
  function start() {
    if (config.gatewayEnabled !== true) {
      state = 'disabled'
      return status()
    }
    if (server !== undefined) return status()
    state = 'starting'
    failure = undefined
    stopped = false
    const created = createServer((request, response) => {
      void handle(request, response)
    })
    server = created
    created.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
    })
    created.on('error', (error) => {
      if (stopped) return
      failure = { code: error?.code, message: error?.message ?? String(error) }
      state = 'error'
      logger.warn?.(
        'dsh-llm-opencode-go: the local gateway could not listen on %s:%s: %s',
        config.gatewayHost,
        String(config.gatewayPort),
        error?.message ?? String(error),
      )
    })
    created.once('listening', () => {
      // A reload can dispose this activation before the bind completes. Closing
      // the late listener is the only outcome that does not leave a socket
      // nobody owns.
      if (stopped) {
        try {
          created.close()
        } catch {
          // The server never bound, so there is nothing to release.
        }
        return
      }
      listening = true
      state = 'listening'
      const address = created.address()
      if (address !== null && typeof address === 'object') boundPort = address.port
      logger.info?.(
        'dsh-llm-opencode-go: local gateway listening at http://%s:%s (%s)',
        authority(config.gatewayHost),
        String(boundPort),
        isLoopbackBind(config.gatewayHost) ? 'this machine only' : 'reachable from its network',
      )
      if (!isLoopbackBind(config.gatewayHost)) {
        logger.warn?.(
          'dsh-llm-opencode-go: the local gateway is bound to %s; every caller needs the gateway token',
          config.gatewayHost,
        )
      }
      void describe().then((facts) => {
        if (facts.token?.configured !== true && state === 'listening') {
          logger.warn?.('dsh-llm-opencode-go: the local gateway has no token yet; calls are refused until one is generated')
        }
      })
    })
    // A body may be a large prompt; a response may be a long stream. The
    // deadline covers the former's read and the proxy's own watchdog covers
    // the latter, so the socket itself must not have a shorter timeout.
    server.requestTimeout = 300_000
    server.headersTimeout = 30_000
    server.timeout = 0
    try {
      server.listen({ host: config.gatewayHost, port: config.gatewayPort })
    } catch (error) {
      failure = { code: error?.code, message: error?.message ?? String(error) }
      state = 'error'
      logger.warn?.('dsh-llm-opencode-go: the local gateway could not start: %s', error?.message ?? String(error))
    }
    return status()
  }

  /** Stop listening and release the port. */
  async function stop() {
    stopped = true
    const target = server
    server = undefined
    listening = false
    state = 'disabled'
    if (target === undefined) return
    try {
      target.close()
    } catch {
      // A server that never bound has nothing to close.
    }
    try {
      target.closeAllConnections?.()
    } catch {
      // A socket that cannot be closed is already gone from this process's view.
    }
    await new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolve()
      }
      target.once('close', done)
      // `close` is not emitted for a server whose listen failed, and a socket
      // that ignores the close is not worth holding a plugin reload behind.
      const timer = setTimeout(done, 1_000)
      timer.unref?.()
    })
  }

  return { start, stop, status, describe, handle }
}
