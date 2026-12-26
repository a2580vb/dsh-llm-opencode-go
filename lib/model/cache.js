/**
 * Model discovery and its cache.
 *
 * `GET {baseURL}/models` is cheap but not free, and the answer changes only
 * when OpenCode ships a new model or a model gains new facts. Since 2026-11 the
 * service answers with more than ids: each row carries a `type`, a name, a
 * description, its `limit` (context/output/input caps), its `modalities`, its
 * `capabilities` (including the reasoning effort ladder), an `api` map naming
 * the catalogue's preferred wire entry, and for Go a `go` object whose
 * `training` flag states whether the provider trains on request data.
 * Discovery keeps the chat rows with those facts — the catalog in
 * `./catalog.js` turns them into records — while the shape stays tolerant: a
 * gateway that still answers with ids only, or a version 1 cache file, is
 * still usable.
 *
 * The adapter keeps one memory value per endpoint and one small JSON file
 * beside the harness cache directory. The file names the endpoint it describes,
 * and it is only read as an answer for that endpoint: a deployment that points
 * `baseURL` somewhere else must ask that gateway rather than advertise the old
 * one's models.
 *
 *   memory hit, unexpired      -> served with no I/O at all
 *   memory hit, expired        -> served immediately, refreshed in the background
 *   memory miss, file hit      -> served immediately, refreshed in the background
 *   memory miss, file miss     -> awaited, because there is nothing to serve
 *
 * A refresh failure never removes a usable catalog: the stale value is kept and
 * the failure is only logged. Only a cold start with no network fails, and even
 * then the caller falls back to the built-in catalog.
 *
 * @module dsh-llm-opencode-go/model/cache
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Cache format version.
 *
 * Version 3 stores the chat catalogue rows themselves, including their `type`
 * and the Go `training` flag; a version 1 file is still read, because it holds
 * the same ids and a deployment upgrading in place should not throw away a
 * warm cache for a shape change. A version 2 file holds rows from before those
 * facts were kept, so it cannot say whether a row is a chat model or whether
 * its provider trains on requests; it is refetched rather than guessed at.
 * Any other version this code does not know is discarded too.
 */
const CACHE_VERSION = 3

/** The shape version 1 wrote: `{id, name?}` rows under `ids`. */
const LEGACY_CACHE_VERSION = 1

/** The catalog request's headers: JSON accept on top of the caller's own. */
function modelsHeaders(config, headers) {
  return {
    ...headers,
    accept: 'application/json',
  }
}

/** Release a refusal body without reading it: its text is provider prose. */
async function discardBody(response) {
  try {
    await response.body?.cancel?.()
  } catch {
    // The status is already known; failing to release the body adds nothing.
  }
}

/**
 * A discovery failure whose message is this module's own words.
 *
 * The HTTP status is a fact callers can report; the body that came with it is
 * not. Keeping the status as a data property means dropping the body does not
 * drop the one diagnosable fact.
 *
 * @param {string} message - a sentence written here, never provider text.
 * @param {number} status - the response's HTTP status.
 * @returns {Error} the failure with a `status` field.
 */
function discoveryReadError(message, status) {
  const error = new Error(message)
  error.status = status
  return error
}

/** A plain object, or undefined for anything else. */
function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

/** A trimmed non-empty string, or undefined. */
function text(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** A positive integer, or undefined. */
function positiveInt(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return undefined
  return Math.floor(number)
}

/** A de-duplicated list of trimmed strings, or undefined when nothing remains. */
function stringList(value) {
  if (!Array.isArray(value)) return undefined
  const out = []
  for (const item of value) {
    const entry = text(item)
    if (entry !== undefined && !out.includes(entry)) out.push(entry)
  }
  return out.length === 0 ? undefined : out
}

/**
 * One discovery row, reduced to the facts this adapter can use.
 *
 * The service's row is untrusted input: a gateway may answer a different shape,
 * an old cache may hold less, and a field may be a string where a number was
 * documented. Everything unexpected is dropped rather than propagated, so the
 * catalog reads one normalized shape. Rows that declare a non-chat `type`
 * (decision, embedding, and any future kind) are dropped here: this adapter
 * only carries conversation models, and a kind it does not know must not be
 * offered as one. A row without `type` is kept for gateways and caches that
 * predate the field.
 *
 * @param {unknown} raw - one row of a `/models` reply.
 * @returns {Readonly<object> | undefined} the normalized row, or undefined when it names no id.
 */
function catalogueRow(raw) {
  const source = asObject(raw)
  if (source === undefined) return undefined
  const id = text(source.id)
  if (id === undefined) return undefined

  const row = { id }
  const type = text(source.type)
  if (type !== undefined) {
    if (type.toLowerCase() !== 'chat') return undefined
    row.type = 'chat'
  }
  const name = text(source.name)
  if (name !== undefined) row.name = name
  const description = text(source.description)
  if (description !== undefined) row.description = description

  // Live rows carry the Go flag under `go.training`; a normalized row read
  // back from this code's own cache file carries the same fact at the top
  // level. Both are accepted so the disk round trip loses nothing.
  const go = asObject(source.go)
  const training = typeof go?.training === 'boolean'
    ? go.training
    : typeof source.training === 'boolean' ? source.training : undefined
  if (training !== undefined) row.training = training

  const limit = asObject(source.limit)
  if (limit !== undefined) {
    const context = positiveInt(limit.context)
    const output = positiveInt(limit.output)
    const input = positiveInt(limit.input)
    if (context !== undefined || output !== undefined || input !== undefined) {
      row.limit = Object.freeze({
        ...(context === undefined ? {} : { context }),
        ...(output === undefined ? {} : { output }),
        ...(input === undefined ? {} : { input }),
      })
    }
  }

  const modalities = catalogueModalities(source.modalities)
  if (modalities !== undefined) row.modalities = modalities

  // The first read of a service row keeps the reasoning ladder under
  // `capabilities.reasoning`; a row this code wrote to disk carries it at the
  // top level. Both shapes are accepted so a cache round trip loses nothing.
  const reasoning = asObject(source.reasoning) ?? asObject(asObject(source.capabilities)?.reasoning)
  if (reasoning !== undefined) {
    // `none` is how the catalogue says thinking can be switched off, which this
    // adapter expresses by omitting the effort rather than by naming the level.
    const efforts = (stringList(reasoning.effort ?? reasoning.efforts) ?? []).filter((level) => level !== 'none')
    row.reasoning = Object.freeze({
      supported: reasoning.supported === true,
      efforts: Object.freeze(efforts),
    })
  }

  const api = catalogueApi(source.api)
  if (api !== undefined) row.api = api

  return Object.freeze(row)
}

/** The input-modality list from either `/models` spelling (`{input: [...]}` or a bare array). */
function catalogueModalities(value) {
  const list = Array.isArray(value) ? value : asObject(value)?.input
  return stringList(list)
}

/** The protocol keys of one `api` map, or the already-normalized key list. */
function catalogueApi(value) {
  if (Array.isArray(value)) {
    const keys = value.filter((key) => typeof key === 'string' && key.trim() !== '')
    return keys.length === 0 ? undefined : Object.freeze(keys)
  }
  const map = asObject(value)
  if (map === undefined) return undefined
  const keys = Object.keys(map).filter((key) => asObject(map[key]) !== undefined)
  return keys.length === 0 ? undefined : Object.freeze(keys)
}

/**
 * One discovery row without the in-memory provenance marker.
 *
 * `fromDisk` says a row came from a cache file rather than a live answer: it
 * states what the service served when that file was written, which may be older
 * than the built-in catalog's knowledge. It steers the catalog's merge but is
 * not a fact about the service, so it is not written back into the file.
 *
 * @param {Readonly<object>} row - one discovery row.
 * @returns {Readonly<object>} the row as the cache file should carry it.
 */
function persistableRow(row) {
  if (row.fromDisk !== true) return row
  const { fromDisk, ...rest } = row
  return rest
}

/** Mark a row restored from disk, so the catalog never mistakes it for a live answer. */
function restoredRow(row) {
  return Object.freeze({ ...row, fromDisk: true })
}

/**
 * Resolve the default on-disk cache path: `~/.dsh/cache/opencode-go-models.json`.
 *
 * @param {object} config - the resolved plugin configuration.
 * @returns {string} an absolute path.
 */
export function cachePath(config) {
  return config.modelsCachePath ?? join(homedir(), '.dsh', 'cache', 'opencode-go-models.json')
}

/** Whether a cache entry is still inside its lifetime. */
function fresh(entry, now, lifetimeMs) {
  return entry !== undefined && now - entry.fetchedAt < lifetimeMs
}

/**
 * One discovery client per (endpoint, credential reference) pair.
 *
 * It is created by the adapter and shares the adapter's lifetime, so a plugin
 * reload starts from a clean slate and a disposed plugin never writes a file
 * nobody will read.
 */
export class ModelCache {
  /**
   * @param {object} config - the resolved plugin configuration.
   * @param {object} deps - injected collaborators.
   * @param {() => Promise<Record<string, string>>} deps.authHeaders - per-request auth headers.
   * @param {object} deps.logger - a Cordis-style logger (`info`/`warn`).
   * @param {typeof fetch} [deps.fetch] - the fetch implementation, for tests.
   * @param {typeof readFile} [deps.readFile] - the file reader, for tests.
   */
  constructor(config, deps) {
    this.config = config
    this.deps = deps
    /** @type {{ rows: readonly object[], fetchedAt: number } | undefined} */
    this.entry = undefined
    /** @type {Promise<readonly object[]> | undefined} */
    this.inflight = undefined
    /** @type {Promise<boolean> | undefined} */
    this.loadingFile = undefined
    /** Whether the on-disk entry has been read (or attempted) once. */
    this.loadedFile = false
    /** Counts entries installed after construction, so a slow file read can tell whether it raced one. */
    this.entryGeneration = 0
  }

  /** The lifetime in milliseconds. */
  get lifetimeMs() {
    return this.config.modelsCacheSeconds * 1000
  }

  /**
   * When the served discovery answer was fetched, or undefined when there is
   * none. The configuration page reports it as the age of the catalog, which is
   * the one fact that makes a stale listing explicable.
   */
  get fetchedAt() {
    return this.entry?.fetchedAt
  }

  /**
   * Candidate rows for the catalog.
   *
   * Never throws: discovery is an enhancement, and a deployment with no network
   * at startup must still get its configured and built-in models.
   *
   * @returns {Promise<readonly object[]>} discovered rows, possibly empty.
   */
  async discover() {
    if (this.config.modelSource !== 'discover') return []

    const now = Date.now()
    if (fresh(this.entry, now, this.lifetimeMs)) return this.entry.rows

    if (this.entry !== undefined) {
      // Serve what we have and refresh behind the request.
      void this.refresh().catch(() => {})
      return this.entry.rows
    }

    if (await this.loadFromDisk()) {
      if (fresh(this.entry, Date.now(), this.lifetimeMs)) return this.entry.rows
      void this.refresh().catch(() => {})
      return this.entry.rows
    }

    try {
      await this.refresh()
    } catch (error) {
      this.deps.logger?.warn?.(
        'dsh-llm-opencode-go: GET %s/models failed: %s',
        this.config.baseURL,
        error?.message ?? String(error),
      )
    }
    return this.entry?.rows ?? []
  }

  /**
   * Read `GET /models` now, whatever the cache says.
   *
   * This is the one path that must not answer from memory: it is what the
   * configuration page's own "fetch the list" control calls, so a person
   * watching the page sees the service's current answer rather than the answer
   * this process already had. Failure leaves the previous entry in place — the
   * caller reports the failure and keeps a usable catalog.
   *
   * @returns {Promise<readonly object[]>} the rows the service lists now.
   * @throws when the request fails; the previous entry is untouched.
   */
  async fetchNow() {
    if (this.config.modelSource !== 'discover') return this.entry?.rows ?? []
    // `refresh()` collapses concurrent callers onto one request, so a forced
    // read and a background refresh cannot become two requests.
    return this.refresh()
  }

  /** Fetch once, collapsing concurrent callers onto one request. */
  async refresh() {
    if (this.inflight !== undefined) return this.inflight
    this.inflight = this.fetchModels()
      .then(async (rows) => {
        this.entry = { rows, fetchedAt: Date.now() }
        this.entryGeneration += 1
        await this.saveToDisk()
        this.deps.logger?.info?.(
          'dsh-llm-opencode-go: discovered %d models from %s',
          rows.length,
          this.config.baseURL,
        )
        return rows
      })
      .finally(() => {
        this.inflight = undefined
      })
    return this.inflight
  }

  /** The single network read. */
  async fetchModels() {
    const headers = {
      ...modelsHeaders(this.config, await this.deps.authHeaders()),
    }
    // The adapter's own `fetch` seam reaches here too: one injected
    // implementation covers discovery and generation alike.
    const implementation = this.deps.fetch ?? globalThis.fetch
    if (typeof implementation !== 'function') {
      throw new Error('globalThis.fetch is unavailable')
    }
    const url = `${this.config.baseURL}/models`
    const response = await implementation(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(this.config.timeoutMs, 60_000)),
    })
    if (!response.ok) {
      // The body is provider-controlled prose and can quote the credential that
      // was sent; it informs no decision here, so it is released unread. The
      // status stays as the diagnosable fact.
      await discardBody(response)
      throw discoveryReadError(`GET ${url} failed with HTTP ${response.status}`, response.status)
    }
    let payload
    try {
      payload = await response.json()
    } catch (error) {
      // Only the parser's own failure quotes the text it could not read. A
      // transport or abort failure while reading the body keeps its own
      // classification.
      if (!(error instanceof SyntaxError)) throw error
      throw discoveryReadError(
        `GET ${url} returned an unreadable JSON body (HTTP ${response.status})`,
        response.status,
      )
    }
    return parseModelList(payload)
  }

  /**
   * Read and validate the on-disk entry once per client.
   *
   * Concurrent callers share one file read, and "already loaded" is decided
   * only when that read settles. A second discovery that arrives while the
   * first is still reading must wait for the same answer: treating the file as
   * a miss there would send a request a valid cache could have answered.
   *
   * @returns {Promise<boolean>} whether a usable entry exists for this endpoint.
   */
  loadFromDisk() {
    if (this.loadedFile) return Promise.resolve(this.entry !== undefined)
    this.loadingFile ??= this.#readDiskEntry().finally(() => {
      this.loadedFile = true
      this.loadingFile = undefined
    })
    return this.loadingFile
  }

  /**
   * The one disk read behind {@link loadFromDisk}.
   *
   * The read is asynchronous, and a live answer may land while it is in flight
   * (a forced refresh, or a background refresh racing a cold start). That
   * answer is newer than the file, so a file that finishes reading later must
   * not replace it; the generation captured before the read says whether an
   * entry arrived in between.
   *
   * @returns {Promise<boolean>} whether an entry is available afterwards.
   */
  async #readDiskEntry() {
    const generation = this.entryGeneration
    try {
      const read = this.deps.readFile ?? readFile
      const raw = await read(cachePath(this.config), 'utf8')
      const parsed = JSON.parse(raw)
      // One file per cache path, one endpoint per file. A file written for
      // another gateway is not a slower answer for this one: serving it would
      // name models this route may not serve, with no request. A file that names
      // no endpoint is treated the same way rather than assumed to fit.
      if (parsed?.baseURL !== this.config.baseURL) return this.entry !== undefined
      const rows = this.#rowsFromFile(parsed)
      if (rows === undefined || rows.length === 0) return this.entry !== undefined
      if (this.entry !== undefined || this.entryGeneration !== generation) {
        // A live answer is newer than the file and stays.
        return true
      }
      const fetchedAt = Number(parsed?.fetchedAt)
      this.entry = { rows, fetchedAt: Number.isFinite(fetchedAt) ? fetchedAt : 0 }
      this.entryGeneration += 1
      return true
    } catch {
      // Missing, unreadable, or corrupt: treat as no cache and fetch — unless a
      // concurrent live answer already arrived, in which case there is a usable
      // entry to serve.
      return this.entry !== undefined
    }
  }

  /**
   * The rows a cache file holds, whichever shape version wrote it.
   *
   * Every row is marked as restored rather than fetched: the catalog uses that
   * provenance to keep a disk row from reviving a model the built-in table has
   * retired, because a file — old shape or new — only says what was served when
   * it was written.
   */
  #rowsFromFile(parsed) {
    if (parsed?.version === LEGACY_CACHE_VERSION && Array.isArray(parsed.ids)) {
      const rows = parsed.ids
        .map((raw) => {
          const row = catalogueRow(raw)
          return row === undefined ? undefined : restoredRow(row)
        })
        .filter((row) => row !== undefined)
      return rows.length === parsed.ids.length ? rows : undefined
    }
    if (parsed?.version !== CACHE_VERSION || !Array.isArray(parsed.rows)) return undefined
    const rows = parsed.rows
      .map((raw) => {
        const row = catalogueRow(raw)
        return row === undefined ? undefined : restoredRow(row)
      })
      .filter((row) => row !== undefined)
    return rows.length === parsed.rows.length ? rows : undefined
  }

  /** Persist the entry; a failure is a warning, never a request failure. */
  async saveToDisk() {
    if (this.entry === undefined) return
    const path = cachePath(this.config)
    try {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, JSON.stringify({
        version: CACHE_VERSION,
        baseURL: this.config.baseURL,
        fetchedAt: this.entry.fetchedAt,
        // The provenance marker is for this process's catalog, not a fact about
        // the service; a file this code writes carries only service facts.
        rows: this.entry.rows.map(persistableRow),
      }), 'utf8')
    } catch (error) {
      this.deps.logger?.warn?.(
        'dsh-llm-opencode-go: could not write the model cache at %s: %s',
        path,
        error?.message ?? String(error),
      )
    }
  }
}

/**
 * Parse a `/models` reply into normalized discovery rows.
 *
 * The documented envelope is `{object: 'list', data: [{id, object, created,
 * owned_by, ...}]}`, and an enriched `{models: {...}}` map is accepted too,
 * because gateways that mirror the OpenAI surface sometimes publish that
 * instead. Each row is reduced by {@link catalogueRow}: the service's richer
 * fields (name, description, limit, modalities, reasoning effort, api, Go
 * training flag) are kept when present, non-chat rows are dropped, and
 * anything unexpected is dropped. An empty or foreign payload yields an empty
 * list rather than throwing — discovery is an enhancement, and a shape the
 * adapter does not know must not take the route down.
 *
 * @param {unknown} payload - the decoded JSON body.
 * @returns {readonly {id: string, name?: string}[]} normalized chat rows in the order received.
 */
export function parseModelList(payload) {
  const rows = []
  const push = (raw) => {
    const row = catalogueRow(raw)
    if (row !== undefined) rows.push(row)
  }
  if (Array.isArray(payload?.data)) {
    for (const raw of payload.data) push(raw)
  } else if (payload?.models !== null && payload?.models !== undefined && typeof payload?.models === 'object') {
    for (const [key, value] of Object.entries(payload.models)) {
      push({ ...(asObject(value) ?? {}), id: key })
    }
  }
  return rows
}
