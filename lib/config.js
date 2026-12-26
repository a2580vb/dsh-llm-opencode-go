/**
 * Plugin configuration: schema, defaults, and normalization.
 *
 * The raw Cordis row `config` is untrusted input. `resolveConfig()` turns it
 * into one frozen, fully-defaulted snapshot that the rest of the plugin reads,
 * so no downstream module has to repeat a default or defend against a
 * malformed field.
 *
 * @module dsh-llm-opencode-go/config
 */

import { isIP } from 'node:net'

/** Protocol identifiers this adapter can speak on the wire. */
export const PROTOCOLS = Object.freeze({
  RESPONSES: 'responses',
  CHAT: 'chat-completions',
  ANTHROPIC: 'anthropic',
})

/** Every protocol, in the order fallbacks are appended behind a model's preferred entry. */
export const PROTOCOL_LIST = Object.freeze([
  PROTOCOLS.RESPONSES,
  PROTOCOLS.CHAT,
  PROTOCOLS.ANTHROPIC,
])

export const DEFAULT_PROVIDER = 'opencode-go'
export const DEFAULT_BASE_URL = 'https://opencode.ai/inference/go/v1'
export const DEFAULT_API_KEY_ENV = 'OPENCODE_GO_API_KEY'
export const DEFAULT_USER_AGENT_PRODUCT = 'dsh-opencode-go'

/**
 * The local API gateway's defaults.
 *
 * It is off, and it binds the loopback authority when turned on: a gateway that
 * answers model calls is a listening surface, so the default is the one that
 * cannot be reached from another machine. The token reference is where a
 * verifier is kept; it is a credential reference, never the token itself.
 */
export const DEFAULT_GATEWAY_HOST = '127.0.0.1'
export const DEFAULT_GATEWAY_PORT = 8787
export const DEFAULT_GATEWAY_TOKEN_ENV = 'OPENCODE_GO_GATEWAY_TOKEN'

/** The largest accepted gateway request body, in bytes. */
export const DEFAULT_GATEWAY_MAX_BODY_BYTES = 32 * 1024 * 1024

/** The most model calls one gateway will have in flight at once. */
export const DEFAULT_GATEWAY_MAX_CONCURRENT = 8

/**
 * The unified base 0.2.x posted to, kept because it is still served and is the
 * one thing a reader has to change to get 0.2.x behaviour back.
 *
 * The service documents the per-API layout only, so this value is the escape
 * hatch rather than a second supported default: setting it explicitly selects
 * the unified layout and produces the same URLs every earlier version did.
 */
export const LEGACY_BASE_URL = 'https://opencode.ai/zen/go/v1'

/**
 * How a base reaches the three inference endpoints.
 *
 * `'split'` is the documented layout: the three protocols live under separate
 * `/openai` and `/anthropic` subtrees, so the base is a root rather than the
 * last path segment. `'unified'` appends each protocol's path to the base
 * itself, which is what every earlier version did and what any other host
 * gets.
 *
 * The layout is derived from the shape of `baseURL` instead of configured,
 * because the base already names the service: `opencode.ai` is the service's
 * own host, and on it only the two documented paths — `/inference/go` and
 * `/inference/go/v1` — are the per-API root. Everything else (the legacy
 * path, an http URL, a self-hosted gateway, a neighbouring path) keeps the
 * unified layout it had before. Deriving it this way leaves one source of
 * truth: there is no second field that could disagree with the base about
 * where a request goes.
 *
 * @param {string} baseURL - a resolved API root.
 * @returns {'split' | 'unified'} the layout its protocol paths are appended in.
 */
export function endpointLayout(baseURL) {
  let url
  try {
    url = new URL(String(baseURL))
  } catch {
    // An unparseable base is not the documented one. `apiRoot` rejects it
    // before this point, so the fallback exists to keep the function total.
    return 'unified'
  }
  if (url.protocol !== 'https:') return 'unified'
  if (url.hostname !== 'opencode.ai') return 'unified'
  const pathname = url.pathname.replace(/\/+$/, '')
  return pathname === '/inference/go' || pathname === '/inference/go/v1' ? 'split' : 'unified'
}

/**
 * The base one protocol's path is appended to.
 *
 * A pure function of the resolved base and the protocol: the endpoint is
 * derived while the request is being sent, from the same snapshot the request
 * was built from, so a configuration change reaches the next call without a
 * cache of derived URLs to invalidate.
 *
 * @param {string} baseURL - a resolved API root.
 * @param {string} protocol - one of `PROTOCOLS`.
 * @returns {string} the base to append that protocol's own path to.
 */
export function inferenceBase(baseURL, protocol) {
  if (endpointLayout(baseURL) !== 'split') return baseURL
  const root = String(baseURL).replace(/\/+$/, '').replace(/\/v1$/, '')
  return protocol === PROTOCOLS.ANTHROPIC ? `${root}/anthropic/v1` : `${root}/openai/v1`
}

/**
 * The body size above which a request asks for a connection of its own.
 *
 * A keep-alive socket reused from the previous call measured reliable up to a
 * few hundred kilobytes and unreliable past that, on a network path that resets
 * a large upload mid-body. `freshConnectionOnLargeBody` uses this boundary: one
 * handshake costs less than a failed attempt and its retry backoff.
 */
export const FRESH_CONNECTION_BYTES = 256 * 1024

/**
 * How much of each call the diagnostics log keeps.
 *
 * `failures` is the default because the question a log answers after the fact is
 * "why did that one call fail", and the transport reason exists only in a field
 * the harness never keeps. `off` exists for a deployment that would rather have
 * no file at all, and `all` for a latency question, where the successful calls
 * are the measurement. See `lib/diagnostics/log.js`.
 */
export const DIAGNOSTICS_LEVELS = Object.freeze(['off', 'failures', 'all'])

/**
 * The retry policy this route reports.
 *
 * The harness resolves an omitted policy to normal mode with five retries over
 * the transient codes, and the retry executor — not this adapter — performs the
 * re-runs. The default is declared here rather than left to the harness so the
 * plugin's behaviour does not depend on which harness default it lands on.
 *
 * A stream that ends before its terminal event is the same network class as a
 * transport failure, so `STREAM_CLOSED` is retryable too: a truncated answer is
 * not a wrong request. The failed attempt's content never enters the history,
 * so a re-run cannot duplicate what the reader has already seen.
 */
export const DEFAULT_RETRY_POLICY = Object.freeze({
  mode: 'normal',
  maxRetries: 5,
  retryableCodes: Object.freeze(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'STREAM_CLOSED', 'TIMEOUT', 'TRANSPORT']),
  initialDelayMs: 500,
  maxDelayMs: 10_000,
  jitterRatio: 0.1,
})

/**
 * The keys one `retryPolicy` value may carry, and nothing else.
 *
 * A page write states the whole policy so fields it does not edit keep their
 * values, while a hand-written row may state any subset. Both are normalized
 * over {@link DEFAULT_RETRY_POLICY}; an undeclared key is refused rather than
 * passed on, because this object is the policy the retry executor follows.
 */
export const RETRY_POLICY_FIELDS = Object.freeze([
  'mode',
  'maxRetries',
  'retryableCodes',
  'initialDelayMs',
  'maxDelayMs',
  'jitterRatio',
])

/**
 * The largest retry delay the harness's timer accepts, in milliseconds.
 *
 * This is its `MAX_TIMER_DELAY_MS` (2^31 - 1): a longer `setTimeout` overflows
 * and fires immediately, which is the opposite of a backoff. The harness
 * refuses a policy above this ceiling, so the same rule here means a
 * hand-written row and a page write fail before the retry executor ever sees a
 * policy it cannot schedule.
 */
const MAX_RETRY_DELAY_MS = 2_147_483_647

/**
 * Whether `value` is a plain object: `Object.prototype` or a null prototype.
 *
 * The row config and its `retryPolicy` are records whose keys are declared
 * fields. A Date, Map, or RegExp carries none of those keys, so treating one as
 * a record would silently resolve it to the defaults — accepting a policy
 * nobody wrote. A null prototype is included because it has no inherited
 * members either, which is what a lookup table hands over.
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * The policy a value resolves to, with absent keys taken from the defaults.
 *
 * Only declared, defined keys replace a default: an `undefined` value in a
 * JavaScript object means "not stated", not "clear this setting".
 */
function effectiveRetryPolicy(value) {
  const policy = { ...DEFAULT_RETRY_POLICY }
  for (const key of RETRY_POLICY_FIELDS) {
    if (value[key] !== undefined) policy[key] = value[key]
  }
  return policy
}

/**
 * Why one `retryPolicy` value cannot be used, or undefined when it can.
 *
 * The configuration page, the Config schema, and `resolveConfig` all call this
 * one function, because the same object reaches the adapter by two paths: a
 * page write and a hand-written row. A rule enforced on only one of them lets
 * the other persist a policy the retry executor cannot use.
 *
 * Delays are checked against the effective policy (the value over the
 * defaults), not only against the other submitted key: a partial policy
 * inherits the rest, so `{ initialDelayMs: 20000 }` would otherwise wait longer
 * than the default ceiling on its very first retry.
 *
 * @param {unknown} value - a candidate policy.
 * @returns {string | undefined} a message naming the field, or undefined.
 */
export function retryPolicyProblem(value) {
  if (!isPlainObject(value)) return 'retryPolicy must be an object'
  const unknown = Object.keys(value).filter((key) => !RETRY_POLICY_FIELDS.includes(key))
  if (unknown.length > 0) {
    return `retryPolicy carries ${unknown.join(', ')}, which the config does not declare (${RETRY_POLICY_FIELDS.join(', ')})`
  }
  if (value.mode !== undefined && value.mode !== 'normal') {
    return 'retryPolicy.mode must be "normal"'
  }
  if (value.retryableCodes !== undefined
    && (!Array.isArray(value.retryableCodes)
      || value.retryableCodes.some((code) => typeof code !== 'string' || code === ''))) {
    return 'retryPolicy.retryableCodes must be an array of error codes'
  }
  if (value.maxRetries !== undefined
    && (!Number.isInteger(value.maxRetries) || value.maxRetries < 0 || value.maxRetries > 20)) {
    return 'retryPolicy.maxRetries must be a whole number between 0 and 20'
  }
  for (const key of ['initialDelayMs', 'maxDelayMs']) {
    if (value[key] !== undefined
      && (!Number.isInteger(value[key]) || value[key] <= 0 || value[key] > MAX_RETRY_DELAY_MS)) {
      return `retryPolicy.${key} must be a positive whole number of milliseconds no greater than ${MAX_RETRY_DELAY_MS}`
    }
  }
  // The two delays are one setting: a first retry that waits longer than the
  // ceiling would have its backoff clamped from the very first attempt.
  const effective = effectiveRetryPolicy(value)
  if (effective.initialDelayMs > effective.maxDelayMs) {
    return 'retryPolicy.initialDelayMs cannot exceed retryPolicy.maxDelayMs'
  }
  if (value.jitterRatio !== undefined
    && (typeof value.jitterRatio !== 'number' || !(value.jitterRatio >= 0 && value.jitterRatio <= 1))) {
    return 'retryPolicy.jitterRatio must be a number between 0 and 1'
  }
  return undefined
}

/**
 * Normalize one `retryPolicy` value over the declared defaults.
 *
 * @param {unknown} value - the row's `retryPolicy`, possibly absent.
 * @returns {Readonly<object>} the frozen policy the adapter reports.
 * @throws {TypeError} naming the rule the value breaks.
 */
export function resolveRetryPolicy(value) {
  if (value === undefined || value === null) return DEFAULT_RETRY_POLICY
  const problem = retryPolicyProblem(value)
  if (problem !== undefined) throw new TypeError(`dsh-llm-opencode-go: ${problem}`)
  const policy = effectiveRetryPolicy(value)
  policy.retryableCodes = Object.freeze([...policy.retryableCodes])
  return Object.freeze(policy)
}

/**
 * This plugin's own version, reported in the `User-Agent`.
 *
 * It is a literal rather than a read of `package.json`, because the plugin is
 * loaded as a module and a manifest read would fail in a bundled deployment.
 * `tests/suites/release.test.mjs` fails if it drifts from the manifest.
 */
export const PLUGIN_VERSION = '0.4.0'

/**
 * Upstream error type OpenCode Go returns when a model exists but is not
 * reachable over the protocol the request used. Seeing it is how the adapter
 * learns a model's protocol without a hard-coded table.
 */
export const MODEL_PROTOCOL_UNSUPPORTED = 'ModelProtocolUnsupported'

/**
 * Identifiers the Go relay uses for its training-consent refusal.
 *
 * The relay serves a few models whose provider trains on request data, and it
 * gates them behind a **workspace** setting rather than a request field. Two
 * spellings reach this adapter: the current service answers `DataPolicyError`,
 * and deployments that put the refusal inside an upstream error body also carry
 * an `Account.TrainingNotAllowed` code. Both are recognized so the failure is
 * named once, in `error/mapping.js`, whichever spelling arrives.
 */
export const DATA_POLICY_ERROR = 'DataPolicyError'
export const TRAINING_NOT_ALLOWED = 'TrainingNotAllowed'

/**
 * The workspace setting that unblocks those models, as the console labels it.
 *
 * The plugin never changes it: whether prompts may train someone else's model is
 * the workspace owner's decision, not something an adapter may opt into on a
 * user's behalf. It only appears in the failure message, so the reader knows
 * exactly which switch is missing. See `model/capabilities.js`.
 */
export const TRAINING_CONSENT_SETTING = 'Allow paid endpoints that train on request data'

/** Where the console holds that setting, for the failure message. */
export const TRAINING_CONSENT_CONSOLE = 'https://opencode.ai/workspace'

/**
 * The Cordis config schema, in the Standard Schema shape.
 *
 * Cordis does not read a schema library object: it calls
 * `Config['~standard'].validate(raw)` and expects a synchronous
 * `{ value }` or `{ issues }` result. Implementing that interface directly is
 * what keeps this plugin free of a schema-library dependency — and therefore
 * installable into any DSH version.
 *
 * The schema is deliberately shape-only, and its `value` is the input unchanged.
 * Defaults belong in {@link resolveConfig}, which every code path goes through
 * anyway, so a second copy here could only ever disagree with it. Everything a
 * deployment can get wrong about a field is reported by name from that one
 * place.
 */
function standardSchema() {
  return {
    '~standard': {
      version: 1,
      vendor: 'dsh-llm-opencode-go',
      /** Validate the raw row config; see the note above about defaults. */
      validate(value) {
        const problems = checkShape(value)
        if (problems.length > 0) {
          return { issues: problems.map((problem) => ({ message: problem })) }
        }
        return { value }
      },
    },
  }
}

export const Config = standardSchema()

/** One accepted protocol name as a YAML-friendly list. */
function protocolNames() {
  return PROTOCOL_LIST.join(', ')
}

/**
 * Field-by-field shape checks, returning one human message per problem.
 *
 * Accepting `undefined` for every field is deliberate: the row config is
 * usually absent entirely, and a missing field means "use the default".
 */
function checkShape(value) {
  if (value === undefined || value === null) return []
  if (!isPlainObject(value)) {
    return [`config must be an object, received ${describe(value)}`]
  }
  const problems = []

  const isNonEmptyString = (field) => {
    const raw = value[field]
    if (raw === undefined || raw === null) return
    if (typeof raw !== 'string' || raw.trim() === '') problems.push(`${field} must be a non-empty string`)
  }
  const isPositiveNumber = (field) => {
    const raw = value[field]
    if (raw === undefined || raw === null) return
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed <= 0) problems.push(`${field} must be a positive number`)
  }
  const isBoolean = (field) => {
    const raw = value[field]
    if (raw === undefined || raw === null) return
    if (typeof raw !== 'boolean' && raw !== 'true' && raw !== 'false') {
      problems.push(`${field} must be a boolean`)
    }
  }
  const isObject = (field) => {
    const raw = value[field]
    if (raw === undefined || raw === null) return
    if (typeof raw !== 'object' || Array.isArray(raw)) problems.push(`${field} must be an object`)
  }
  const isArray = (field) => {
    const raw = value[field]
    if (raw === undefined || raw === null) return
    if (!Array.isArray(raw)) problems.push(`${field} must be an array`)
  }
  const inList = (field, allowed) => {
    const raw = value[field]
    if (raw === undefined || raw === null) return
    if (!allowed.includes(String(raw))) {
      problems.push(`${field} must be one of ${allowed.map((item) => `"${item}"`).join(', ')}`)
    }
  }

  for (const field of ['provider', 'baseURL', 'userAgentProduct', 'attribution', 'modelsCachePath', 'usagePath', 'diagnosticsPath', 'gatewayHost']) {
    isNonEmptyString(field)
  }
  isNonEmptyString('apiKeyEnv')
  isNonEmptyString('gatewayTokenEnv')
  for (const field of ['timeoutMs', 'streamIdleTimeoutMs', 'modelsCacheSeconds', 'subscriptionCacheSeconds', 'subscriptionMinIntervalSeconds', 'subscriptionMaxIntervalSeconds', 'defaultContextWindow', 'defaultMaxTokens', 'gatewayMaxBodyBytes', 'gatewayMaxConcurrent']) {
    isPositiveNumber(field)
  }
  for (const field of ['sendClientHeader', 'disableReasoningReplay', 'hideTrainingModels', 'freshConnectionOnLargeBody', 'showQuotaCapsule', 'showRetiredModels', 'gatewayEnabled', 'gatewayExposeVariants', 'gatewayRecordUsage']) isBoolean(field)
  for (const field of ['modelOverrides', 'protocolOverrides']) isObject(field)
  for (const field of ['models', 'reasoningEfforts', 'hiddenModels', 'modelVariants']) isArray(field)
  inList('modelSource', ['discover', 'config'])
  inList('diagnostics', DIAGNOSTICS_LEVELS)
  inList('defaultProtocol', PROTOCOL_LIST)
  inList('sessionHeader', ['session-id', 'uuid', 'off'])
  inList('sendImages', ['auto', 'always', 'off'])
  inList('healthCheck', ['off', 'startup'])
  inList('usageNumberFormat', ['compact', 'full'])

  // A few shapes the generic checks above cannot express.
  if (value.apiKeyEnv !== undefined && value.apiKeyEnv !== null
    && (typeof value.apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(value.apiKeyEnv).trim()))) {
    problems.push('apiKeyEnv must be a credential reference such as OPENCODE_GO_API_KEY')
  }
  if (value.gatewayHost !== undefined && value.gatewayHost !== null) {
    const host = String(value.gatewayHost).trim()
    if (host !== '' && isIP(host) === 0) {
      problems.push('gatewayHost must be a concrete IPv4 or IPv6 address')
    } else if (host !== '' && isUnspecifiedHost(host)) {
      problems.push('gatewayHost must name one interface, not 0.0.0.0 or ::')
    }
  }
  if (value.gatewayTokenEnv !== undefined && value.gatewayTokenEnv !== null
    && (typeof value.gatewayTokenEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(value.gatewayTokenEnv).trim()))) {
    problems.push('gatewayTokenEnv must be a credential reference such as OPENCODE_GO_GATEWAY_TOKEN')
  }
  if (value.gatewayPort !== undefined && value.gatewayPort !== null) {
    const port = Number(value.gatewayPort)
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      problems.push('gatewayPort must be a whole number between 0 and 65535')
    }
  }
  // A container is iterated only after it is known to be an array: the generic
  // `isArray` check above reports a wrong type, and walking the original value
  // here would turn that issue into the validator's own `not iterable` throw.
  if (Array.isArray(value.models)) {
    for (const entry of value.models) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        problems.push('every models entry must be an object')
        break
      }
      if (entry.id === undefined || entry.id === null || String(entry.id).trim() === '') {
        problems.push('every models entry needs an id')
        break
      }
    }
  }
  if (Array.isArray(value.hiddenModels)) {
    for (const entry of value.hiddenModels) {
      if (typeof entry !== 'string' || entry.trim() === '') {
        problems.push('every hiddenModels entry must be a non-empty model id')
        break
      }
    }
  }
  if (Array.isArray(value.modelVariants)) {
    for (const entry of value.modelVariants) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        problems.push('every modelVariants entry must be an object')
        break
      }
      if (entry.model === undefined || entry.model === null || String(entry.model).trim() === '') {
        problems.push('every modelVariants entry needs the model it varies')
        break
      }
      if (entry.name === undefined || entry.name === null || String(entry.name).trim() === '') {
        problems.push('every modelVariants entry needs a name')
        break
      }
    }
  }
  // `retryPolicy` is one object whose keys and cross-field values are rules,
  // so it is checked by the same function the page and the resolution use.
  if (value.retryPolicy !== undefined && value.retryPolicy !== null) {
    const problem = retryPolicyProblem(value.retryPolicy)
    if (problem !== undefined) problems.push(problem)
  }
  if (value.protocolOverrides !== undefined && value.protocolOverrides !== null
    && typeof value.protocolOverrides === 'object' && !Array.isArray(value.protocolOverrides)) {
    for (const [id, protocol] of Object.entries(value.protocolOverrides)) {
      if (normalizeProtocol(protocol) === undefined) {
        problems.push(`protocolOverrides["${id}"] must be one of ${protocolNames()}`)
      }
    }
  }
  return problems
}

/**
 * Normalize a protocol name, accepting the aliases deployments tend to write.
 *
 * Declared here rather than imported from the catalog so the row validator has
 * no dependency on the catalog, which imports this module.
 *
 * @param {unknown} value - a candidate protocol name.
 * @returns {string | undefined} the canonical name, or undefined when unknown.
 */
export function normalizeProtocol(value) {
  if (value === undefined || value === null) return undefined
  const text = String(value).trim().toLowerCase()
  if (text === '') return undefined
  if (PROTOCOL_LIST.includes(text)) return text
  if (text === 'chat' || text === 'openai' || text === 'openai-completions' || text === 'chat_completions') {
    return PROTOCOLS.CHAT
  }
  if (text === 'response' || text === 'openai-responses') return PROTOCOLS.RESPONSES
  if (text === 'messages' || text === 'anthropic-messages' || text === 'claude') return PROTOCOLS.ANTHROPIC
  return undefined
}

/** One request's own status name, used in diagnostics instead of a bare value. */
function describe(value) {
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function configError(field, value, expected) {
  return new TypeError(
    `dsh-llm-opencode-go: config field "${field}" ${describe(value)} is not ${expected}`,
  )
}

/**
 * Whether an IP literal names every interface rather than one.
 *
 * Node's `listen` accepts `0.0.0.0` and `::` as "all interfaces", which is the
 * one value a listening surface must not take by accident: it would put the
 * gateway on every network the machine joins. The wildcard spellings are
 * recognized here so the schema, the resolution, and the test suite agree.
 *
 * @param {string} host - a bare IPv4 or IPv6 literal.
 * @returns {boolean} true for the unspecified address, including mapped forms.
 */
export function isUnspecifiedHost(host) {
  if (host === '0.0.0.0' || host === '::') return true
  if (isIP(host) !== 6) return false
  const lower = String(host).toLowerCase()
  return lower === '0:0:0:0:0:0:0:0'
    || lower === '::0'
    || lower === '0::'
    || lower === '::0.0.0.0'
    || lower === '::ffff:0.0.0.0'
    || lower === '::ffff:0:0'
}

/**
 * A concrete bind address: one IPv4 or IPv6 literal, never the wildcard.
 *
 * `localhost` is deliberately rejected rather than resolved: resolution can
 * change with the host's resolver, and a server bound to a literal is the one
 * whose reach a reader can state. The default is loopback, so an operator who
 * wants this machine only does not have to name an address at all.
 *
 * @param {object} config - the raw row config.
 * @param {string} field - the field to read.
 * @param {string} fallback - the address when the field is absent.
 * @returns {string} the address to bind.
 */
function bindHost(config, field, fallback) {
  const raw = config[field]
  const text = raw === undefined || raw === null || String(raw).trim() === ''
    ? fallback
    : String(raw).trim()
  if (isIP(text) === 0) {
    throw configError(field, raw, 'a concrete IPv4 or IPv6 address')
  }
  if (isUnspecifiedHost(text)) {
    throw configError(field, raw, 'one interface address, not 0.0.0.0 or ::')
  }
  return text
}

/**
 * A TCP port, which is a whole number in the protocol's range.
 *
 * @param {object} config - the raw row config.
 * @param {string} field - the field to read.
 * @param {number} fallback - the port when the field is absent.
 * @returns {number} the port to bind.
 */
function portNumber(config, field, fallback) {
  const raw = config[field]
  if (raw === undefined || raw === null) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw configError(field, raw, 'a whole number between 0 and 65535')
  }
  return value
}

/**
 * A positive whole number, with an optional inclusive ceiling.
 *
 * Used for the gateway's byte and concurrency budgets: a fractional or
 * non-positive budget is not a smaller budget, it is a setting that cannot be
 * applied, and a ceiling keeps `maxConnections` and the in-flight table within
 * what one process can actually track.
 *
 * @param {object} config - the raw row config.
 * @param {string} field - the field to read.
 * @param {number} fallback - the value when the field is absent.
 * @param {number} [max] - the largest accepted value.
 * @returns {number} the budget.
 */
function positiveInteger(config, field, fallback, max = Number.MAX_SAFE_INTEGER) {
  const raw = config[field]
  if (raw === undefined || raw === null) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw configError(field, raw, `a whole number between 1 and ${String(max)}`)
  }
  return value
}

/** A non-negative finite number, or the fallback when the field is unusable. */
function positiveNumber(config, field, fallback) {
  const raw = config[field]
  if (raw === undefined || raw === null) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) throw configError(field, raw, 'a positive number')
  return value
}

/** One of `allowed`, else `fallback` when absent; anything else is a mistake. */
function oneOf(config, field, allowed, fallback) {
  const raw = config[field]
  if (raw === undefined || raw === null) return fallback
  const value = String(raw)
  if (!allowed.includes(value)) {
    throw configError(field, raw, `one of ${allowed.map((item) => `"${item}"`).join(', ')}`)
  }
  return value
}

function boolean(config, field, fallback) {
  const raw = config[field]
  if (raw === undefined || raw === null) return fallback
  if (typeof raw === 'boolean') return raw
  if (raw === 'true') return true
  if (raw === 'false') return false
  throw configError(field, raw, 'a boolean')
}

/**
 * A URL usable as an API root: HTTP(S), no embedded credentials, and no query
 * or fragment, because this adapter appends paths to it.
 */
function apiRoot(config, field, fallback) {
  const raw = config[field]
  const text = raw === undefined || raw === null || String(raw).trim() === ''
    ? fallback
    : String(raw).trim()
  let url
  try {
    url = new URL(text)
  } catch {
    throw configError(field, raw, 'an absolute http(s) URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw configError(field, raw, 'an http(s) URL')
  }
  if (url.username !== '' || url.password !== '') {
    throw configError(field, raw, 'a URL without embedded credentials')
  }
  if (url.search !== '' || url.hash !== '') {
    throw configError(field, raw, 'a URL without a query or fragment')
  }
  // Trailing slashes never change the appended path, so drop them once here.
  return url.toString().replace(/\/+$/, '')
}

/** A credential reference: the POSIX-shell identifier the seam can resolve. */
function credentialRefName(config, field, fallback) {
  const raw = config[field]
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const value = String(raw).trim()
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw configError(field, raw, 'a credential reference such as OPENCODE_GO_API_KEY')
  }
  return value
}

/**
 * A `User-Agent` product token: `name` or `name/version`, with no whitespace.
 *
 * The whole value is validated rather than only its first word, because this
 * plugin's own request identity is the point of the field — a token that broke
 * the header's grammar would silently change what OpenCode sees.
 */
function productToken(config, field, fallback) {
  const raw = config[field]
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const value = String(raw).trim()
  if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?$/.test(value)) {
    throw configError(field, raw, 'a product token such as "dsh-opencode-go" or "deepseek-harness/0.2.0"')
  }
  return value
}

function effortList(config) {
  const raw = config.reasoningEfforts
  if (raw === undefined || raw === null) {
    return Object.freeze(['minimal', 'low', 'medium', 'high', 'max'])
  }
  if (!Array.isArray(raw)) throw configError('reasoningEfforts', raw, 'an array of level names')
  const seen = new Set()
  const levels = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw configError('reasoningEfforts', raw, 'an array of non-empty strings')
    }
    const level = item.trim()
    if (!seen.has(level)) {
      seen.add(level)
      levels.push(level)
    }
  }
  return Object.freeze(levels)
}

/** A model id as `modelVariants` writes it: no whitespace, and no `@`. */
const VARIANT_BASE_ID = /^[^\s@]+$/

/**
 * A variant name: the half that becomes part of a model id (`model@name`).
 *
 * The grammar is deliberately narrower than "any string": a variant id is
 * handed to the model selector, written into a session, and typed by hand in a
 * `provider/model` field, so it has to survive all three.
 */
const VARIANT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * The variant presets this deployment declares.
 *
 * A variant is one model's settings under a name — a protocol to lead with, a
 * default thinking level, a context window, an output cap — exposed as its own
 * catalog entry (`<model>@<name>`), so choosing between them is the same
 * gesture as choosing between models. Nothing here reaches the wire by itself:
 * the variant only changes what the base record advertises and which protocol
 * the request opens with.
 *
 * Two mistakes are refused rather than absorbed, because both would otherwise
 * fail silently at the far end of a call: an unusable name (it is an id), and
 * the same `model@name` declared twice (one would win at random).
 */
function variantList(config) {
  const raw = config.modelVariants
  if (raw === undefined || raw === null) return Object.freeze([])
  if (!Array.isArray(raw)) throw configError('modelVariants', raw, 'an array of variant entries')
  const seen = new Set()
  const variants = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw configError('modelVariants', raw, 'an array of objects naming a model and a variant')
    }
    const model = optionalString(entry, 'model')
    const name = optionalString(entry, 'name')
    if (model === undefined || !VARIANT_BASE_ID.test(model)) {
      throw new TypeError(
        `dsh-llm-opencode-go: modelVariants entry ${describe(entry)} needs a "model" it varies:`
        + ' a model id with no whitespace and no "@"',
      )
    }
    if (name === undefined || !VARIANT_NAME.test(name)) {
      throw new TypeError(`dsh-llm-opencode-go: modelVariants "${model}" needs a "name" matching ${String(VARIANT_NAME)}`)
    }
    const id = `${model}@${name}`
    if (seen.has(id)) {
      throw new TypeError(`dsh-llm-opencode-go: modelVariants declares "${id}" twice; a variant id must be unique`)
    }
    seen.add(id)
    const protocol = entry.protocol === undefined || entry.protocol === null
      ? undefined
      : (() => {
        const normalized = normalizeProtocol(entry.protocol)
        if (normalized === undefined) {
          throw new TypeError(
            `dsh-llm-opencode-go: modelVariants "${id}" protocol ${describe(entry.protocol)}`
            + ` is not a protocol (${protocolNames()})`,
          )
        }
        return normalized
      })()
    const label = optionalString(entry, 'label')
    const effort = optionalString(entry, 'effort')
    const contextWindow = optionalCapacity(entry, 'contextWindow', id)
    const maxTokens = optionalCapacity(entry, 'maxTokens', id)
    variants.push(Object.freeze({
      model,
      name,
      ...(label === undefined ? {} : { label }),
      ...(protocol === undefined ? {} : { protocol }),
      ...(effort === undefined ? {} : { effort }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    }))
  }
  return Object.freeze(variants)
}

/** A trimmed non-empty string field, or undefined when absent. */
function optionalString(entry, field) {
  const raw = entry[field]
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined
  return String(raw).trim()
}

/** A positive integer capacity field, or undefined when absent. */
function optionalCapacity(entry, field, id) {
  const raw = entry[field]
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`dsh-llm-opencode-go: modelVariants "${id}" ${field} ${describe(raw)} is not a positive integer`)
  }
  return value
}

/**
 * The model ids this deployment keeps out of the listing.
 *
 * Ids are normalized the way the catalog keys them (trimmed, deduplicated), so
 * a value a person typed on the configuration page matches the record it names.
 * An id the catalog has never heard of is kept rather than dropped: the service
 * lists new models without asking this plugin, and a hidden entry for one of
 * them should start working the moment it appears.
 */
function hiddenModelList(config) {
  const raw = config.hiddenModels
  if (raw === undefined || raw === null) return Object.freeze([])
  if (!Array.isArray(raw)) throw configError('hiddenModels', raw, 'an array of model ids')
  const seen = new Set()
  const ids = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw configError('hiddenModels', raw, 'an array of non-empty model ids')
    }
    const id = item.trim()
    if (!seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  return Object.freeze(ids)
}

/**
 * Resolve the raw row config into the one snapshot every other module reads.
 *
 * @param {unknown} raw - the Cordis row `config`, possibly undefined.
 * @returns {Readonly<object>} a frozen, fully-defaulted configuration snapshot.
 * @throws {TypeError} naming the field and the expected shape.
 */
export function resolveConfig(raw) {
  const config = raw === undefined || raw === null ? {} : raw
  if (!isPlainObject(config)) {
    throw new TypeError(`dsh-llm-opencode-go: config must be an object, received ${describe(raw)}`)
  }

  const userAgentProduct = productToken(config, 'userAgentProduct', DEFAULT_USER_AGENT_PRODUCT)
  const attribution = productToken(config, 'attribution', undefined)

  // How the page paces its own subscription checks. The quota moves only when a
  // call is made, so a page on a fixed timer would spend round trips on an answer
  // that has not changed; the two intervals bound the two ways that can go wrong
  // — checking too often while a session is working, and letting a quiet answer
  // go stale while something else spends the plan. See `createSubscriptionStore`
  // in `lib/client.js` for the schedule itself.
  const subscriptionMinIntervalSeconds = positiveNumber(config, 'subscriptionMinIntervalSeconds', 30)
  // A ceiling under the floor is a schedule with no interval that satisfies both,
  // and the ceiling is the one that has to hold: an answer left stale for longer
  // than the reader asked is the failure it exists to prevent, while the extra
  // check costs one round trip to a route on this machine.
  const subscriptionMaxIntervalSeconds = Math.max(
    subscriptionMinIntervalSeconds,
    positiveNumber(config, 'subscriptionMaxIntervalSeconds', 1_800),
  )

  const snapshot = {
    provider: (() => {
      const rawProvider = config.provider
      const value = rawProvider === undefined || rawProvider === null || String(rawProvider).trim() === ''
        ? DEFAULT_PROVIDER
        : String(rawProvider).trim()
      if (!/^[a-z0-9][a-z0-9._-]*$/i.test(value)) {
        throw configError('provider', rawProvider, 'a provider route name')
      }
      return value
    })(),
    apiKeyEnv: credentialRefName(config, 'apiKeyEnv', DEFAULT_API_KEY_ENV),
    baseURL: apiRoot(config, 'baseURL', DEFAULT_BASE_URL),
    userAgentProduct,
    attribution,
    /** The resolved `User-Agent`, computed once so every request agrees. */
    userAgent: userAgentValue({ userAgentProduct, attribution }),
    timeoutMs: positiveNumber(config, 'timeoutMs', 600_000),
    streamIdleTimeoutMs: positiveNumber(config, 'streamIdleTimeoutMs', 300_000),
    modelSource: oneOf(config, 'modelSource', ['discover', 'config'], 'discover'),
    modelsCacheSeconds: positiveNumber(config, 'modelsCacheSeconds', 21_600),
    // The subscription's quota moves only when a request is made, and reading
    // it costs a round trip, so the page reuses an answer inside this window
    // and forces a fresh one when the reader asks.
    subscriptionCacheSeconds: positiveNumber(config, 'subscriptionCacheSeconds', 60),
    subscriptionMinIntervalSeconds,
    subscriptionMaxIntervalSeconds,
    modelsCachePath: (() => {
      const rawPath = config.modelsCachePath
      if (rawPath === undefined || rawPath === null || String(rawPath).trim() === '') return undefined
      return String(rawPath).trim()
    })(),
    usagePath: (() => {
      const rawPath = config.usagePath
      if (rawPath === undefined || rawPath === null || String(rawPath).trim() === '') return undefined
      return String(rawPath).trim()
    })(),
    // Display units are the useful default for large token counts; the full
    // figures remain available per cell and as a persisted alternative.
    usageNumberFormat: oneOf(config, 'usageNumberFormat', ['compact', 'full'], 'compact'),
    // A display preference of the web client: its configuration page writes
    // this and the sidebar capsule reads it. The adapter never consults it. It
    // ships on, because hiding the quota is the exception an operator opts
    // into, not the state a fresh install should start in.
    showQuotaCapsule: boolean(config, 'showQuotaCapsule', true),
    // Another display preference of the configuration page: rows for models the
    // service no longer serves stay in the catalog and stay resolvable, but the
    // page may keep them out of the list it renders. The adapter never consults
    // this either. It ships on, so the history a reader already had stays
    // visible until they choose otherwise.
    showRetiredModels: boolean(config, 'showRetiredModels', true),
    // The local API gateway: a listener this plugin owns, for programs on this
    // machine that speak one of the three wire protocols. Off by default, and
    // loopback by default even when on: a model endpoint is a listening
    // surface, and the safe default is the one no other machine can reach.
    gatewayEnabled: boolean(config, 'gatewayEnabled', false),
    gatewayHost: bindHost(config, 'gatewayHost', DEFAULT_GATEWAY_HOST),
    gatewayPort: portNumber(config, 'gatewayPort', DEFAULT_GATEWAY_PORT),
    // A credential reference whose stored value is a verifier (`sha256:…`), not
    // the token. The generated token is shown once and never written here.
    gatewayTokenEnv: credentialRefName(config, 'gatewayTokenEnv', DEFAULT_GATEWAY_TOKEN_ENV),
    gatewayMaxBodyBytes: positiveInteger(
      config,
      'gatewayMaxBodyBytes',
      DEFAULT_GATEWAY_MAX_BODY_BYTES,
      512 * 1024 * 1024,
    ),
    gatewayMaxConcurrent: positiveInteger(
      config,
      'gatewayMaxConcurrent',
      DEFAULT_GATEWAY_MAX_CONCURRENT,
      64,
    ),
    // A variant is a second entry in the gateway's model list, not a different
    // wire protocol: the client's path still chooses the protocol.
    gatewayExposeVariants: boolean(config, 'gatewayExposeVariants', true),
    // The local counters are this route's own report, and a gateway call spends
    // the same subscription. Recording them is the default; a deployment that
    // would rather not pay the stream-parse cost can turn it off.
    gatewayRecordUsage: boolean(config, 'gatewayRecordUsage', true),
    // What a failed call leaves behind for the next person to read. Recorded
    // rather than printed on purpose: the harness keeps the code and the
    // sentence, and the reason under them — a reset connection, a connect
    // deadline — exists only in the thrown value. See `diagnostics/log.js`.
    diagnostics: oneOf(config, 'diagnostics', DIAGNOSTICS_LEVELS, 'failures'),
    diagnosticsPath: (() => {
      const rawPath = config.diagnosticsPath
      if (rawPath === undefined || rawPath === null || String(rawPath).trim() === '') return undefined
      return String(rawPath).trim()
    })(),
    models: frozenCopy(Array.isArray(config.models) ? config.models : (() => {
      if (config.models === undefined || config.models === null) return []
      throw configError('models', config.models, 'an array of model entries')
    })()),
    modelOverrides: frozenCopy(plainObject(config, 'modelOverrides')),
    protocolOverrides: frozenCopy(plainObject(config, 'protocolOverrides')),
    defaultProtocol: oneOf(config, 'defaultProtocol', PROTOCOL_LIST, PROTOCOLS.CHAT),
    defaultContextWindow: positiveNumber(config, 'defaultContextWindow', 262_144),
    defaultMaxTokens: positiveNumber(config, 'defaultMaxTokens', 32_768),
    reasoningEfforts: effortList(config),
    sessionHeader: oneOf(config, 'sessionHeader', ['session-id', 'uuid', 'off'], 'session-id'),
    sendClientHeader: boolean(config, 'sendClientHeader', true),
    // Off by default: the handshake is paid on every large call whether or not
    // the network path needs it, and only some paths reset a reused upload.
    freshConnectionOnLargeBody: boolean(config, 'freshConnectionOnLargeBody', false),
    sendImages: oneOf(config, 'sendImages', ['auto', 'always', 'off'], 'auto'),
    disableReasoningReplay: boolean(config, 'disableReasoningReplay', false),
    hideTrainingModels: boolean(config, 'hideTrainingModels', false),
    hiddenModels: hiddenModelList(config),
    modelVariants: variantList(config),
    healthCheck: oneOf(config, 'healthCheck', ['off', 'startup'], 'off'),
    retryPolicy: resolveRetryPolicy(config.retryPolicy),
  }

  return Object.freeze(snapshot)
}

function plainObject(config, field) {
  const raw = config[field]
  if (raw === undefined || raw === null) return Object.freeze({})
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw configError(field, raw, 'an object')
  }
  return Object.freeze({ ...raw })
}

/**
 * Freeze a JSON-shaped value through every nested array and plain object.
 *
 * `Object.freeze` alone is shallow, and a snapshot whose `models` entries or
 * override objects can still be edited is not the read-only snapshot callers are
 * promised. The clone comes first so freezing the snapshot cannot freeze the
 * caller's row.
 *
 * @param {unknown} value - the value to copy and freeze.
 * @returns {unknown} the deep-frozen copy.
 */
function frozenCopy(value) {
  return deepFreeze(structuredClone(value))
}

/** Recursively freeze a value; `seen` keeps a cyclic value from recursing. */
function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const key of Object.keys(value)) deepFreeze(value[key], seen)
  return Object.freeze(value)
}

/**
 * The `User-Agent` this plugin sends.
 *
 * OpenCode asks a client to identify itself rather than shipping a generic SDK
 * name, so the plugin's own product token leads. A deployment that also wants
 * to name the harness sets `attribution` to its product token, which is
 * appended: `User-Agent` is a space-separated product list, so both identities
 * stay truthful and neither replaces the other.
 *
 * @param {object} config - at least `userAgentProduct` and `attribution`.
 * @returns {string} the header value.
 */
export function userAgentValue(config) {
  const own = `${config.userAgentProduct}/${PLUGIN_VERSION}`
  return config.attribution === undefined ? own : `${own} ${config.attribution}`
}
