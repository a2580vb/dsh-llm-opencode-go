/**
 * dsh-llm-opencode-go — an OpenCode Go provider adapter for DeepSeek Harness.
 *
 * Registers one provider route whose models live at the OpenCode Go API root
 * (`https://opencode.ai/inference/go/v1` unless configured, and each protocol's
 * endpoint is derived from that root) and implements the harness LLM adapter
 * contract:
 *
 *   - `listModels`   answers from the discovered catalog (`model/cache.js`).
 *   - `resolveModel` answers capability metadata, including which protocols the
 *     model actually serves.
 *   - `stream`       builds the request for the model's protocol, sends it with
 *     the identity headers OpenCode asks for, and translates the SSE response
 *     into harness `StreamChunk` values.
 *
 * Two design decisions are worth stating up front, because both are load-bearing.
 *
 * **Protocol selection is per model.** OpenCode Go serves three wire protocols;
 * the service's own catalogue names a preferred entry per model, and a record
 * keeps that entry first with the other protocols behind it. A request refused
 * with `400 ModelProtocolUnsupported` retries the next entry, so a preference
 * the catalog was wrong about costs an attempt, not a call. The default order
 * ships in `model/catalog.js`; discovery refines it from `GET /models`.
 *
 * **This adapter imports no harness package.** The harness identifies an
 * adapter's models, streams, and failures by their shape — `registerAdapter`
 * reads methods off the object, and adapter failures are normalized from own
 * `code`/`failure` data properties rather than by class identity. Depending on
 * a specific `@deepseek-ai/dsh-llm` version would therefore buy nothing and
 * cost installability, so the plugin defines the shapes itself. See
 * `error/errors.js`.
 *
 * @module dsh-llm-opencode-go
 */

import { existsSync } from 'node:fs'

import {
  DEFAULT_BASE_URL,
  FRESH_CONNECTION_BYTES,
  LEGACY_BASE_URL,
  PLUGIN_VERSION,
  PROTOCOLS,
  PROTOCOL_LIST,
  TRAINING_CONSENT_SETTING,
  Config as ConfigSchema,
  endpointLayout,
  inferenceBase,
  resolveConfig,
} from './config.js'
import { PLUGIN_IDENTITY, LlmError } from './error/errors.js'
import {
  CODES,
  abortedError,
  malformed,
  providerErrorKind,
  redactFailure,
  redactValue,
  refusedRequestError,
  requestIdFromHeaders,
  transportError,
} from './error/mapping.js'
import { ModelCache, cachePath } from './model/cache.js'
import { InstallState } from './notice/install.js'
import { createUpgradeNotice } from './notice/upgrade.js'
import { SubscriptionReader } from './usage/subscription.js'
import { UsageStore } from './usage/store.js'
import { DiagnosticsLog, causeChain } from './diagnostics/log.js'
import {
  catalogModelInfo,
  modalityNote,
  resolvedInputModalities,
  supportsImages,
  trainingConsentNote,
  variantOfNote,
} from './model/capabilities.js'
import {
  buildCatalog,
  hiddenReason,
  preferredProtocol,
  requiresReasoningReplay,
  unmatchedVariantModels,
  wireModelId,
} from './model/catalog.js'
import { capabilityFor } from './model/limits.js'
import { ImageResolver, anthropicSourceFactory, dataUrlFactory, requestImageTarget } from './model/images.js'
import * as anthropic from './protocol/anthropic-messages.js'
import * as chat from './protocol/chat-completions.js'
import * as responses from './protocol/responses.js'
import { SESSION_HEADER, createSessionState, identityHeaders } from './session/headers.js'
import { advertisedEfforts } from './transform/reasoning.js'
import { UI_ROUTE_PREFIX, createBridge } from './ui/bridge.js'
import { createGateway } from './gateway/index.js'
import { describeGatewayToken } from './gateway/token-status.js'

/** Every protocol module, keyed by the protocol name requests select with. */
const TRANSPORTS = Object.freeze({
  [PROTOCOLS.CHAT]: chat,
  [PROTOCOLS.RESPONSES]: responses,
  [PROTOCOLS.ANTHROPIC]: anthropic,
})

/**
 * The adapter registered on one provider route.
 *
 * Every fact it reads is a thunk over the live plugin configuration, so a
 * configuration edit reaches the next request with no restart, while a request
 * already in flight keeps the facts it started with.
 *
 * The class deliberately does not extend `LlmAdapter`: see the module comment.
 * It implements the same method set, including the optional ones, so a
 * deployment that expects an `LlmAdapter` instance finds the same surface.
 */
export class OpenCodeGoAdapter {
  /**
   * @param {object} deps - injected collaborators.
   * @param {() => object} deps.options - the current resolved configuration.
   * @param {() => Promise<string>} deps.resolveApiKey - per-request credential.
   * @param {ModelCache} deps.cache - the model cache.
   * @param {() => object | undefined} deps.attachments - the mounted attachment seam.
   * @param {object} [deps.usage] - the counters, told about every finished call.
   * @param {object} [deps.subscription] - the quota reader, told that a call was made.
   * @param {object} [deps.diagnostics] - the per-attempt log of `diagnostics/log.js`.
   * @param {object} deps.logger - a Cordis-style logger.
   * @param {typeof fetch} [deps.fetch] - the fetch implementation, for tests.
   */
  constructor(deps) {
    this.deps = deps
    this.sessionState = createSessionState()
    /** Last-assembled catalog, reused across metadata queries. */
    this.catalog = new Map()
    this.catalogReady = false
  }

  /**
   * Describe the route for a provider selector.
   *
   * @param {string} provider - the registered route.
   * @returns {{id: string, name: string}} display metadata whose id equals the route.
   */
  providerInfo(provider) {
    return { id: provider, name: 'OpenCode Go' }
  }

  /**
   * The retry policy this route owns.
   *
   * The retry executor, not this adapter, re-runs a failed request, so this only
   * reports what the deployment configured.
   *
   * @param {string} _provider - the registered route.
   * @returns {object | undefined} a resolved policy, or undefined for the defaults.
   */
  providerRetryPolicy(_provider) {
    return this.deps.options().retryPolicy
  }

  /**
   * This route declares no image pricing.
   *
   * @returns {undefined} always undefined; the token meter uses its own estimate.
   */
  imageRequestPricing() {
    return undefined
  }

  /**
   * The request-image target this route hands the attachment seam.
   *
   * The runtime asks the registered adapter for this per exact provider/model
   * pair, for images a consumer projects outside a model request — a Computer
   * Use screenshot, for one. Answering with the same target a request built
   * here would use keeps both paths under one cap; a missing method is not a
   * default the runtime can fall back to, it is a thrown call.
   *
   * @param {string} _provider - the registered route.
   * @param {string} _model - the exact model id.
   * @param {object} image - the image attachment reference.
   * @returns {object} capped dimensions and the encoded-byte budgets.
   */
  imageRequestTarget(_provider, _model, image) {
    return requestImageTarget(image)
  }

  /**
   * Discover the models this route advertises.
   *
   * Three things remove a model from the listing, all through `hiddenReason`:
   * `hiddenModels` is this deployment's own menu choice, `retired` keeps a model
   * the service no longer serves out of the picker (the row stays for sessions
   * that still name it), and `hideTrainingModels` drops the workspace-gated
   * models when a deployment cannot enable the setting that unblocks them. All
   * are listing decisions only: the models stay resolvable and callable, so a
   * session already using one keeps working.
   *
   * @param {string} provider - the registered route.
   * @param {AbortSignal} [signal] - cancellation before any catalog read.
   * @returns {Promise<readonly object[]>} catalog entries in adapter-preferred order.
   */
  async listModels(provider, signal) {
    assertCallerNotAborted(signal)
    await this.#ensureCatalog()
    assertCallerNotAborted(signal)
    const config = this.deps.options()
    const records = [...this.catalog.values()]
    const listed = records.filter((record) => hiddenReason(record, config) === undefined)
    return listed.map((record) => catalogModelInfo(provider, record, {
      imageRoute: this.#imageRoute(),
      imageMode: config.sendImages,
    }))
  }

  /**
   * Re-read the service's model list and rebuild the catalog around it.
   *
   * The configuration page calls this, so it reports what a person asked for —
   * what changed — rather than merely succeeding. `added` and `removed` are
   * measured over the catalog, not over the raw discovery answer: a model the
   * service drops but the built-in catalog also knows stays offered, and saying
   * otherwise would describe a listing change that did not happen.
   *
   * A failure is reported with the catalog left exactly as it was: a page that
   * asked for fresher facts must not be the reason a working deployment loses
   * its models.
   *
   * @returns {Promise<object>} the refresh outcome, with the new catalog.
   */
  async refreshCatalog() {
    await this.#ensureCatalog()
    const config = this.deps.options()
    if (config.modelSource !== 'discover') {
      return {
        ok: false,
        reason: 'not-discovering',
        catalog: await this.catalogSnapshot(),
      }
    }
    const before = new Set(this.catalog.keys())
    let rows
    try {
      rows = await this.deps.cache.fetchNow()
    } catch (error) {
      this.deps.logger?.warn?.(
        'dsh-llm-opencode-go: refreshing the model list failed: %s',
        error?.message ?? String(error),
      )
      return {
        ok: false,
        reason: 'discovery-failed',
        message: error?.message ?? String(error),
        catalog: await this.catalogSnapshot(),
      }
    }
    this.catalog = buildCatalog(config, rows)
    this.catalogReady = true
    const added = [...this.catalog.keys()].filter((id) => !before.has(id)).sort()
    const removed = [...before].filter((id) => !this.catalog.has(id)).sort()
    this.deps.logger?.info?.(
      'dsh-llm-opencode-go: model list refreshed — %d models, %d new, %d gone',
      this.catalog.size,
      added.length,
      removed.length,
    )
    return {
      ok: true,
      fetchedAt: this.deps.cache.fetchedAt ?? null,
      discovered: rows.length,
      added,
      removed,
      catalog: await this.catalogSnapshot(),
    }
  }

  /**
   * The whole catalog, listed or not, with the reason each hidden model is
   * hidden.
   *
   * This is what the configuration page renders: a listing that showed only
   * what is currently listed could not offer a way back. Nothing here reaches
   * the wire, and every field is a fact the catalog already holds.
   *
   * @returns {Promise<object>} the catalog snapshot the page renders.
   */
  async catalogSnapshot() {
    await this.#ensureCatalog()
    const config = this.deps.options()
    const imageRoute = this.#imageRoute()
    const models = []
    const counts = { total: 0, listed: 0, hidden: 0, hiddenByTraining: 0, retired: 0, variants: 0 }
    for (const record of this.catalog.values()) {
      const reason = hiddenReason(record, config)
      const info = catalogModelInfo(config.provider, record, { imageRoute, imageMode: config.sendImages })
      counts.total += 1
      if (reason === undefined) counts.listed += 1
      else if (reason === 'configured') counts.hidden += 1
      else if (reason === 'retired') counts.retired += 1
      else counts.hiddenByTraining += 1
      if (record.variantOf !== undefined) counts.variants += 1
      models.push({
        id: record.id,
        name: info.name,
        hidden: reason !== undefined,
        hiddenReason: reason ?? null,
        retired: record.retired === true,
        replacement: record.replacement ?? null,
        trainingGated: record.trainingConsent === true,
        protocols: [...(record.protocols ?? [])],
        contextWindow: info.contextWindow ?? null,
        maxTokens: info.maxTokens ?? null,
        reasoning: record.reasoning === true,
        inputModalities: [...(info.inputModalities ?? [])],
        defaultEffort: record.defaultEffort ?? null,
        efforts: [...(record.reasoningEfforts ?? [])],
        variant: record.variantOf === undefined
          ? null
          : {
            of: record.variantOf,
            name: record.variantName,
            label: record.name,
            offered: this.catalog.has(record.variantOf),
          },
      })
    }
    models.sort((left, right) => left.id.localeCompare(right.id))
    return {
      source: config.modelSource,
      fetchedAt: this.deps.cache.fetchedAt ?? null,
      counts,
      models,
      hidden: [...config.hiddenModels],
      variants: config.modelVariants.map((variant) => ({ ...variant })),
      variantsWithoutModel: unmatchedVariantModels(this.catalog, config),
    }
  }

  /**
   * Resolve a credential once, for the startup health check.
   *
   * This is a step of its own rather than a side effect of listing models: a
   * configured or cached catalog resolves without touching the credential seam,
   * so discovery alone cannot prove that a usable key exists. The resolved
   * value is never returned — the caller only learns whether it resolved.
   *
   * @returns {Promise<void>} resolves when a usable credential is available.
   */
  async checkCredential() {
    await this.deps.resolveApiKey()
  }

  /**
   * Where the catalog this adapter serves came from.
   *
   * `service` means a live `GET /models` in this process; `cache` a file
   * restored from disk, whose rows still carry their provenance marker;
   * `config` the explicit model list, which never reads the service; and
   * `builtin` the measured fallback, what remains when discovery answers
   * nothing. The startup health check reports this so a warm cache is never
   * described as a service read.
   *
   * @returns {'service' | 'cache' | 'config' | 'builtin'} the catalog's source.
   */
  catalogSource() {
    const config = this.deps.options()
    if (config.modelSource === 'config') return 'config'
    const entry = this.deps.cache?.entry
    if (entry === undefined) return 'builtin'
    return Array.isArray(entry.rows) && entry.rows.some((row) => row?.fromDisk === true)
      ? 'cache'
      : 'service'
  }

  /**
   * Resolve one exact model's metadata.
   *
   * @param {string} provider - the registered route.
   * @param {string} model - the exact model id a request names.
   * @param {AbortSignal} [signal] - cancellation for the catalog lookup.
   * @returns {Promise<object>} resolved model metadata.
   */
  async resolveModel(provider, model, signal) {
    const record = await this.#record(model, signal)
    return this.#resolved(provider, record)
  }

  /**
   * Bind one model's metadata and its dispatch to a single adapter generation.
   *
   * @param {string} provider - the registered route.
   * @param {string} model - the exact model id.
   * @param {AbortSignal} [signal] - cancellation for the catalog lookup.
   * @returns {Promise<{model: object, stream: (options: object) => AsyncIterable<object>}>} the prepared call.
   */
  async prepareCall(provider, model, signal) {
    const config = this.deps.options()
    const record = await this.#record(model, signal)
    // The generation is bound here: a settings change between preparation and
    // dispatch must not combine one catalog's capabilities with another's.
    return {
      model: this.#resolved(provider, record),
      stream: (options) => this.#generate(options, config, record),
    }
  }

  /**
   * Stream one model call.
   *
   * @param {object} options - the full request; `options.provider` selects this route.
   * @returns {AsyncIterable<object>} harness stream chunks.
   */
  stream(options) {
    const config = this.deps.options()
    return (async function* dispatch(adapter) {
      const record = await adapter.#record(options.model, options.signal)
      yield* adapter.#generate(options, config, record)
    }(this))
  }

  /** Assemble the catalog once from discovery plus configuration. */
  async #ensureCatalog() {
    if (this.catalogReady) return
    const config = this.deps.options()
    try {
      const discovered = await this.deps.cache.discover()
      this.catalog = buildCatalog(config, discovered)
    } catch (error) {
      this.deps.logger?.warn?.(
        'dsh-llm-opencode-go: model discovery failed, using the built-in catalog: %s',
        error?.message ?? String(error),
      )
      this.catalog = buildCatalog(config, [])
    }
    this.catalogReady = true
    this.#reportTrainingConsent()
    this.#reportHiddenModels()
    this.#reportVariants()
  }

  /**
   * Say once, at catalog assembly, which models need the workspace setting.
   *
   * The relay's refusal arrives as an HTTP failure on a call the user already
   * made, which is late to learn that a model is gated. One line at startup —
   * naming the models, the setting, and where the setting lives — is the whole
   * adaptation this plugin can offer, because the consent itself belongs to the
   * workspace and is never something an adapter may grant on a user's behalf.
   */
  #reportTrainingConsent() {
    const gated = [...this.catalog.values()]
      .filter((record) => record.trainingConsent === true)
      .map((record) => record.id)
    if (gated.length === 0) return
    const models = gated.join(', ')
    if (this.deps.options().hideTrainingModels) {
      this.deps.logger?.info?.(
        'dsh-llm-opencode-go: %s train on request data and are hidden by hideTrainingModels;'
        + ' enable "%s" in the workspace to offer them',
        models,
        TRAINING_CONSENT_SETTING,
      )
      return
    }
    this.deps.logger?.info?.(
      'dsh-llm-opencode-go: %s train on request data; they need "%s" in the workspace'
      + ' (OpenCode console → the workspace → Settings › Privacy)',
      models,
      TRAINING_CONSENT_SETTING,
    )
  }

  /**
   * Say which models this deployment keeps out of the listing.
   *
   * A model missing from the picker otherwise looks like a bug; naming the ids
   * and the field that hides them is the whole explanation. An id the catalog
   * does not have is reported separately, because that is a different mistake:
   * a typo, or an entry for a model the service no longer serves.
   */
  #reportHiddenModels() {
    const hidden = [...this.deps.options().hiddenModels]
    if (hidden.length === 0) return
    const known = hidden.filter((id) => this.catalog.has(id))
    const unknown = hidden.filter((id) => !this.catalog.has(id))
    if (known.length > 0) {
      this.deps.logger?.info?.(
        'dsh-llm-opencode-go: hiddenModels keeps %s out of the model listing',
        known.join(', '),
      )
    }
    if (unknown.length > 0) {
      this.deps.logger?.warn?.(
        'dsh-llm-opencode-go: hiddenModels names models the catalog does not list: %s',
        unknown.join(', '),
      )
    }
  }

  /**
   * Say which variants this deployment offers, and which it could not build.
   *
   * A variant is a second entry in the picker, so a silently missing one is the
   * failure mode worth naming: it means the base model is not in the catalog —
   * a typo, or a model the service no longer serves. The variants that were
   * built are named too, because `glm-5.3@fast` in a session is otherwise hard
   * to trace back to the entry that declared it.
   */
  #reportVariants() {
    const declared = [...this.deps.options().modelVariants]
    if (declared.length === 0) return
    const missing = unmatchedVariantModels(this.catalog, this.deps.options())
    const built = declared
      .filter((variant) => !missing.includes(variant.model))
      .map((variant) => `${variant.model}@${variant.name}`)
    if (built.length > 0) {
      this.deps.logger?.info?.('dsh-llm-opencode-go: modelVariants adds %s', built.join(', '))
    }
    if (missing.length > 0) {
      this.deps.logger?.warn?.(
        'dsh-llm-opencode-go: modelVariants name models the catalog does not list, so they are not offered: %s',
        missing.join(', '),
      )
    }
  }

  /** Resolve one record from the current catalog, falling back to a stub. */
  async #record(model, signal) {
    // A caller that has already cancelled must not cause a catalog read: on a
    // cold start that read is the `GET /models` request the call would
    // otherwise make, and on a warm one it is work nobody asked for.
    assertCallerNotAborted(signal)
    await this.#ensureCatalog()
    // Discovery is not cancellable through this signal, so a caller that gave
    // up while it was running must still leave before the request is built —
    // and before the call is counted as one this route spent.
    assertCallerNotAborted(signal)
    const known = this.catalog.get(model)
    if (known !== undefined) return known
    // An unlisted id is still routable: core routing does not require catalog
    // membership, and a model newer than the discovered list should work rather
    // than fail. It gets the default protocol first and then every other one,
    // because its protocol is exactly what is unknown about it.
    const config = this.deps.options()
    // The measured table can still describe the id — a model the service has
    // retired, or a row this deployment's config keeps out — so its figures are
    // used when they exist and the configured defaults only fill the rest.
    const capability = capabilityFor(model, {
      contextWindow: config.defaultContextWindow,
      maxTokens: config.defaultMaxTokens,
    })
    return {
      id: model,
      name: model,
      protocols: Object.freeze([
        config.defaultProtocol,
        ...PROTOCOL_LIST.filter((protocol) => protocol !== config.defaultProtocol),
      ]),
      inputModalities: undefined,
      providerModalities: capability.modalities,
      contextWindow: capability.contextWindow,
      maxTokens: capability.maxTokens,
      reasoning: undefined,
      reasoningEfforts: config.reasoningEfforts,
      defaultEffort: undefined,
      // An id the catalogue has never seen still belongs to a provider family,
      // and that family is what decides whether its reasoning comes back.
      requiresReasoningReplay: requiresReasoningReplay(model),
      capacitySource: capability.source,
      source: 'unlisted',
    }
  }

  /** One record as the harness's resolved-model metadata. */
  #resolved(provider, record) {
    const protocol = preferredProtocol(record)
    const config = this.deps.options()
    const info = {
      provider,
      id: record.id,
      name: record.name,
      context: { contextWindow: record.contextWindow },
      defaultMaxTokens: record.maxTokens,
      // What this route can carry, not merely what the model accepts: the
      // runtime hands over real image blocks only for a route that declares
      // `image`, so the declaration follows the request path. See
      // `model/capabilities.js`.
      inputModalities: resolvedInputModalities(record, {
        imageRoute: this.#imageRoute(),
        mode: config.sendImages,
      }),
    }
    // A model whose abilities this route cannot carry says so, rather than
    // silently presenting itself as text-only; a variant says which model it
    // came from, because two entries of one model otherwise look unrelated.
    const notes = [variantOfNote(record), modalityNote(record, info.inputModalities), trainingConsentNote(record)]
      .filter((note) => note !== undefined)
    if (notes.length > 0) info.description = notes.join(' — ')
    if (record.reasoning === true) {
      // The runtime validates a requested effort against this set before any
      // network I/O, so it may only list levels this protocol can express.
      const declared = record.reasoningEfforts
      const allowed = advertisedEfforts(
        protocol,
        Array.isArray(declared) && declared.length > 0 ? declared : config.reasoningEfforts,
      )
      if (allowed.length > 0) {
        info.reasoning = {
          efforts: allowed.map((level) => ({ id: level, name: level })),
          ...(record.defaultEffort === undefined || !allowed.includes(record.defaultEffort)
            ? {}
            : { defaultEffort: record.defaultEffort }),
        }
      }
    }
    return info
  }

  /**
   * Whether an image occurrence in this deployment can become request bytes.
   *
   * Resolution goes through the mounted attachment seam, so without it there is
   * no request path to declare and the model is reported text-only.
   */
  #imageRoute() {
    return this.deps.attachments() !== undefined
  }

  /**
   * Stream one model call, trying each protocol the model declares.
   *
   * A refusal that says the model does not serve the protocol moves to the next
   * one; any other failure — including `TRAINING_CONSENT_REQUIRED`, an account
   * policy that no protocol can answer differently — and any failure after
   * chunks have been produced, is terminal: a partially consumed stream cannot
   * be restarted behind the caller's back, and an account policy cannot be
   * retried away.
   *
   * One harness call is counted here, exactly once, whichever way it ended and
   * however many protocols it took: a fallback that succeeds is one call, not
   * two, and a call refused before any stream still happened. The token figures
   * are whatever the accepted attempt's stream reported, which is why the count
   * is taken at this level rather than inside the attempt.
   */
  async *#generate(options, config, record) {
    const attempts = orderAttempts(record, config)
    const call = { usage: undefined }
    /** `true`/`false` once this call is known to have ended; undefined while it has not. */
    let succeeded
    let protocolUnsupported
    try {
      for (const [index, protocol] of attempts.entries()) {
        const transport = TRANSPORTS[protocol]
        if (transport === undefined) continue
        try {
          yield* this.#attempt(options, config, record, protocol, transport, call, {
            index: index + 1,
            total: attempts.length,
          })
          succeeded = true
          return
        } catch (error) {
          if (error?.code !== CODES.PROTOCOL_UNSUPPORTED) throw error
          protocolUnsupported = error
          this.deps.logger?.info?.(
            'dsh-llm-opencode-go: model "%s" does not serve %s; trying the next protocol',
            record.id,
            protocol,
          )
        }
      }
      // Every protocol was refused for a model whose `/models` row names only
      // Google's API: what is missing is a transport, not this model's
      // availability, and naming it is the difference between "try another
      // model" and "this build cannot carry this one".
      if (record.googleOnly === true) {
        throw new LlmError(
          `opencode-go: model "${record.id}" declares only Google's generate-content API, and this adapter has no transport for it`,
          CODES.PROTOCOL_UNSUPPORTED,
          { cause: protocolUnsupported },
        )
      }
      throw protocolUnsupported ?? new LlmError(
        `opencode-go: model "${record.id}" has no usable protocol`,
        CODES.PROTOCOL_UNSUPPORTED,
      )
    } catch (error) {
      succeeded = false
      throw error
    } finally {
      // A caller that abandons the stream leaves `succeeded` undefined and is
      // not counted: this table is about what the route spent, and a call whose
      // outcome nobody observed is not a fact worth inventing.
      if (succeeded !== undefined) {
        this.deps.usage?.record({ model: record.id, usage: call.usage, ok: succeeded })
        // The same moment is the only evidence this process has that the plan
        // moved: the quota endpoint is the provider's number, and nothing else
        // here can tell a reader that what they are looking at is now old. The
        // reader does not read on this — it reports it with the next answer, and
        // the page decides when to look. See `lib/usage/subscription.js`.
        this.deps.subscription?.noteActivity()
      }
    }
  }

  /**
   * One protocol attempt, start to finish.
   *
   * The attempt is also the unit the diagnostics log records, because it is the
   * only place that knows what the request met: whether the response headers
   * arrived at all, how many events had been consumed when the stream died, and
   * which of the three signals — the caller, the deadline, the idle watchdog —
   * ended it. All three are invisible to the harness, and they are the difference
   * between "the network dropped" and "we cut it off".
   */
  async *#attempt(options, config, record, protocol, transport, call, position) {
    const signal = options.signal
    assertCallerNotAborted(signal)

    // A deadline covers connection and response headers; the idle watchdog
    // covers the stream, so a long generation is not cut off by a total cap.
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(new Error('deadline')), config.timeoutMs)
    const combined = signal === undefined ? deadline.signal : AbortSignal.any([signal, deadline.signal])

    /** What this attempt met, for the diagnostics log; see `#diagnose`. */
    const trace = { began: Date.now(), probe: { events: 0 } }
    let started = false
    try {
      // The one place a request URL is assembled: the protocol owns its path,
      // and `inferenceBase` owns which base that path belongs under. The
      // diagnostics record keeps it, because a wrong path is invisible in every
      // other fact this process reports.
      const endpoint = `${inferenceBase(config.baseURL, protocol)}${transport.PATH}`
      trace.endpoint = endpoint
      const attachments = this.deps.attachments()
      // The resolver exists whenever this route declares `image`, including when
      // the seam is absent: an occurrence then fails with the reason it cannot be
      // read, rather than travelling as an attachment id no provider can use. See
      // `sendImages` and `model/images.js`.
      const declaresImages = supportsImages(record) && config.sendImages !== 'off'
      const resolver = declaresImages
        ? new ImageResolver({ attachments, signal: combined })
        : undefined
      const apiKey = await this.deps.resolveApiKey()
      const wire = await transport.prepare({
        request: options,
        // A variant is a local alias: the harness selected `<model>@<name>`,
        // and the service only knows `<model>`. Everything on the wire is built
        // from this record, so the alias stops at this process.
        model: wireRecord(record),
        effort: options.reasoningEffort === undefined ? undefined : String(options.reasoningEffort),
        replayReasoning: !config.disableReasoningReplay,
        signatures: signaturesFromHistory(options.messages),
        images: resolver !== undefined,
        imageUrl: resolver === undefined ? undefined : dataUrlFactory(resolver),
        imageSource: resolver === undefined ? undefined : anthropicSourceFactory(resolver),
      })

      const body = JSON.stringify(wire.body)
      trace.preparedAt = Date.now()
      trace.requestBytes = Buffer.byteLength(body)

      const response = await this.#fetch(endpoint, {
        method: 'POST',
        headers: requestHeaders({
          config,
          sessionState: this.sessionState,
          sessionId: options.sessionId,
          protocol,
          apiKey,
          requestBytes: trace.requestBytes,
          wireHeaders: wire.headers,
        }),
        body,
        redirect: 'error',
        signal: combined,
      })
      trace.status = response.status
      trace.headersAt = Date.now()

      if (!response.ok) {
        let text
        try {
          text = await response.text()
        } catch (error) {
          // The status arrived, but the body did not. Reading the failure as
          // "HTTP 503" would invent a refusal detail that was never read; a
          // caller or deadline that tore the read down owns the outcome, and
          // any other read failure is a transport failure that keeps the status
          // and request id which did arrive.
          throw transportError({
            protocol,
            error,
            signal,
            deadline: deadline.signal,
            status: response.status,
            requestId: requestIdFromHeaders(response.headers, [apiKey]),
          })
        }
        let raw
        try {
          raw = JSON.parse(text)
        } catch {
          raw = undefined
        }
        // The refusal is classified with the key removed, and the same known
        // key is handed to the mapping so the thrown failure, its facts, and its
        // cause cannot repeat it. Diagnostics keeps only the provider's stable
        // identifiers, derived from the sanitized body.
        const kind = providerErrorKind(redactValue(raw, [apiKey]))
        trace.providerType = kind.type
        trace.providerCode = kind.code
        throw refusedRequestError({
          provider: options.provider,
          model: record.id,
          protocol,
          status: response.status,
          headers: response.headers,
          text,
          raw,
          apiKey,
        })
      }
      if (response.body === null) {
        throw new LlmError(`opencode-go: ${protocol} returned no response body`, CODES.EMPTY_RESPONSE)
      }

      // The deadline covers connection, response headers and a refusal body.
      // The stream that follows is guarded by the idle watchdog, which #pump
      // re-arms on every read, so a long generation must not be cut off by a
      // total cap: stop the deadline timer before the stream starts.
      clearTimeout(timer)
      started = true
      yield* this.#pump(response.body, transport, {
        model: record.id,
        protocol,
        config,
        signal: combined,
        callerSignal: signal,
        deadlineSignal: deadline.signal,
        call,
        probe: trace.probe,
        apiKey,
      })
      this.#diagnose(options, config, record, protocol, position, trace)
    } catch (error) {
      const failure = classifyAttemptFailure(error, {
        protocol,
        started,
        signal,
        deadline: deadline.signal,
      })
      this.#diagnose(options, config, record, protocol, position, trace, failure)
      throw failure
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Write one attempt's record to the diagnostics log, if it is being kept.
   *
   * Called with no failure on the attempt that succeeded — which the default
   * level discards — and with the classified failure on the one that did not.
   * The record is an allowlist of facts and timings: the endpoint the attempt
   * posted to, the code the harness saw, the provider's stable type/code, the
   * request id, and a transport summary only when the failure came from below
   * HTTP. The classified message and the refusal body are deliberately absent
   * — either can quote a prompt — and the provider's own wording belongs in
   * the harness error, not in a log file.
   *
   * @param {object} options - the harness call options.
   * @param {object} config - the resolved configuration this attempt ran under.
   * @param {object} record - the catalog record the request was built from.
   * @param {string} protocol - the wire protocol this attempt used.
   * @param {object} position - this attempt's place in the protocol order.
   * @param {object} trace - what the attempt met, filled in as it ran.
   * @param {object} [failure] - the classified failure, when there was one.
   */
  #diagnose(options, config, record, protocol, position, trace, failure) {
    const diagnostics = this.deps.diagnostics
    if (diagnostics === undefined) return
    const endedAt = Date.now()
    // Which stage the failure belongs to: a request that never got headers is
    // a connection question, one that died after them is the response's.
    const phase = failure === undefined
      ? undefined
      : (trace.headersAt === undefined ? 'connect' : (trace.probe.events > 0 ? 'stream' : 'response'))
    // Only the cause under a transport-classified failure is controlled enough
    // to keep: a refusal's cause is the raw body, and the classified message
    // would repeat provider text. An HTTP response is never summarized here.
    const transport = failure === undefined || phase === 'response'
      ? undefined
      : causeChain(failure.cause)
    diagnostics.record({
      ts: new Date(endedAt).toISOString(),
      event: 'attempt',
      outcome: failure === undefined ? 'ok' : 'error',
      provider: options.provider,
      model: record.id,
      protocol,
      endpoint: trace.endpoint,
      attempt: position?.index,
      attempts: position?.total,
      phase,
      status: trace.status,
      headersReceived: trace.headersAt !== undefined,
      events: trace.probe.events,
      requestBytes: trace.requestBytes,
      durationMs: endedAt - trace.began,
      prepareMs: trace.preparedAt === undefined ? undefined : trace.preparedAt - trace.began,
      headersMs: trace.headersAt === undefined ? undefined : trace.headersAt - trace.began,
      streamMs: trace.headersAt === undefined ? undefined : endedAt - trace.headersAt,
      timeoutMs: config.timeoutMs,
      streamIdleTimeoutMs: config.streamIdleTimeoutMs,
      code: failure?.code,
      providerType: failure === undefined ? undefined : trace.providerType,
      providerCode: failure === undefined ? undefined : trace.providerCode,
      requestId: failure?.failure?.requestId,
      retryAfterMs: failure?.failure?.providerRetryAfterMs,
      ...(transport === undefined || transport.length === 0 ? {} : { transport }),
    })
  }

  /**
   * Consume one accepted response, enforcing the idle budget between reads.
   *
   * The watchdog aborts the request rather than the read, so a provider that
   * stops sending is torn down instead of left holding a socket. It is armed
   * only while a read is outstanding: once a chunk is in hand, the caller may
   * hold it for as long as it likes, and a fully received response waiting to be
   * consumed is not upstream silence either. Activity is every byte the body
   * read returns, not only a completed frame — see `parseSse`.
   *
   * This is also where the token figures are collected: it is the only place
   * that sees the stream the provider sent. The translators report the latest
   * mapped usage through `onUsage` as soon as the provider states it, so a
   * stream that dies before its terminal finish still counts the tokens the
   * provider already spent. The terminal usage chunk is still the only one the
   * harness sees, and the count itself is taken by `#generate`, once per harness
   * call, so a protocol fallback cannot be double-counted and a call refused
   * before any stream is still counted.
   */
  async *#pump(body, transport, input) {
    const { model, protocol, config, signal, callerSignal, deadlineSignal, call, probe, apiKey } = input
    const controller = new AbortController()
    const idle = new Error('idle')
    let timer
    const arm = () => {
      clearTimeout(timer)
      timer = setTimeout(() => controller.abort(idle), config.streamIdleTimeoutMs)
    }
    const streamingSignal = AbortSignal.any([signal, controller.signal])
    const iterator = transport.translate({
      body,
      model,
      signal: streamingSignal,
      activity: arm,
      onUsage: (usage) => {
        if (call !== undefined) call.usage = usage
      },
    })[Symbol.asyncIterator]()
    let finished = false
    try {
      for (;;) {
        arm()
        let next
        try {
          next = await iterator.next()
        } finally {
          // Pause the watchdog while the chunk belongs to the caller.
          clearTimeout(timer)
        }
        if (next.done) {
          finished = true
          break
        }
        if (probe !== undefined) probe.events += 1
        if (next.value?.type === 'usage' && call !== undefined) call.usage = next.value.usage
        yield next.value
      }
    } catch (error) {
      if (controller.signal.aborted && controller.signal.reason === idle) {
        throw new LlmError(
          `opencode-go: ${protocol} stream was idle for more than ${config.streamIdleTimeoutMs} ms`,
          CODES.TIMEOUT,
          { cause: error },
        )
      }
      // A translator builds its mid-stream failure from the provider's own
      // error object, so it cannot know the key this request carried. The
      // adapter does, and applies the same exact-string redaction here that a
      // refusal gets; the code and facts survive, only the secret does not.
      if (isLlmFailure(error)) throw redactFailure(error, [apiKey])
      // signal is the combined teardown signal, which also carries the
      // deadline. Classification must see the caller and the deadline
      // separately, or a deadline that fires during the stream is reported
      // as a caller abort and is never retried.
      throw transportError({ protocol, error, signal: callerSignal, deadline: deadlineSignal })
    } finally {
      clearTimeout(timer)
      if (!finished) {
        try {
          await iterator.return?.()
        } catch {
          // The caller is already receiving the attempt's failure.
        }
      }
      controller.abort()
    }
  }

  /** The fetch implementation, resolved once per attempt. */
  #fetch(url, init) {
    const implementation = this.deps.fetch ?? globalThis.fetch
    if (typeof implementation !== 'function') {
      throw new LlmError('opencode-go: globalThis.fetch is unavailable', CODES.TRANSPORT)
    }
    return implementation(url, init)
  }
}

/**
 * Throw this adapter's stable `ABORTED` failure when the caller already cancelled.
 *
 * Public entries use it before any catalog or network work. The guard exists
 * because `AbortSignal.throwIfAborted()` would leak a DOMException with no
 * `code`/`failure` for the harness to read.
 *
 * @param {AbortSignal} [signal] - the caller's signal.
 * @returns {void}
 */
function assertCallerNotAborted(signal) {
  if (signal?.aborted) throw abortedError(signal.reason)
}

/**
 * Whether a thrown value is one of this adapter's own classified failures.
 *
 * Read from the data property rather than `instanceof`, because the harness
 * reads it the same way and a second module instance must not change the answer.
 *
 * @param {unknown} error - the thrown value.
 * @returns {boolean} true when it carries a non-empty `code` and a `failure`.
 */
function isLlmFailure(error) {
  return error !== null
    && typeof error === 'object'
    && typeof error.code === 'string'
    && error.code !== ''
    && typeof error.failure === 'object'
}

/**
 * Give one attempt's thrown value its stable code.
 *
 * Pulled out of the attempt so the attempt can report the same value it throws:
 * the diagnostics log and the harness must not disagree about what happened, and
 * a second copy of these branches is how they would start to.
 *
 * @param {unknown} error - the thrown value.
 * @param {object} state - what the attempt had reached.
 * @param {string} state.protocol - the wire protocol it used.
 * @param {boolean} state.started - whether the response had been accepted.
 * @param {AbortSignal} [state.signal] - the caller's signal.
 * @param {AbortSignal} [state.deadline] - this attempt's own deadline.
 * @returns {LlmError} the classified failure.
 */
function classifyAttemptFailure(error, state) {
  const { protocol, started, signal, deadline } = state
  if (isLlmFailure(error)) return error
  if (error?.code === 'IMAGE_ACCESS_UNAVAILABLE' || error?.code === 'ATTACHMENT_PROJECTION_UNSUPPORTED') {
    // `sendImages: always` declared an image this deployment cannot resolve.
    // That is a content refusal with a nameable cause, not a transport one.
    return new LlmError(
      `opencode-go: ${protocol} request was not sent — ${error?.message ?? String(error)}`,
      CODES.UNSUPPORTED_CONTENT,
      { cause: error },
    )
  }
  if (started) {
    // Mid-stream failure: the request was accepted, so a transport error
    // would misreport what happened.
    return malformed(protocol, error?.message ?? String(error))
  }
  return transportError({ protocol, error, signal, deadline })
}

/**
 * The record a protocol builder sees for one call.
 *
 * A variant is a local alias — the harness picks `glm-5.3@fast`, the service
 * only knows `glm-5.3` — and every protocol builder writes `model.id` into the
 * request body. So the record handed to them carries the base id, while the
 * variant record itself keeps the alias the harness is using, which is what its
 * errors, its metadata, and its usage all report.
 *
 * @param {object} record - the catalog record for the requested model id.
 * @returns {object} the record the wire is built from.
 */
function wireRecord(record) {
  const id = wireModelId(record)
  return id === record.id ? record : Object.freeze({ ...record, id })
}

/**
 * The protocol order one request tries.
 *
 * The catalog's own preference first, then the remaining declared protocols,
 * then — only for a model the catalog does not describe — every other protocol,
 * because an unlisted id is exactly the case where its protocol is unknown.
 *
 * @param {object} record - a catalog record.
 * @param {object} config - the resolved configuration.
 * @returns {string[]} the protocols to attempt, most preferred first.
 */
export function orderAttempts(record, config) {
  const declared = Array.isArray(record?.protocols) ? record.protocols : []
  const ordered = [...new Set(declared.filter((protocol) => TRANSPORTS[protocol] !== undefined))]
  if (record?.source === 'unlisted') {
    for (const protocol of PROTOCOL_LIST) {
      if (!ordered.includes(protocol)) ordered.push(protocol)
    }
  }
  if (ordered.length === 0) ordered.push(config.defaultProtocol)
  return ordered
}

/**
 * Per-request headers.
 *
 * The plugin's product token prefixes the same `User-Agent` the harness
 * attribution would use rather than replacing it, so both identities stay
 * truthful and OpenCode's client-identity guidance is met. The protocol then
 * contributes its own auth, and the session and client headers follow.
 *
 * A protocol module may declare wire headers of its own through `prepare()`.
 * Those are the base layer; the adapter's content type, auth and identity
 * headers are authoritative and override a same-named protocol header, because
 * a protocol module must not be able to replace the credential a request is
 * authenticated with or the session it is pinned to.
 *
 * With `freshConnectionOnLargeBody`, a body at or above
 * {@link FRESH_CONNECTION_BYTES} adds `Connection: close`, so the attempt is not
 * exposed to a reused socket; a smaller one keeps keep-alive. Off, every request
 * keeps the connection it has.
 *
 * @param {object} input - the request facts.
 * @param {object} input.config - the resolved configuration.
 * @param {object} input.sessionState - process-lifetime session state.
 * @param {unknown} input.sessionId - the call's session id.
 * @param {string} input.protocol - the wire protocol being attempted.
 * @param {string} input.apiKey - the resolved credential.
 * @param {number} [input.requestBytes] - the serialized body size.
 * @param {Record<string, string>} [input.wireHeaders] - headers `prepare()` declared.
 * @returns {Record<string, string>} the headers to send.
 */
export function requestHeaders(input) {
  const { config, sessionState, sessionId, protocol, apiKey, requestBytes, wireHeaders } = input
  const identity = identityHeaders(config, sessionState, config.userAgent, sessionId)
  const auth = protocol === PROTOCOLS.ANTHROPIC
    ? anthropic.authHeaders(apiKey)
    : { authorization: `Bearer ${apiKey}` }
  const headers = {
    ...(wireHeaders ?? {}),
    'content-type': 'application/json',
    ...auth,
    ...identity,
  }
  if (config.freshConnectionOnLargeBody === true
    && typeof requestBytes === 'number'
    && requestBytes >= FRESH_CONNECTION_BYTES) {
    headers.connection = 'close'
  }
  return headers
}

/**
 * The reasoning signatures a request may replay.
 *
 * A signature belongs to one provider thinking block, so it is looked up by
 * position: the outer array is parallel to `messages`, and each inner array is
 * parallel to that assistant message's content blocks. `replayState.blocks` is
 * laid out the same way, which is what keeps the two aligned. Text is never an
 * index — two turns can say the same thing and hold different signatures.
 *
 * Only assistant blocks that actually carry a signature are kept; the Messages
 * converter degrades a reasoning block with no signature to plain text instead
 * of sending something the API refuses.
 *
 * @param {readonly object[]} messages - the request's messages.
 * @returns {Array<Array<string | undefined> | undefined>} signatures by message
 *   and content-block position.
 */
export function signaturesFromHistory(messages) {
  const list = messages ?? []
  const out = Array.from({ length: list.length }, () => undefined)
  for (const [messageIndex, message] of list.entries()) {
    if (message?.role !== 'assistant') continue
    const blocks = message?.source?.replayState?.blocks
    if (!Array.isArray(blocks)) continue
    const content = message.content ?? []
    let any = false
    const signatures = Array.from({ length: content.length }, () => undefined)
    for (let index = 0; index < content.length; index += 1) {
      if (content[index]?.type !== 'reasoning') continue
      const signature = blocks[index]?.signature
      if (typeof signature === 'string' && signature !== '') {
        signatures[index] = signature
        any = true
      }
    }
    if (any) out[messageIndex] = signatures
  }
  return out
}

/**
 * Resolve this route's credential for one request.
 *
 * The reference is resolved per request through the credential seam, so a key
 * changed through the Models page reaches the next call with no restart. A
 * deployment with no credential seam falls back to the process environment.
 * Neither message ever contains any part of the secret.
 */
function credentialResolver(ctx, getConfig) {
  return async () => {
    const config = getConfig()
    const ref = config.apiKeyEnv
    const credentials = ctx.get('credentials')
    let raw
    if (credentials !== undefined) {
      const hit = await credentials.resolve(ref)
      raw = hit?.value
    } else {
      raw = process.env[ref]
    }
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      throw new LlmError(
        `dsh-llm-opencode-go: no API key for provider route "${config.provider}";`
        + ` store ${ref} through the credentials service (the web Models page writes it),`
        + ` or export ${ref} in the launching environment`,
        CODES.MISSING_CREDENTIAL,
      )
    }
    const value = String(raw).trim()
    // A key that cannot ride in an HTTP header fails here, naming the setting to
    // fix, instead of surfacing as an opaque fetch error.
    if (!/^[\x21-\x7e]+$/.test(value)) {
      throw new LlmError(
        `dsh-llm-opencode-go: the API key resolved from ${ref} contains characters no HTTP header can carry;`
        + ` set ${ref} to the raw key alone`,
        CODES.INVALID_CREDENTIAL,
      )
    }
    return value
  }
}

/**
 * The Cordis plugin body.
 *
 * @param {object} ctx - the plugin context.
 * @param {unknown} rawConfig - the loader row's `config`.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const logger = ctx.logger ?? console

  const resolveApiKey = credentialResolver(ctx, () => config)
  const cache = new ModelCache(config, {
    authHeaders: async () => ({ authorization: `Bearer ${await resolveApiKey()}` }),
    logger,
  })
  // Usage is recorded per call and written out on a debounce; unloading the
  // plugin flushes whatever is pending, so a reload does not lose the tail.
  const usage = new UsageStore(config, { logger })
  // What each attempt met, one JSON line each. A failure is written as it
  // happens rather than debounced: the reason under a broken connection is the
  // one fact nobody gets a second chance to record.
  const diagnostics = new DiagnosticsLog(config, { logger })
  // The subscription's own quota, read from the service on demand and cached
  // between reads: it is the one figure that is the provider's rather than this
  // route's own count.
  const subscription = new SubscriptionReader(config, {
    authHeaders: async () => ({ authorization: `Bearer ${await resolveApiKey()}` }),
    logger,
  })
  // The page announces the endpoint change once, to an install that ran an
  // earlier version. The decision starts here rather than when the page opens,
  // because the evidence for "this plugin ran here before" is the model cache
  // this very process is about to replace.
  const notice = createUpgradeNotice({
    config,
    install: new InstallState(config, { logger }),
    version: PLUGIN_VERSION,
    cacheExists: () => existsSync(cachePath(config)),
  })
  void notice.begin()

  const adapter = new OpenCodeGoAdapter({
    options: () => config,
    resolveApiKey,
    cache,
    usage,
    subscription,
    diagnostics,
    attachments: () => ctx.get('attachments'),
    logger,
  })

  /**
   * Resolve the gateway token on every request.
   *
   * The stored value is a verifier, not the token; an environment value may be
   * a plaintext token and is accepted as well, so a headless deployment can
   * supply one without the plugin writing it down. Resolving per request is what
   * makes a rotated verifier take effect on the next call.
   */
  const resolveGatewayToken = async () => {
    const reference = config.gatewayTokenEnv
    const credentials = ctx.get('credentials')
    let raw
    if (credentials !== undefined && typeof credentials.resolve === 'function') {
      try {
        const hit = await credentials.resolve(reference)
        raw = hit?.value
      } catch {
        raw = undefined
      }
    }
    if (raw === undefined || raw === null) raw = process.env[reference]
    if (raw === undefined || raw === null) return undefined
    const value = String(raw).trim()
    return value === '' ? undefined : value
  }

  const gateway = createGateway({
    config,
    resolveApiKey,
    resolveToken: resolveGatewayToken,
    describeToken: () => describeGatewayToken({
      credentials: ctx.get('credentials'),
      launchEnvironment: ctx.get('launchEnvironment'),
      reference: config.gatewayTokenEnv,
      resolveToken: resolveGatewayToken,
    }),
    snapshot: () => adapter.catalogSnapshot(),
    usage,
    subscription,
    logger,
  })
  // The listener lives exactly as long as this activation: a reload closes it
  // before the next row binds, and a disabled gateway creates no socket at all.
  ctx.effect(() => {
    gateway.start()
    return () => gateway.stop()
  })

  // Registering inside an effect ties the route to this plugin's fiber, so an
  // unload or reload releases it instead of leaving a dangling adapter.
  ctx.effect(() => ctx.llm.registerAdapter([config.provider], adapter))
  // The disposer is the last chance to write what is still in memory: a reload
  // (which is what a configuration change causes) must not lose the counters,
  // and it must not lose the record of the failure that prompted the reload.
  // Returning the combined completion is what makes that a promise the fiber
  // waits for rather than a write left racing the next load.
  ctx.effect(() => () => Promise.all([usage.flush(), diagnostics.flush()]))

  logger.info(
    'dsh-llm-opencode-go: provider "%s" ready at %s (%s endpoints, credential %s, models %s)',
    config.provider,
    config.baseURL,
    endpointLayout(config.baseURL),
    config.apiKeyEnv,
    config.modelSource,
  )
  if (config.baseURL === LEGACY_BASE_URL) {
    // The legacy base is still served, so this is not a failure: it is the
    // one thing a reader would not otherwise learn, because every request
    // keeps working and nothing on the wire looks different.
    logger.warn(
      'dsh-llm-opencode-go: %s is the legacy unified base; requests still work, but the documented per-API endpoints live under %s',
      LEGACY_BASE_URL,
      DEFAULT_BASE_URL,
    )
  } else if (config.baseURL !== DEFAULT_BASE_URL) {
    logger.info('dsh-llm-opencode-go: using a baseURL other than the OpenCode Go default')
  }
  if (config.sessionHeader === 'off') {
    logger.warn(
      'dsh-llm-opencode-go: %s is disabled; OpenCode may refuse requests or lose prompt-cache affinity',
      SESSION_HEADER,
    )
  }
  if (config.healthCheck === 'startup') {
    void runHealthCheck(adapter, config, logger)
  }

  mountSettingsPage(ctx, { config, adapter, gateway, usage, subscription, notice, logger })
}

/**
 * Mount the graphical-configuration bridge, when this deployment serves a
 * browser at all.
 *
 * The route is optional in both directions: a headless composition mounts no
 * `webServer` and the plugin stays fully functional, and a composition whose
 * web server is replaced re-registers through the injected child context. The
 * page itself is a separate artifact (`lib/client.js`), so nothing here decides
 * whether the browser half is served.
 *
 * @param {object} ctx - the plugin context.
 * @param {object} input - everything the page reports on.
 * @param {object} input.config - the resolved configuration.
 * @param {OpenCodeGoAdapter} input.adapter - the registered adapter.
 * @param {object} input.gateway - the local model gateway.
 * @param {UsageStore} input.usage - this deployment's usage counters.
 * @param {SubscriptionReader} input.subscription - the service's own quota readout.
 * @param {import('./notice/upgrade.js').UpgradeNotice} input.notice - the one upgrade notice this install may show.
 * @param {object} input.logger - a Cordis-style logger.
 */
function mountSettingsPage(ctx, { config, adapter, gateway, usage, subscription, notice, logger }) {
  const bridge = createBridge({
    config: () => config,
    gateway: () => gateway,
    logger,
    // The page cannot see the install record or decide whether it is an
    // upgrade, so it asks the Host for the one answer it renders.
    notice,
    credentials: () => ctx.get('credentials'),
    configEditor: () => ctx.get('configEditor'),
    connection: () => ctx.get('connection'),
    // This plugin's own Loader row. The editor's `edit` wants the exact object
    // its `entries()` returned, and this is that object under another name, so
    // the page can find its row without guessing an id.
    entry: () => ctx.fiber?.entry,
    launchEnvironment: () => ctx.get('launchEnvironment'),
    // The catalog snapshot costs nothing after the first read: the adapter
    // assembles it once and discovery is cached, so the page can show the
    // listed and the hidden models without a second network path.
    snapshot: () => adapter.catalogSnapshot(),
    // Fetching the list is a network read the user asked for, so it is a
    // separate endpoint: `GET models` never surprises anyone with I/O.
    refresh: () => adapter.refreshCatalog(),
    // The usage table is local file I/O, so the page may refresh it freely; the
    // window is the page's, and the bridge clamps it to what it offers.
    usage: (days) => usage.summary({ days }),
    // The subscription's own quota, which is a network read the page asks for
    // explicitly and the reader caches between asks.
    subscription: (options) => subscription.read(options),
    // Whether that answer has gone old, from memory: the page's schedule asks
    // this as often as its floor allows, and asking must not cost a round trip.
    subscriptionStatus: () => subscription.status(),
  })

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'prefix', path: UI_ROUTE_PREFIX, handler: bridge.handle }),
      'dsh-llm-opencode-go: settings page route',
    )
    logger.info('dsh-llm-opencode-go: graphical configuration is served at %s', UI_ROUTE_PREFIX)
  })
}

/**
 * The endpoint each protocol posts to under one base.
 *
 * Reported as the whole URL, because that is the fact a reader is checking: a
 * base whose host is right and whose layout is wrong produces a refusal that
 * looks like a service problem from every other angle. The base cannot carry
 * credentials (`apiRoot` refuses them) and has no query or fragment, so the
 * resolved URL is safe to report.
 *
 * @param {string} baseURL - the resolved API root.
 * @returns {Record<string, string>} one URL per protocol this adapter speaks.
 */
function endpointsFor(baseURL) {
  const endpoints = {}
  for (const protocol of PROTOCOL_LIST) {
    const transport = TRANSPORTS[protocol]
    if (transport === undefined) continue
    endpoints[protocol] = `${inferenceBase(baseURL, protocol)}${transport.PATH}`
  }
  return endpoints
}

/**
 * Verify the credential, the catalog, and each listed model's metadata.
 *
 * A desktop-friendly "test connection" step. It proves that the route resolves
 * a credential and a catalog, and it says where that catalog came from: a live
 * service read, a disk cache, the configured list, or the built-in fallback. A
 * cached or configured catalog is reported as such rather than as proof that
 * the service answered. The credential is a step of its own because neither of
 * those paths touches the credential seam, so discovery alone cannot prove a
 * key exists.
 *
 * The report also names the endpoint layout and every protocol's URL: the base
 * decides where each protocol posts, and a base that is wrong in its layout is
 * answered by the service with a refusal no other step would explain.
 *
 * @param {OpenCodeGoAdapter} adapter - the registered adapter.
 * @param {object} config - the resolved configuration.
 * @param {object} logger - a Cordis-style logger.
 * @returns {Promise<object>} the report, also logged.
 */
export async function runHealthCheck(adapter, config, logger) {
  const report = {
    provider: config.provider,
    baseURL: config.baseURL,
    endpointLayout: endpointLayout(config.baseURL),
    endpoints: endpointsFor(config.baseURL),
    ok: false,
    steps: [],
  }

  let credentialOk = false
  try {
    await adapter.checkCredential()
    report.steps.push({ step: 'credential', ok: true })
    credentialOk = true
  } catch (error) {
    report.steps.push({
      step: 'credential',
      ok: false,
      ...(typeof error?.code === 'string' && error.code !== '' ? { code: error.code } : {}),
      error: error?.message ?? String(error),
    })
  }

  let catalogOk = false
  try {
    const models = await adapter.listModels(config.provider)
    const source = adapter.catalogSource()
    report.steps.push({
      step: 'models',
      ok: true,
      count: models.length,
      ids: models.map((info) => info.id),
      source,
      // The one fact a reader must not infer from a successful step: a cache or
      // configured list resolved without any request to the service.
      serviceReached: source === 'service',
    })
    const unusable = []
    for (const info of models) {
      const resolved = await adapter.resolveModel(config.provider, info.id, undefined)
      if (resolved?.context?.contextWindow === undefined) unusable.push(info.id)
    }
    report.steps.push({ step: 'catalog', ok: unusable.length === 0, unusable })
    catalogOk = unusable.length === 0
  } catch (error) {
    report.steps.push({ step: 'models', ok: false, error: error?.message ?? String(error) })
  }

  report.ok = credentialOk && catalogOk
  logger.info('dsh-llm-opencode-go: health check %s', JSON.stringify(report))
  return report
}

export const name = 'dsh-llm-opencode-go'

/**
 * Activate only once the abstract `llm` service exists: the adapter registers
 * onto it. The credentials and attachments services are looked up lazily, so a
 * deployment that mounts neither still works — through the process environment,
 * and with image input correctly reported as unavailable.
 */
export const inject = ['llm']

export const Config = ConfigSchema

export { PLUGIN_IDENTITY }

export default { name, inject, Config, apply }
