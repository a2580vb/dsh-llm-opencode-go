/**
 * Host suite for the configuration bridge: the HTTP surface the plugin's own
 * page in the Harness web client talks to.
 *
 * Every case drives the real handler the way a browser would, through the fakes
 * in `_bridge-harness.mjs`. What is checked here is the contract the page
 * depends on — routing, the request fence, validation, and which layer a write
 * lands in — not the rendering, which only a browser can show.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MANAGED_CONFIG_FIELDS,
  UI_ROUTES,
  UI_ROUTE_PREFIX,
  VARIANT_FIELDS,
  createBridge,
  findEntry,
  nextOverride,
  validateApiKey,
  validateFieldValue,
} from '../../lib/ui/bridge.js'
import { Config, DEFAULT_RETRY_POLICY, resolveConfig } from '../../lib/config.js'
import { verifierFor, verifyToken } from '../../lib/gateway/token.js'
import { ENDPOINT_NOTICE_ID } from '../../lib/notice/install.js'
import { UsageStore, dayKey } from '../../lib/usage/store.js'
import { fenceRejection, isLoopbackHostname } from '../../lib/ui/http.js'
import {
  bridgeUnderTest,
  call,
  fakeCounters,
  fakeCredentials,
  fakeEditor,
  fakeSnapshot,
  local,
  request,
  response,
} from './_bridge-harness.mjs'
import { equal, includes, is, ok } from '../helpers.mjs'

// The harness's timer ceiling (2^31 - 1 ms), which a retry delay may equal but
// must not exceed: `setTimeout` overflows above it and fires immediately.
const MAX_DELAY_MS = 2_147_483_647

/** A local gateway stand-in: the bridge only needs its description. */
function fakeGateway(token = { configured: true, mode: 'verifier' }) {
  return {
    describe: async () => ({
      enabled: true,
      state: 'listening',
      listening: true,
      host: '127.0.0.1',
      port: 8787,
      url: 'http://127.0.0.1:8787',
      error: undefined,
      token,
    }),
    status: () => ({ enabled: true, state: 'listening' }),
    start() {},
    stop: async () => {},
  }
}

/**
 * A notice stand-in: the bridge reads only `current` and `dismiss`.
 *
 * `stored: false` models the one failure the route has to report rather than
 * hide — a home directory that cannot keep the record.
 */
function fakeNotice({ show = true, stored = true } = {}) {
  const dismissed = []
  let view = { id: ENDPOINT_NOTICE_ID, show }
  return {
    dismissed,
    async current() {
      return view
    },
    async dismiss(id) {
      dismissed.push(id)
      if (stored !== true) return false
      view = { id: ENDPOINT_NOTICE_ID, show: false }
      return true
    },
  }
}

export default {
  name: 'ui bridge',
  cases: [
    {
      name: 'the route prefix and endpoints are one flat namespace',
      run() {
        is(UI_ROUTE_PREFIX, '/opencode-go')
        is(UI_ROUTES.state, '/opencode-go/state')
        is(UI_ROUTES.models, '/opencode-go/models')
        is(UI_ROUTES.refresh, '/opencode-go/refresh')
        is(UI_ROUTES.usage, '/opencode-go/usage')
        is(UI_ROUTES.config, '/opencode-go/config')
        is(UI_ROUTES.credential, '/opencode-go/credential')
        equal([...MANAGED_CONFIG_FIELDS], [
          'apiKeyEnv',
          'hiddenModels',
          'modelVariants',
          'freshConnectionOnLargeBody',
          'timeoutMs',
          'streamIdleTimeoutMs',
          'retryPolicy',
          'subscriptionMinIntervalSeconds',
          'subscriptionMaxIntervalSeconds',
          'usageNumberFormat',
          'showQuotaCapsule',
          'showRetiredModels',
          'gatewayEnabled',
          'gatewayHost',
          'gatewayPort',
        ])
      },
    },
    {
      name: 'GET state names the endpoint layout, and the legacy base is named as legacy',
      async run() {
        const split = bridgeUnderTest({
          config: { provider: 'opencode-go', apiKeyEnv: 'OC_KEY', baseURL: 'https://opencode.ai/inference/go/v1' },
        })
        const splitAnswer = await call(split.instance, local())
        is(splitAnswer.json.route.endpointLayout, 'split')
        is(splitAnswer.json.route.legacyBase, false)

        const legacy = bridgeUnderTest({
          config: { provider: 'opencode-go', apiKeyEnv: 'OC_KEY', baseURL: 'https://opencode.ai/zen/go/v1' },
        })
        const legacyAnswer = await call(legacy.instance, local())
        is(legacyAnswer.json.route.endpointLayout, 'unified')
        is(legacyAnswer.json.route.legacyBase, true)
      },
    },
    {
      name: 'GET state carries the upgrade notice the Host decided',
      async run() {
        const notice = fakeNotice({ show: true })
        const { instance } = bridgeUnderTest({ notice })
        const res = await call(instance, local())
        is(res.json.notice.show, true)
        is(res.json.notice.id, ENDPOINT_NOTICE_ID)
      },
    },
    {
      name: 'POST notice records the dismissal and answers the closed notice',
      async run() {
        const notice = fakeNotice({ show: true })
        const { instance } = bridgeUnderTest({ notice })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.notice,
          body: { id: ENDPOINT_NOTICE_ID, dismiss: true },
        }))
        is(res.captured.statusCode, 200)
        is(res.json.ok, true)
        is(res.json.notice.show, false)
        equal(notice.dismissed, [ENDPOINT_NOTICE_ID])
      },
    },
    {
      name: 'closing an unknown notice is refused, not recorded',
      async run() {
        const notice = fakeNotice({ show: true })
        const { instance } = bridgeUnderTest({ notice })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.notice,
          body: { id: 'some-other-notice', dismiss: true },
        }))
        is(res.captured.statusCode, 400)
        is(res.json.error, 'unknown-notice')
        equal(notice.dismissed, [])
      },
    },
    {
      name: 'a dismissal that was not stored is a failure, and the notice stays up',
      async run() {
        const notice = fakeNotice({ show: true, stored: false })
        const { instance } = bridgeUnderTest({ notice })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.notice,
          body: { id: ENDPOINT_NOTICE_ID, dismiss: true },
        }))
        is(res.captured.statusCode, 503)
        is(res.json.error, 'not-stored')
        is(res.json.notice.show, true, 'the page is told the row is still there')
      },
    },
    {
      name: 'the notice route answers only POST',
      async run() {
        const { instance } = bridgeUnderTest({ notice: fakeNotice() })
        const res = await call(instance, local({ url: UI_ROUTES.notice }))
        is(res.captured.statusCode, 405)
        is(res.captured.headers.allow, 'POST')
      },
    },
    {
      name: 'GET state reports the route, the credential, and the catalog',
      async run() {
        const { instance } = bridgeUnderTest({
          config: {
            provider: 'opencode-go',
            apiKeyEnv: 'OC_KEY',
            baseURL: 'https://relay.test/v1',
            hiddenModels: ['space-bunny-free'],
          },
          credentials: fakeCredentials({ OC_KEY: 'sk-stored' }),
        })
        const res = await call(instance, local())
        is(res.captured.statusCode, 200)
        is(res.captured.headers['content-type'], 'application/json; charset=utf-8')
        is(res.captured.headers['cache-control'], 'no-store')
        is(res.json.ok, true)
        is(res.json.route.provider, 'opencode-go')
        is(res.json.route.apiKeyEnv, 'OC_KEY')
        is(res.json.route.baseURL, 'https://relay.test/v1')
        is(res.json.route.endpointLayout, 'unified')
        is(res.json.route.legacyBase, false, 'a gateway is not the legacy base')
        is(res.json.credential.configured, true)
        is(res.json.credential.writable, true)
        is(res.json.catalog.counts.total, 3)
        is(res.json.catalog.counts.listed, 2)
        is(res.json.catalog.counts.variants, 1)
        is(res.json.config.editable, true)
        is(res.json.config.entry.id, 'opencode-go')
        equal(res.json.config.fields, [
          'apiKeyEnv',
          'hiddenModels',
          'modelVariants',
          'freshConnectionOnLargeBody',
          'timeoutMs',
          'streamIdleTimeoutMs',
          'retryPolicy',
          'subscriptionMinIntervalSeconds',
          'subscriptionMaxIntervalSeconds',
          'usageNumberFormat',
          'showQuotaCapsule',
          'showRetiredModels',
          'gatewayEnabled',
          'gatewayHost',
          'gatewayPort',
        ])
        is(res.json.config.values.apiKeyEnv, 'OC_KEY')
        equal(res.json.config.values.hiddenModels, ['space-bunny-free'])
        // The transport fields are reported as the resolution's own defaults, so
        // the page shows the numbers in force rather than blanks.
        is(res.json.config.values.freshConnectionOnLargeBody, false)
        is(res.json.config.values.timeoutMs, 600_000)
        is(res.json.config.values.streamIdleTimeoutMs, 300_000)
        is(res.json.config.values.retryPolicy.maxRetries, 5)
        is(res.json.config.values.retryPolicy.initialDelayMs, 500)
        is(res.json.config.values.retryPolicy.maxDelayMs, 10_000)
        is(res.json.config.values.usageNumberFormat, 'compact')
        // The capsule switch is a resolved value like any other: the page reads
        // it from here to decide whether to render, and it ships visible.
        is(res.json.config.values.showQuotaCapsule, true)

        // Once the deployment resolves it off, the same field is what the page
        // sees — no separate endpoint, no missing value it would have to guess.
        const { instance: switchedOff } = bridgeUnderTest({ config: { showQuotaCapsule: false } })
        const off = await call(switchedOff, local())
        is(off.json.config.values.showQuotaCapsule, false)
      },
    },
    {
      name: 'GET models reports every model with the reason it is hidden',
      async run() {
        const { instance } = bridgeUnderTest()
        const res = await call(instance, local({ url: UI_ROUTES.models }))
        is(res.captured.statusCode, 200)
        is(res.json.ok, true)
        is(res.json.models.length, 3)
        equal(res.json.hidden, ['space-bunny-free'])
        const hidden = res.json.models.find((model) => model.id === 'space-bunny-free')
        is(hidden.hidden, true)
        is(hidden.hiddenReason, 'configured')
        const listed = res.json.models.find((model) => model.id === 'glm-5.3')
        is(listed.hidden, false)
        is(listed.hiddenReason, null)
        is(listed.reasoning, true)
      },
    },
    {
      name: 'GET models reports a catalog it cannot read instead of failing',
      async run() {
        const { instance } = bridgeUnderTest({
          snapshot: async () => {
            throw new Error('catalog offline')
          },
        })
        const res = await call(instance, local({ url: UI_ROUTES.models }))
        is(res.captured.statusCode, 503)
        is(res.json.ok, false)
        is(res.json.error, 'catalog-unavailable')
        includes(res.json.message, 'catalog offline')
      },
    },
    {
      name: 'POST refresh reports what the service changed',
      async run() {
        const { instance } = bridgeUnderTest()
        const res = await call(instance, local({ method: 'POST', url: UI_ROUTES.refresh, headers: { host: '127.0.0.1:1' } }))
        is(res.captured.statusCode, 200)
        is(res.json.ok, true)
        equal(res.json.added, ['new-model'])
        equal(res.json.removed, ['gone-model'])
        is(res.json.discovered, 3)
        // The answer carries the fresh catalog, so the page renders one round
        // trip and never shows a list that disagrees with the diff beside it.
        is(res.json.catalog.counts.total, 3)
      },
    },
    {
      name: 'a refresh that cannot reach the service reports it and keeps the catalog',
      async run() {
        const { instance } = bridgeUnderTest({
          refresh: async () => {
            throw new Error('network is down')
          },
        })
        const res = await call(instance, local({ method: 'POST', url: UI_ROUTES.refresh, headers: { host: '127.0.0.1:1' } }))
        is(res.captured.statusCode, 503)
        is(res.json.error, 'discovery-failed')
        includes(res.json.message, 'network is down')
      },
    },
    {
      name: 'a discovery failure reported by the adapter keeps the catalog in the answer',
      async run() {
        const { instance } = bridgeUnderTest({
          refresh: async () => ({
            ok: false,
            reason: 'discovery-failed',
            message: 'HTTP 502 upstream',
            catalog: fakeSnapshot(),
          }),
        })
        const res = await call(instance, local({ method: 'POST', url: UI_ROUTES.refresh, headers: { host: '127.0.0.1:1' } }))
        is(res.captured.statusCode, 503)
        includes(res.json.message, 'HTTP 502')
        is(res.json.catalog.counts.total, 3)
      },
    },
    {
      name: 'a catalog built from configuration says there is nothing to fetch',
      async run() {
        const { instance } = bridgeUnderTest({
          config: { modelSource: 'config', models: [{ id: 'only-model' }] },
          refresh: async () => ({ ok: false, reason: 'not-discovering', catalog: fakeSnapshot() }),
        })
        const res = await call(instance, local({ method: 'POST', url: UI_ROUTES.refresh, headers: { host: '127.0.0.1:1' } }))
        is(res.captured.statusCode, 409)
        is(res.json.error, 'not-discovering')
        is(res.json.catalog.counts.total, 3)
      },
    },
    {
      name: 'a deployment without a refresh path says so instead of failing',
      async run() {
        const { instance } = bridgeUnderTest({ refresh: undefined })
        const res = await call(instance, local({ method: 'POST', url: UI_ROUTES.refresh, headers: { host: '127.0.0.1:1' } }))
        is(res.captured.statusCode, 503)
        is(res.json.error, 'discovery-failed')
      },
    },
    {
      name: 'GET usage answers the table for the window it was asked for',
      async run() {
        const { instance } = bridgeUnderTest()
        const res = await call(instance, local({ url: `${UI_ROUTES.usage}?days=30` }))
        is(res.captured.statusCode, 200)
        is(res.json.ok, true)
        is(res.json.window, 30)
        is(res.json.numberFormat, 'compact')
        equal(res.json.windows, [1, 7, 30, 'all'])
        is(res.json.totals.requests, 4)
        is(res.json.totals.totalTokens, 500)
        equal(res.json.models.map((entry) => entry.model), ['glm-5.3'])
        is(res.json.days[0].day, '2026-01-15')
        is(res.json.historyDays[0].day, '2026-01-15')
        const all = await call(instance, local({ url: `${UI_ROUTES.usage}?days=all` }))
        is(all.captured.statusCode, 200)
        is(all.json.window, 'all')
      },
    },
    {
      name: 'the first GET usage serves the complete file history to the window and to all days',
      async run() {
        // The endpoint asks the store for the selected window and for all days
        // at once. Both reads must share the store's first file read: otherwise
        // the historical answer is computed from an empty memory table and the
        // page loses every day before the window until it reloads.
        const directory = await mkdtemp(join(tmpdir(), 'oc-bridge-usage-'))
        try {
          const path = join(directory, 'usage.json')
          const olderDay = dayKey(new Date(2026, 0, 10, 12).getTime())
          const today = dayKey(new Date(2026, 0, 15, 12).getTime())
          const row = (requests, inputTokens) => ({
            requests,
            failures: 0,
            inputTokens,
            outputTokens: 0,
            totalTokens: inputTokens,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            cacheReported: 0,
          })
          await writeFile(path, JSON.stringify({
            version: 1,
            updatedAt: 0,
            days: {
              [olderDay]: { 'glm-5.3': row(1, 50) },
              [today]: { 'glm-5.3': row(2, 100) },
            },
          }), 'utf8')
          const store = new UsageStore(
            { usagePath: path },
            { logger: { warn() {} }, now: () => new Date(2026, 0, 15, 12).getTime(), flushDelayMs: 0 },
          )
          const { instance } = bridgeUnderTest({ usage: (days) => store.summary({ days }) })
          const res = await call(instance, local({ url: `${UI_ROUTES.usage}?days=1` }))

          is(res.captured.statusCode, 200)
          is(res.json.window, 1)
          equal(res.json.days.map((entry) => entry.day), [today], 'the selected window is one day')
          equal(res.json.historyDays.map((entry) => entry.day), [olderDay, today],
            'the complete file history is there on the first read')
          is(res.json.historyDays.reduce((total, entry) => total + entry.counters.requests, 0), 3)
        } finally {
          await rm(directory, { recursive: true, force: true })
        }
      },
    },
    {
      name: 'an unusable usage window falls back to the default the page offers',
      async run() {
        const seen = []
        const { instance } = bridgeUnderTest({ usage: async (days) => {
          seen.push(days)
          return {
            window: days,
            totals: fakeCounters(),
            days: days === 'all' ? [{ day: '2025-01-01', counters: fakeCounters() }] : [],
            models: [],
            retentionDays: null,
          }
        } })
        for (const query of ['', '?days=0', '?days=-1', '?days=365', '?days=abc', '?days=']) {
          const res = await call(instance, local({ url: `${UI_ROUTES.usage}${query}` }))
          is(res.captured.statusCode, 200, `${query} is answered`)
          is(res.json.days.length, 0, 'the selected range stays separate')
          is(res.json.historyDays[0].day, '2025-01-01', 'daily history still comes from all days')
        }
        // Only the named windows are accepted; arbitrary numeric ranges fall
        // back instead of becoming another report shape.
        equal(seen, Array.from({ length: 6 }, () => [7, 'all']).flat())
        const { instance: exact } = bridgeUnderTest()
        is((await call(exact, local({ url: `${UI_ROUTES.usage}?days=1` }))).json.window, 1)
      },
    },
    {
      name: 'a deployment that records no usage says so instead of failing',
      async run() {
        const { instance } = bridgeUnderTest({ usage: undefined })
        const res = await call(instance, local({ url: UI_ROUTES.usage }))
        is(res.captured.statusCode, 503)
        is(res.json.error, 'usage-unavailable')
      },
    },
    {
      name: 'a usage table that cannot be read is reported as a server failure',
      async run() {
        const { instance } = bridgeUnderTest({
          usage: async () => {
            throw new Error('the file is gone')
          },
        })
        const res = await call(instance, local({ url: UI_ROUTES.usage }))
        is(res.captured.statusCode, 500)
        is(res.json.error, 'usage-unavailable')
        includes(res.json.message, 'the file is gone')
      },
    },
    {
      name: 'the state catalog summary is a summary, not the model list',
      async run() {
        const { instance } = bridgeUnderTest()
        const res = await call(instance, local())
        is(res.json.catalog.models, undefined)
        equal(res.json.catalog.counts, { total: 3, listed: 2, hidden: 1, hiddenByTraining: 0, variants: 1 })
        is(res.json.catalog.source, 'discover')
        is(res.json.catalog.fetchedAt, 1_700_000_000_000)
      },
    },
    {
      name: 'state never carries the stored key, only its presence',
      async run() {
        const secret = 'sk-do-not-echo-this'
        const { instance } = bridgeUnderTest({ credentials: fakeCredentials({ OPENCODE_GO_API_KEY: secret }) })
        const res = await call(instance, local())
        ok(!JSON.stringify(res.json).includes(secret), 'the payload must not contain the key')
        is(res.json.credential.configured, true)
        is(res.json.config.values.apiKeyEnv, 'OPENCODE_GO_API_KEY')
      },
    },
    {
      name: 'state reports a credential store and editor this deployment lacks',
      async run() {
        const { instance } = bridgeUnderTest({ credentials: undefined, configEditor: undefined })
        const res = await call(instance, local())
        // A deployment with no credential store still gets an environment
        // report: without one the page can still name where a key would come
        // from, which is what its "clear" message has to say.
        is(res.json.credential.configured, false)
        is(res.json.credential.removable, false)
        is(res.json.credential.blockedBy, 'no-store')
        is(res.json.config.editable, false)
        is(res.json.config.reason, 'no-config-editor')
      },
    },
    {
      name: 'a key the launching environment supplies is reported as unremovable, with its variable',
      async run() {
        // The three layers need three answers, and the page's whole message is
        // about which one the value came from. A read-only source must never
        // render a Clear button that would do nothing.
        const { instance } = bridgeUnderTest({
          credentials: fakeCredentials({ OPENCODE_GO_API_KEY: 'oc_sk_x' }),
          launchEnvironment: () => ({ get: () => ({ value: 'oc_sk_x', source: 'process' }) }),
        })
        const res = await call(instance, local())
        is(res.json.credential.configured, true)
        is(res.json.credential.removable, false)
        is(res.json.credential.blockedBy, 'launching-environment')
        is(res.json.environment.present, true)
        is(res.json.environment.source, 'process')
        is(res.json.environment.variable, 'OPENCODE_GO_API_KEY')
        ok(!JSON.stringify(res.json).includes('oc_sk_x'), 'the value itself never travels')
      },
    },
    {
      name: 'a .env file is reported as its own layer, with the path it came from',
      async run() {
        // Nothing in the managed store, so the `.env` value is what resolves.
        // Clearing the store below would only bring this one back, which is a
        // different situation from a launching environment and needs a
        // different action.
        const { instance } = bridgeUnderTest({
          credentials: fakeCredentials(),
          launchEnvironment: () => ({
            get: () => ({ value: 'oc_sk_x', source: 'user-env', path: 'C:/Users/x/.dsh/.env' }),
          }),
        })
        const res = await call(instance, local())
        is(res.json.credential.blockedBy, 'env-file')
        is(res.json.credential.removable, false)
        is(res.json.environment.present, true)
        is(res.json.environment.path, 'C:/Users/x/.dsh/.env')
      },
    },
    {
      name: 'a stored key outranks a .env file, so clearing it is offered',
      async run() {
        // The layer order is process > store > .env, so a stored value is the
        // one that resolves and the one this page may remove.
        const { instance } = bridgeUnderTest({
          credentials: fakeCredentials({ OPENCODE_GO_API_KEY: 'oc_sk_stored' }),
          launchEnvironment: () => ({ get: () => ({ value: 'oc_sk_lower', source: 'user-env', path: '/x/.env' }) }),
        })
        const res = await call(instance, local())
        is(res.json.credential.removable, true)
        is(res.json.credential.blockedBy, null)
        is(res.json.credential.writable, true)
      },
    },
    {
      name: 'an unreadable launch environment is not a reason to fail the page',
      async run() {
        const { instance } = bridgeUnderTest({
          launchEnvironment: () => ({
            get: () => {
              throw new Error('the snapshot is not usable')
            },
          }),
        })
        const res = await call(instance, local())
        is(res.captured.statusCode, 200)
        is(res.json.environment.present, false)
      },
    },
    {
      name: 'state reports the profile override of each managed field',
      async run() {
        const { instance } = bridgeUnderTest({ configEditor: fakeEditor({ override: { apiKeyEnv: 'OC_HOME_KEY' } }) })
        const res = await call(instance, local())
        equal(res.json.config.override, { apiKeyEnv: 'OC_HOME_KEY' })
      },
    },
    {
      name: 'state survives a catalog that cannot be read',
      async run() {
        const { instance } = bridgeUnderTest({
          snapshot: async () => {
            throw new Error('catalog blew up')
          },
        })
        const res = await call(instance, local())
        is(res.captured.statusCode, 200)
        is(res.json.catalog.error, 'catalog blew up')
        is(res.json.credential.configured, false)
      },
    },
    {
      name: 'the request fence refuses a non-loopback authority',
      async run() {
        const { instance } = bridgeUnderTest()
        const res = await call(instance, { headers: { host: 'evil.example:19387' } })
        is(res.captured.statusCode, 403)
        is(res.captured.body, undefined)
      },
    },
    {
      name: 'the request fence refuses cross-site and foreign-origin requests',
      async run() {
        const { instance } = bridgeUnderTest()
        const crossSite = await call(instance, { headers: { host: '127.0.0.1:1', 'sec-fetch-site': 'cross-site' } })
        is(crossSite.captured.statusCode, 403)
        const foreign = await call(instance, { headers: { host: '127.0.0.1:1', origin: 'http://evil.example' } })
        is(foreign.captured.statusCode, 403)
        const sameOrigin = await call(instance, { headers: { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1' } })
        is(sameOrigin.captured.statusCode, 200)
      },
    },
    {
      name: 'a mounted connection service owns the policy, fence and all',
      async run() {
        const asked = []
        const connection = {
          requestRejection(req) {
            asked.push(req.url)
            return 401
          },
        }
        const { instance } = bridgeUnderTest({ connection })
        const res = await call(instance, local())
        is(res.captured.statusCode, 401)
        is(res.captured.body, undefined)
        equal(asked, [UI_ROUTES.state])
      },
    },
    {
      name: 'a connection service that cannot be resolved answers 500, not nothing',
      async run() {
        // The fence runs before dispatch, but it is still inside the request
        // boundary: a service accessor that throws must be answered like any
        // other failure, not left to reject the route handler with statusCode 0
        // and nothing written.
        const canary = 'connection lookup exploded: sk-do-not-echo'
        let snapshots = 0
        const instance = createBridge({
          config: () => resolveConfig({}),
          connection: () => {
            throw new Error(canary)
          },
          snapshot: async () => {
            snapshots += 1
            return fakeSnapshot()
          },
          logger: { warn() {} },
        })
        const res = await call(instance, local())

        is(res.captured.statusCode, 500)
        is(res.json.ok, false)
        is(res.json.error, 'internal')
        is(res.json.message, undefined, 'the fence failure is not echoed to the caller')
        ok(!String(res.captured.body).includes(canary), 'the fence failure stays out of the response')
        is(snapshots, 0, 'no endpoint ran behind an unresolved fence')
      },
    },
    {
      name: 'a connection policy that throws fails closed before any endpoint runs',
      async run() {
        // `requestRejection` is the authorization boundary itself. If asking it
        // throws, admitting the request would be a fail-open, and leaving the
        // response untouched would give the caller no answer at all.
        const canary = 'session lookup exploded: cookie=sk-do-not-echo'
        let snapshots = 0
        const { instance } = bridgeUnderTest({
          connection: {
            requestRejection() {
              throw new Error(canary)
            },
          },
          snapshot: async () => {
            snapshots += 1
            return fakeSnapshot()
          },
        })
        const res = await call(instance, local())

        is(res.captured.statusCode, 500)
        is(res.json.ok, false)
        is(res.json.error, 'internal')
        is(res.json.message, undefined, 'the policy failure is not echoed to the caller')
        ok(!String(res.captured.body).includes(canary), 'the policy failure stays out of the response')
        is(snapshots, 0, 'no endpoint ran behind a failing policy')
      },
    },
    {
      name: 'a current connection service admits a remote authority through `admit`',
      async run() {
        // The harness now exposes the admission decision as `admit` instead of
        // `requestRejection`. A remote authority the service admits must reach
        // the state endpoint; before this branch existed the loopback fallback
        // refused every request whose Host was not 127/8.
        const asked = []
        const connection = {
          admit(request) {
            asked.push(request)
            return { peer: {} }
          },
        }
        const { instance } = bridgeUnderTest({ connection })
        const res = await call(instance, {
          headers: { host: 'dsh.example.com', cookie: 'dsh-auth-test' },
        })

        is(res.captured.statusCode, 200)
        is(res.json.ok, true)
        equal(asked.length, 1)
        is(asked[0].headers.host, 'dsh.example.com')
        is(asked[0].url, UI_ROUTES.state)
      },
    },
    {
      name: 'an `admit` refusal is answered with its status and no body',
      async run() {
        const unauthorized = bridgeUnderTest({
          connection: { admit: () => ({ rejection: 401 }) },
        }).instance
        const missing = await call(unauthorized, local())
        is(missing.captured.statusCode, 401)
        is(missing.captured.body, undefined)

        const forbidden = bridgeUnderTest({
          connection: { admit: () => ({ rejection: 403 }) },
        }).instance
        const remote = await call(forbidden, { headers: { host: 'dsh.example.com' } })
        is(remote.captured.statusCode, 403)
        is(remote.captured.body, undefined)
      },
    },
    {
      name: 'the older `requestRejection` call keeps precedence over `admit`',
      async run() {
        const calls = []
        const connection = {
          requestRejection() {
            calls.push('requestRejection')
            return 401
          },
          admit() {
            calls.push('admit')
            return { peer: {} }
          },
        }
        const { instance } = bridgeUnderTest({ connection })
        const res = await call(instance, local())

        is(res.captured.statusCode, 401)
        equal(calls, ['requestRejection'])
      },
    },
    {
      name: 'an `admit` that throws fails closed before any endpoint runs',
      async run() {
        const canary = 'admit exploded: cookie=sk-do-not-echo'
        let snapshots = 0
        const { instance } = bridgeUnderTest({
          connection: {
            admit() {
              throw new Error(canary)
            },
          },
          snapshot: async () => {
            snapshots += 1
            return fakeSnapshot()
          },
        })
        const res = await call(instance, local())

        is(res.captured.statusCode, 500)
        is(res.json.ok, false)
        is(res.json.error, 'internal')
        is(res.json.message, undefined, 'the admission failure is not echoed to the caller')
        ok(!String(res.captured.body).includes(canary), 'the admission failure stays out of the response')
        is(snapshots, 0, 'no endpoint ran behind a failing admission')
      },
    },
    {
      name: 'a connection service that answers no usable admission fails closed',
      async run() {
        // `admit` is a synchronous union of `{ peer }` and `{ rejection }`.
        // Anything else must not be read as consent: a missing decision, an
        // unknown status, or a promise from a future async API becomes a 500.
        const answers = [null, {}, { rejection: 418 }, Promise.resolve({ peer: {} })]
        for (const answer of answers) {
          let snapshots = 0
          const { instance } = bridgeUnderTest({
            connection: { admit: () => answer },
            snapshot: async () => {
              snapshots += 1
              return fakeSnapshot()
            },
          })
          const res = await call(instance, local())

          is(res.captured.statusCode, 500)
          is(res.json.error, 'internal')
          is(snapshots, 0)
        }
      },
    },
    {
      name: 'the web server admission is trusted when it passes a peer',
      async run() {
        // A served deployment admits the route before calling the handler and
        // passes the peer; the bridge must neither re-ask the connection service
        // nor apply the loopback fence to that request.
        const { instance } = bridgeUnderTest()
        const res = response()
        await instance.handle(
          request({ headers: { host: 'dsh.example.com', cookie: 'dsh-auth-test' } }),
          res,
          { id: 'peer' },
        )
        is(res.captured.statusCode, 200)
        is(res.json.ok, true)
      },
    },
    {
      name: 'the loopback predicate matches the harness rule',
      run() {
        is(isLoopbackHostname('localhost'), true)
        is(isLoopbackHostname('127.0.0.1'), true)
        is(isLoopbackHostname('127.255.0.9'), true)
        is(isLoopbackHostname('[::1]'), true)
        is(isLoopbackHostname('10.0.0.1'), false)
        is(isLoopbackHostname('127.0.0'), false)
        is(isLoopbackHostname('localhost.evil.example'), false)
      },
    },
    {
      name: 'an authority-less or malformed target is refused rather than judged',
      run() {
        is(fenceRejection({ headers: {} }), 403)
        is(fenceRejection({ headers: { host: 'nonsense host' } }), 403)
      },
    },
    {
      name: 'POST config writes only the managed fields',
      async run() {
        const editor = fakeEditor({ inherited: { provider: 'opencode-go', baseURL: 'https://default.test/v1' } })
        const { instance } = bridgeUnderTest({ configEditor: editor })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
          body: { set: { apiKeyEnv: 'OC_OTHER_KEY' } },
        }))
        is(res.captured.statusCode, 200)
        equal(editor.writes, [{ apiKeyEnv: 'OC_OTHER_KEY' }])
        equal(res.json.config.override, { apiKeyEnv: 'OC_OTHER_KEY' })
        is(res.json.config.values.apiKeyEnv, 'OPENCODE_GO_API_KEY')

        const format = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
          body: { set: { usageNumberFormat: 'full' } },
        }))
        is(format.captured.statusCode, 200)
        is(editor.writes[1].usageNumberFormat, 'full')
        const invalid = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
          body: { set: { usageNumberFormat: 'words' } },
        }))
        is(invalid.captured.statusCode, 400)
        is(invalid.json.error, 'invalid-field-value')
        is(editor.writes.length, 2, 'the invalid format was not written')
      },
    },
    {
      name: 'POST config writes the capsule switch as a real boolean',
      async run() {
        const editor = fakeEditor()
        const { instance } = bridgeUnderTest({ configEditor: editor })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { showQuotaCapsule: false } },
        }))
        is(res.captured.statusCode, 200)
        is(res.json.ok, true)
        equal(editor.writes, [{ showQuotaCapsule: false }])
        is(res.json.config.override.showQuotaCapsule, false)
        // The validator is the courtesy check in front of the config schema, so
        // it accepts the same shape: a boolean and nothing a string would
        // quietly coerce into one.
        is(validateFieldValue('showQuotaCapsule', true), undefined)
        is(validateFieldValue('showQuotaCapsule', 'false'), 'showQuotaCapsule must be true or false')
        for (const value of ['yes', 0, 1, null]) {
          const refused = await call(instance, local({
            method: 'POST',
            url: UI_ROUTES.config,
            headers: { host: '127.0.0.1:1' },
            body: { set: { showQuotaCapsule: value } },
          }))
          is(refused.captured.statusCode, 400, `${JSON.stringify(value)} was refused`)
          is(refused.json.error, 'invalid-field-value')
          includes(refused.json.message, 'showQuotaCapsule')
        }
        is(editor.writes.length, 1, 'the invalid values were not written')
      },
    },
    {
      name: 'POST config writes the retired-row display switch as a real boolean',
      async run() {
        const editor = fakeEditor()
        const { instance } = bridgeUnderTest({ configEditor: editor })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { showRetiredModels: false } },
        }))
        is(res.captured.statusCode, 200)
        is(res.json.ok, true)
        equal(editor.writes, [{ showRetiredModels: false }])
        is(res.json.config.override.showRetiredModels, false)
        // A display preference is still a boolean on the wire: the string a
        // query parameter would carry is refused, not coerced.
        is(validateFieldValue('showRetiredModels', false), undefined)
        is(validateFieldValue('showRetiredModels', 'false'), 'showRetiredModels must be true or false')
        const refused = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { showRetiredModels: 'no' } },
        }))
        is(refused.captured.statusCode, 400)
        is(refused.json.error, 'invalid-field-value')
        includes(refused.json.message, 'showRetiredModels')
        is(editor.writes.length, 1, 'the invalid value was not written')
      },
    },
    {
      name: 'POST config writes the hidden set as one array',
      async run() {
        const editor = fakeEditor({ inherited: { provider: 'opencode-go' } })
        const { instance } = bridgeUnderTest({ configEditor: editor })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { hiddenModels: ['glm-5.3', 'space-bunny-free'] } },
        }))
        is(res.captured.statusCode, 200)
        equal(editor.writes, [{ hiddenModels: ['glm-5.3', 'space-bunny-free'] }])
        equal(res.json.config.override.hiddenModels, ['glm-5.3', 'space-bunny-free'])
      },
    },
    {
      name: 'an empty hidden set is written, not dropped',
      async run() {
        const editor = fakeEditor({ override: { hiddenModels: ['glm-5.3'] } })
        const { instance } = bridgeUnderTest({ configEditor: editor })
        await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { hiddenModels: [] } },
        }))
        // Showing every model again is a decision, so the override says so
        // instead of falling back to the bundle layer's value.
        equal(editor.writes, [{ hiddenModels: [] }])
      },
    },
    {
      name: 'the two schedule intervals are written together, as one setting',
      async run() {
        // They bound one schedule, so they are one edit: writing them in two
        // requests would leave a window in which the profile holds a floor above
        // its ceiling, which is a schedule with no valid interval.
        const editor = fakeEditor({ inherited: { provider: 'opencode-go' } })
        const { instance } = bridgeUnderTest({ configEditor: editor })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { subscriptionMinIntervalSeconds: 120, subscriptionMaxIntervalSeconds: 900 } },
        }))
        is(res.captured.statusCode, 200)
        equal(editor.writes, [{ subscriptionMinIntervalSeconds: 120, subscriptionMaxIntervalSeconds: 900 }])
        is(res.json.config.override.subscriptionMinIntervalSeconds, 120)
        is(res.json.config.override.subscriptionMaxIntervalSeconds, 900)
      },
    },
    {
      name: 'a floor above its ceiling is refused, because the ceiling would be silently lifted',
      async run() {
        // The resolution behind this does `max(floor, ceiling)`, so the write
        // would land and the number the reader typed would be replaced by one
        // they did not. Naming both numbers is what makes the refusal actionable.
        const editor = fakeEditor({ inherited: { provider: 'opencode-go' } })
        const { instance } = bridgeUnderTest({ configEditor: editor })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { subscriptionMinIntervalSeconds: 3_600, subscriptionMaxIntervalSeconds: 300 } },
        }))
        is(res.captured.statusCode, 400)
        is(res.json.error, 'invalid-field-pair')
        ok(String(res.json.message).includes('subscriptionMinIntervalSeconds'), 'the refusal names the floor')
        ok(String(res.json.message).includes('subscriptionMaxIntervalSeconds'), 'and the ceiling')
        equal(editor.writes, [], 'nothing was written')
      },
    },
    {
      name: 'raising only the floor is judged against the ceiling in force',
      async run() {
        // The pair can also be contradicted by a write that mentions one field:
        // the other one is whatever the config resolves to now, not whatever the
        // page last saw.
        const editor = fakeEditor({ inherited: { provider: 'opencode-go' } })
        const { instance } = bridgeUnderTest({
          configEditor: editor,
          config: {
            provider: 'opencode-go',
            apiKeyEnv: 'OC_KEY',
            subscriptionMinIntervalSeconds: 60,
            subscriptionMaxIntervalSeconds: 600,
          },
        })
        const refused = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { subscriptionMinIntervalSeconds: 900 } },
        }))
        is(refused.captured.statusCode, 400)
        is(refused.json.error, 'invalid-field-pair')
        equal(editor.writes, [], 'nothing was written')

        // The same write is fine as soon as it carries a ceiling to match, and
        // equal values are allowed: the bound is "not below", not "strictly
        // under" — a fixed interval is a schedule, just an unusual one.
        const accepted = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { subscriptionMinIntervalSeconds: 900, subscriptionMaxIntervalSeconds: 900 } },
        }))
        is(accepted.captured.statusCode, 200)
        equal(editor.writes, [{ subscriptionMinIntervalSeconds: 900, subscriptionMaxIntervalSeconds: 900 }])
      },
    },
    {
      name: 'an interval that is not a positive number is refused by field',
      async run() {
        // Zero is not "off": a zero interval is a check on every tick, which is
        // the poll the schedule exists to replace. The resolution refuses it too,
        // so the page refusing it is about saying which box is wrong.
        const editor = fakeEditor()
        const { instance } = bridgeUnderTest({ configEditor: editor })
        for (const value of [0, -1, 'soon', null, true]) {
          const res = await call(instance, local({
            method: 'POST',
            url: UI_ROUTES.config,
            headers: { host: '127.0.0.1:1' },
            body: { set: { subscriptionMinIntervalSeconds: value } },
          }))
          is(res.captured.statusCode, 400, `${String(value)} was refused`)
          is(res.json.error, 'invalid-field-value', `${String(value)} was named as a value problem`)
          ok(String(res.json.message).includes('subscriptionMinIntervalSeconds'), `${String(value)}: the field is named`)
        }
        equal(editor.writes, [], 'nothing was written')
      },
    },
    {
      name: 'a malformed hidden set is refused by field, before the editor',      async run() {
        const editor = fakeEditor()
        const { instance } = bridgeUnderTest({ configEditor: editor })
        for (const value of ['glm-5.3', ['glm-5.3', ''], [42], null]) {
          const res = await call(instance, local({
            method: 'POST',
            url: UI_ROUTES.config,
            headers: { host: '127.0.0.1:1' },
            body: { set: { hiddenModels: value } },
          }))
          is(res.captured.statusCode, 400, `${JSON.stringify(value)} must be refused`)
          is(res.json.error, 'invalid-field-value')
          includes(res.json.message, 'hiddenModels')
        }
        equal(editor.writes, [])
      },
    },
    {
      name: 'a credential reference that is not a name is refused early',
      async run() {
        const { instance } = bridgeUnderTest()
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { apiKeyEnv: 'not a name' } },
        }))
        is(res.captured.statusCode, 400)
        is(res.json.error, 'invalid-field-value')
        includes(res.json.message, 'apiKeyEnv')
      },
    },
    {
      name: 'GET models carries each variant beside the model it varies',
      async run() {
        const { instance } = bridgeUnderTest()
        const res = await call(instance, local({ url: UI_ROUTES.models }))
        const fast = res.json.models.find((model) => model.id === 'glm-5.3@fast')
        equal(fast.variant, { of: 'glm-5.3', name: 'fast', label: 'GLM 5.3 (fast)', offered: true })
        is(fast.defaultEffort, 'low')
        // The base model is not a variant, and the field says so rather than
        // being absent: the page distinguishes the two by value, not by `in`.
        is(res.json.models.find((model) => model.id === 'glm-5.3').variant, null)
      },
    },
    {
      name: 'the catalog carries the declared variants, including unusable ones',
      async run() {
        const declared = [{ model: 'glm-5.3', name: 'fast', protocol: 'anthropic-messages', effort: 'low' }]
        const { instance } = bridgeUnderTest({
          snapshot: async () => fakeSnapshot({
            variants: declared,
            variantsWithoutModel: ['typo-model'],
          }),
        })
        const res = await call(instance, local({ url: UI_ROUTES.models }))
        equal(res.json.variants, declared)
        equal(res.json.variantsWithoutModel, ['typo-model'])
      },
    },
    {
      name: 'POST config writes the variant list as declared',
      async run() {
        const editor = fakeEditor()
        const { instance } = bridgeUnderTest({ configEditor: editor })
        const variants = [
          { model: 'glm-5.3', name: 'fast', protocol: 'anthropic-messages', effort: 'low', maxTokens: 32_768 },
          { model: 'gpt-5.6-luna', name: 'deep', label: 'Luna (deep)', effort: 'max' },
        ]
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { modelVariants: variants } },
        }))
        is(res.captured.statusCode, 200)
        equal(editor.writes, [{ modelVariants: variants }])
      },
    },
    {
      name: 'a malformed variant list is refused by field, before the editor',
      async run() {
        const editor = fakeEditor()
        const { instance } = bridgeUnderTest({ configEditor: editor })
        const rejected = {
          'not an array': { model: 'glm-5.3', name: 'fast' },
          'no model': [{ name: 'fast' }],
          'no name': [{ model: 'glm-5.3' }],
          'a nested variant': [{ model: 'glm-5.3@fast', name: 'faster' }],
          'a model with whitespace': [{ model: 'glm 5.3', name: 'fast' }],
          'a name that is not an id': [{ model: 'glm-5.3', name: 'the fast one' }],
          'an unknown protocol': [{ model: 'glm-5.3', name: 'fast', protocol: 'grpc' }],
          'a zero cap': [{ model: 'glm-5.3', name: 'fast', maxTokens: 0 }],
          'a duplicated id': [{ model: 'glm-5.3', name: 'fast' }, { model: 'glm-5.3', name: 'fast' }],
          // The value is written into the profile patch verbatim, so an unknown
          // key would be persisted rather than reported: a snapshot the page
          // echoed back, or a hand-written typo.
          'a key the config does not declare': [{ model: 'glm-5.3', name: 'fast', id: 'glm-5.3@fast' }],
          'a camel-cased typo': [{ model: 'glm-5.3', name: 'fast', context_window: 1 }],
        }
        for (const [label, value] of Object.entries(rejected)) {
          const res = await call(instance, local({
            method: 'POST',
            url: UI_ROUTES.config,
            headers: { host: '127.0.0.1:1' },
            body: { set: { modelVariants: value } },
          }))
          is(res.captured.statusCode, 400, `${label} must be refused`)
          is(res.json.error, 'invalid-field-value')
          includes(res.json.message, 'modelVariants')
        }
        equal(editor.writes, [])
      },
    },
    {
      name: 'a variant entry may carry exactly the keys the config declares',
      run() {
        // The page sends what it read plus its own edits, and what it read
        // carries an `id`; both halves agree on the same set, so a field added
        // to one without the other fails here.
        equal([...VARIANT_FIELDS], ['model', 'name', 'label', 'protocol', 'effort', 'contextWindow', 'maxTokens'])
        const message = validateFieldValue('modelVariants', [{ model: 'glm-5.3', name: 'fast', id: 'glm-5.3@fast' }])
        includes(message, 'id')
        includes(message, 'model, name, label, protocol, effort, contextWindow, maxTokens')
        for (const field of VARIANT_FIELDS) {
          const value = { model: 'glm-5.3', name: 'fast' }
          if (field !== 'model' && field !== 'name') value[field] = field === 'label' ? 'a label' : 'chat-completions'
          if (field === 'contextWindow' || field === 'maxTokens') value[field] = 1_024
          if (field === 'effort') value[field] = 'low'
          is(validateFieldValue('modelVariants', [value]), undefined, `${field} is declared`)
        }
      },
    },
    {
      name: 'the variant validator accepts what the config schema accepts',
      run() {
        is(validateFieldValue('modelVariants', []), undefined)
        is(validateFieldValue('modelVariants', [{ model: 'glm-5.3', name: 'fast' }]), undefined)
        is(
          validateFieldValue('modelVariants', [{
            model: 'glm-5.3',
            name: 'fast',
            label: 'GLM 5.3 (fast)',
            protocol: 'anthropic',
            effort: 'low',
            contextWindow: 200_000,
            maxTokens: 32_768,
          }]),
          undefined,
        )
      },
    },
    {
      name: 'the field validator names each shape it accepts',
      run() {
        is(validateFieldValue('apiKeyEnv', 'OC_KEY'), undefined)
        is(validateFieldValue('apiKeyEnv', 'OC-KEY'), 'apiKeyEnv must be a credential reference such as OPENCODE_GO_API_KEY')
        is(validateFieldValue('hiddenModels', []), undefined)
        is(validateFieldValue('hiddenModels', ['a']), undefined)
        is(validateFieldValue('hiddenModels', 'a'), 'hiddenModels must be an array of model ids')
        is(validateFieldValue('hiddenModels', ['']), 'every hiddenModels entry must be a non-empty model id')
        is(validateFieldValue('somethingElse', 'anything'), undefined)
      },
    },
    {
      name: 'a hand-written override survives a managed write',
      async run() {
        const editor = fakeEditor({
          inherited: { provider: 'opencode-go', baseURL: 'https://default.test/v1', hideTrainingModels: false },
          override: { baseURL: 'https://gateway.test/v1', hideTrainingModels: true },
        })
        const { instance } = bridgeUnderTest({ configEditor: editor })
        await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { apiKeyEnv: 'OC_KEY' } },
        }))
        equal(editor.writes[0], {
          baseURL: 'https://gateway.test/v1',
          hideTrainingModels: true,
          apiKeyEnv: 'OC_KEY',
        })
      },
    },
    {
      name: 'a managed write drops a field a parent layer already supplies',
      async run() {
        const editor = fakeEditor({
          inherited: { apiKeyEnv: 'OPENCODE_GO_API_KEY' },
          override: { apiKeyEnv: 'OPENCODE_GO_API_KEY' },
        })
        const { instance } = bridgeUnderTest({ configEditor: editor })
        await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: {},
        }))
        equal(editor.writes, [{}])
      },
    },
    {
      name: 'unset hands a field back to its parent layer',
      async run() {
        const editor = fakeEditor({ override: { apiKeyEnv: 'OC_KEY' } })
        const { instance } = bridgeUnderTest({ configEditor: editor })
        await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { unset: ['apiKeyEnv'] },
        }))
        equal(editor.writes, [{}])
      },
    },
    {
      name: 'a field this page does not manage is refused by name',
      async run() {
        const editor = fakeEditor()
        const { instance } = bridgeUnderTest({ configEditor: editor })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { baseURL: 'https://elsewhere.test/v1' } },
        }))
        is(res.captured.statusCode, 400)
        is(res.json.error, 'field-not-editable')
        includes(res.json.message, 'baseURL')
        equal(editor.writes, [])
      },
    },
    {
      name: 'transport fields are declared booleans and numbers, or refused by name',
      run() {
        is(validateFieldValue('freshConnectionOnLargeBody', true), undefined)
        is(validateFieldValue('freshConnectionOnLargeBody', 'yes'), 'freshConnectionOnLargeBody must be true or false')
        is(validateFieldValue('timeoutMs', 180_000), undefined)
        is(validateFieldValue('timeoutMs', 0), 'timeoutMs must be a positive whole number of milliseconds')
        is(validateFieldValue('streamIdleTimeoutMs', 90_000), undefined)
        is(validateFieldValue('streamIdleTimeoutMs', 1.5), 'streamIdleTimeoutMs must be a positive whole number of milliseconds')
      },
    },
    {
      name: 'the retry policy is validated as one object, delays included',
      run() {
        const policy = {
          mode: 'normal',
          maxRetries: 5,
          retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
          initialDelayMs: 500,
          maxDelayMs: 10_000,
          jitterRatio: 0.1,
        }
        is(validateFieldValue('retryPolicy', policy), undefined)
        // A first retry that waits longer than the ceiling would be clamped from
        // the very first attempt, so the pair is the mistake worth naming.
        ok(String(validateFieldValue('retryPolicy', { ...policy, initialDelayMs: 20_000 })).includes('initialDelayMs'))
        ok(String(validateFieldValue('retryPolicy', { ...policy, maxRetries: 21 })).includes('maxRetries'))
        ok(String(validateFieldValue('retryPolicy', { ...policy, jitterRatio: 2 })).includes('jitterRatio'))
        ok(String(validateFieldValue('retryPolicy', { ...policy, extra: 1 })).includes('extra'))
        is(validateFieldValue('retryPolicy', null), 'retryPolicy must be an object')
        // A Date, Map, or RegExp carries no declared policy keys; treating one
        // as a record would silently resolve the whole policy to its defaults.
        for (const value of [new Date(0), new Map(), /policy/]) {
          is(validateFieldValue('retryPolicy', value), 'retryPolicy must be an object')
        }
        // The delay ceiling is inclusive, and one millisecond over it is the
        // same refusal the schema and the resolution make.
        ok(String(validateFieldValue('retryPolicy', { ...policy, maxDelayMs: MAX_DELAY_MS + 1 })).includes('maxDelayMs'))
        is(
          validateFieldValue('retryPolicy', {
            ...policy,
            initialDelayMs: MAX_DELAY_MS,
            maxDelayMs: MAX_DELAY_MS,
          }),
          undefined,
        )
      },
    },
    {
      name: 'the page and a handwritten row apply one retry-policy rule',
      run() {
        // The field arrives two ways: the settings page posts it, and a
        // deployment writes it into YAML by hand. A rule enforced on only one
        // path lets the other persist a policy the adapter cannot use.
        const rejected = [
          { maxRetries: 'many' },
          { maxRetries: -1 },
          { maxRetries: 21 },
          { maxRetries: 1.5 },
          { initialDelayMs: 20_000, maxDelayMs: 10_000 },
          { initialDelayMs: 20_000 },
          { maxDelayMs: 100 },
          { maxDelayMs: MAX_DELAY_MS + 1 },
          { initialDelayMs: MAX_DELAY_MS + 1, maxDelayMs: MAX_DELAY_MS + 1 },
          { jitterRatio: 2 },
          { jitterRatio: -0.1 },
          { mode: 'turbo' },
          // This route exposes only the bounded mode; the page and a
          // hand-written row must agree that `always` is not selectable here.
          { mode: 'always' },
          { retryableCodes: 'TRANSPORT' },
          { retryableCodes: [''] },
          { extra: 1 },
          new Date(0),
          new Map(),
          /policy/,
        ]
        for (const policy of rejected) {
          const page = validateFieldValue('retryPolicy', policy)
          ok(typeof page === 'string', `the page refused ${JSON.stringify(policy)}`)

          const handwritten = Config['~standard'].validate({ retryPolicy: policy })
          ok(
            Array.isArray(handwritten.issues) && handwritten.issues.length > 0,
            `the schema refused ${JSON.stringify(policy)}`,
          )
          ok(
            handwritten.issues.some((issue) => String(issue.message).includes(page)),
            `the schema reports the page's rule for ${JSON.stringify(policy)}`,
          )

          let thrown
          try {
            resolveConfig({ retryPolicy: policy })
          } catch (error) {
            thrown = error
          }
          ok(thrown !== undefined, `the resolution refused ${JSON.stringify(policy)}`)
          ok(String(thrown?.message).includes(page), `the resolution reports the page's rule for ${JSON.stringify(policy)}`)
        }

        const accepted = [
          {},
          { maxRetries: 0 },
          { maxRetries: 20 },
          { jitterRatio: 0 },
          { jitterRatio: 1 },
          { initialDelayMs: 100, maxDelayMs: 100 },
          { maxDelayMs: MAX_DELAY_MS },
          { initialDelayMs: MAX_DELAY_MS, maxDelayMs: MAX_DELAY_MS },
          { mode: 'normal', retryableCodes: ['TIMEOUT'] },
          // A null-prototype record is a plain object too: no inherited keys,
          // just the fields the row states.
          Object.assign(Object.create(null), { maxRetries: 1 }),
        ]
        for (const policy of accepted) {
          is(validateFieldValue('retryPolicy', policy), undefined, `the page accepts ${JSON.stringify(policy)}`)
          is('issues' in Config['~standard'].validate({ retryPolicy: policy }), false, `the schema accepts ${JSON.stringify(policy)}`)
          equal(resolveConfig({ retryPolicy: policy }).retryPolicy, { ...DEFAULT_RETRY_POLICY, ...policy })
        }
      },
    },
    {
      name: 'a retry policy the config would refuse never reaches the profile',
      async run() {
        const editor = fakeEditor()
        const { instance } = bridgeUnderTest({ configEditor: editor })
        for (const policy of [
          { maxRetries: 21 },
          { initialDelayMs: 20_000 },
          { maxDelayMs: MAX_DELAY_MS + 1 },
          { jitterRatio: 2 },
        ]) {
          const res = await call(instance, local({
            method: 'POST',
            url: UI_ROUTES.config,
            headers: { host: '127.0.0.1:1' },
            body: { set: { retryPolicy: policy } },
          }))
          is(res.captured.statusCode, 400)
          is(res.json.error, 'invalid-field-value')
          includes(res.json.message, 'retryPolicy')
        }
        equal(editor.writes, [])
      },
    },
    {
      name: 'saving transport settings writes the values it was given, in one request',
      async run() {
        const editor = fakeEditor()
        const { instance } = bridgeUnderTest({ configEditor: editor })
        const policy = {
          mode: 'normal',
          maxRetries: 7,
          retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
          initialDelayMs: 800,
          maxDelayMs: 12_000,
          jitterRatio: 0.1,
        }
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: {
            set: {
              freshConnectionOnLargeBody: true,
              timeoutMs: 240_000,
              streamIdleTimeoutMs: 120_000,
              retryPolicy: policy,
            },
          },
        }))
        is(res.captured.statusCode, 200)
        is(res.json.ok, true)
        equal(editor.writes, [{
          freshConnectionOnLargeBody: true,
          timeoutMs: 240_000,
          streamIdleTimeoutMs: 120_000,
          retryPolicy: policy,
        }])
        is(res.json.config.override.freshConnectionOnLargeBody, true)
        is(res.json.config.override.timeoutMs, 240_000)
        is(res.json.config.override.retryPolicy.maxRetries, 7)
        is(res.json.config.override.retryPolicy.maxDelayMs, 12_000)
      },
    },
    {
      name: 'a deployment without a config editor says so instead of failing',
      async run() {
        const { instance } = bridgeUnderTest({ configEditor: undefined })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { apiKeyEnv: 'OC_KEY' } },
        }))
        is(res.captured.statusCode, 503)
        is(res.json.error, 'no-config-editor')
      },
    },
    {
      name: 'a row the editor cannot address is reported, not guessed at',
      async run() {
        const { instance } = bridgeUnderTest({ configEditor: { entries: () => [], edit: async () => {} } })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { apiKeyEnv: 'OC_KEY' } },
        }))
        is(res.captured.statusCode, 409)
        is(res.json.error, 'entry-not-found')
      },
    },
    {
      name: 'a refused editor write is reported with its own reason',
      async run() {
        const editor = {
          entries: () => [{ options: { id: 'opencode-go', name: 'dsh-llm-opencode-go', config: {} }, fiber: { state: 2 } }],
          async edit() {
            throw new Error('settings/conflict')
          },
        }
        const { instance } = bridgeUnderTest({ configEditor: editor })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: { set: { apiKeyEnv: 'OC_KEY' } },
        }))
        is(res.captured.statusCode, 409)
        is(res.json.error, 'config-write-failed')
        includes(res.json.message, 'settings/conflict')
      },
    },
    {
      name: 'POST credential stores the key and answers with its status only',
      async run() {
        const credentials = fakeCredentials()
        const { instance } = bridgeUnderTest({ credentials })
        const secret = 'sk-page-written'
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.credential,
          headers: { host: '127.0.0.1:1' },
          body: { value: secret },
        }))
        is(res.captured.statusCode, 200)
        is(credentials.stored.get('OPENCODE_GO_API_KEY'), secret)
        is(res.json.credential.configured, true)
        ok(!JSON.stringify(res.json).includes(secret), 'the answer must not echo the key')
      },
    },
    {
      name: 'the key is stored under the configured reference',
      async run() {
        const credentials = fakeCredentials()
        const { instance } = bridgeUnderTest({ credentials, config: { apiKeyEnv: 'OC_TEAM_KEY' } })
        await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.credential,
          headers: { host: '127.0.0.1:1' },
          body: { value: 'sk-team' },
        }))
        is(credentials.stored.get('OC_TEAM_KEY'), 'sk-team')
        is(credentials.stored.has('OPENCODE_GO_API_KEY'), false)
      },
    },
    {
      name: 'DELETE credential clears the stored key',
      async run() {
        const credentials = fakeCredentials({ OPENCODE_GO_API_KEY: 'sk-old' })
        const { instance } = bridgeUnderTest({ credentials })
        const res = await call(instance, local({ method: 'DELETE', url: UI_ROUTES.credential }))
        is(res.captured.statusCode, 200)
        is(credentials.stored.has('OPENCODE_GO_API_KEY'), false)
        is(res.json.credential.configured, false)
      },
    },
    {
      name: 'an unusable key is refused before the store sees it',
      async run() {
        const credentials = fakeCredentials()
        const { instance } = bridgeUnderTest({ credentials })
        for (const value of ['', '   ', 'OPENCODE_GO_API_KEY=sk-x', 'sk-with space', '"sk-quoted"', 'ключ', 42]) {
          const res = await call(instance, local({
            method: 'POST',
            url: UI_ROUTES.credential,
            headers: { host: '127.0.0.1:1' },
            body: { value },
          }))
          is(res.captured.statusCode, 400, `value ${JSON.stringify(value)} must be refused`)
          is(res.json.error, 'invalid-credential')
        }
        is(credentials.stored.size, 0)
      },
    },
    {
      name: 'the key validator accepts a real key and names each refusal',
      run() {
        equal(validateApiKey('  sk-live-abc  '), { ok: true, value: 'sk-live-abc' })
        is(validateApiKey('').ok, false)
        is(validateApiKey('a\nb').ok, false)
        includes(validateApiKey('DEEPSEEK_API_KEY=sk-x'), 'paste the key alone')
        includes(validateApiKey("'sk-x'"), 'without shell quotes')
      },
    },
    {
      name: 'a deployment without a credential store says so instead of failing',
      async run() {
        const { instance } = bridgeUnderTest({ credentials: undefined })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.credential,
          headers: { host: '127.0.0.1:1' },
          body: { value: 'sk-x' },
        }))
        is(res.captured.statusCode, 503)
        is(res.json.error, 'no-credential-service')
        const cleared = await call(instance, local({ method: 'DELETE', url: UI_ROUTES.credential }))
        is(cleared.captured.statusCode, 503)
        is(cleared.json.error, 'no-credential-service')
      },
    },
    {
      name: 'a read-only credential source keeps its refusal',
      async run() {
        const credentials = {
          async describe() {
            return { configured: true, source: 'environment', writable: false }
          },
          async set() {
            throw new Error('the environment supplies this variable and cannot be overwritten')
          },
          async unset() {
            throw new Error('the environment supplies this variable and cannot be overwritten')
          },
        }
        const { instance } = bridgeUnderTest({ credentials })
        const res = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.credential,
          headers: { host: '127.0.0.1:1' },
          body: { value: 'sk-x' },
        }))
        is(res.captured.statusCode, 409)
        is(res.json.error, 'credential-write-refused')
        includes(res.json.message, 'environment')
      },
    },
    {
      name: 'GET subscription answers the service\'s own quota, and only forces when asked',
      async run() {
        const asked = []
        const { instance } = bridgeUnderTest({
          subscription: async (input) => {
            asked.push(input)
            return {
              ok: true,
              cached: input.force !== true,
              fetchedAt: 1_700_000_000_000,
              windows: [{ name: 'rolling', status: 'ok', percent: 8, resetsAt: '2026-01-16T00:00:00.000Z' }],
            }
          },
        })
        const plain = await call(instance, local({ url: UI_ROUTES.subscription }))
        is(plain.captured.statusCode, 200)
        equal(plain.json.windows, [{ name: 'rolling', status: 'ok', percent: 8, resetsAt: '2026-01-16T00:00:00.000Z' }])
        is(plain.json.cached, true)
        equal(asked, [{ force: false }], 'opening the page never forces a read')

        const forced = await call(instance, local({ url: `${UI_ROUTES.subscription}?refresh=1` }))
        is(forced.json.cached, false)
        equal(asked, [{ force: false }, { force: true }])
      },
    },
    {
      name: 'GET activity answers from memory, and never spends a service read',
      async run() {
        // The page checks this on its floor, and asking is free — that is the
        // whole point of it. If it ever reached the service, the schedule it
        // serves would be the poll it exists to avoid.
        let asks = 0
        let service = 0
        const { instance } = bridgeUnderTest({
          subscriptionStatus: () => ({ activity: asks > 0, minIntervalSeconds: 30, maxIntervalSeconds: 1_800 }),
          subscription: async () => {
            service += 1
            return { ok: true, cached: false, fetchedAt: 1_700_000_000_000, windows: [] }
          },
        })
        const quiet = await call(instance, local({ url: UI_ROUTES.activity }))
        is(quiet.captured.statusCode, 200)
        equal(quiet.json, { ok: true, status: 200, activity: false, minIntervalSeconds: 30, maxIntervalSeconds: 1_800 })

        asks += 1
        const spent = await call(instance, local({ url: UI_ROUTES.activity }))
        is(spent.json.activity, true, 'the page learns that a read would be worth making')
        is(service, 0, 'and learns it without making one')

        const wrongMethod = await call(instance, local({ method: 'POST', url: UI_ROUTES.activity }))
        is(wrongMethod.captured.statusCode, 405)
        is(wrongMethod.captured.headers.allow, 'GET')
      },
    },
    {
      name: 'a quota the service cannot answer is a 200 with a reason, never a 5xx',
      async run() {
        // A gateway that mirrors only the model surface is a working
        // deployment. A quota readout is an extra, so losing it must not look
        // like the page itself failed.
        for (const reason of ['unsupported', 'unauthorized', 'unreachable', 'no-credential']) {
          const { instance } = bridgeUnderTest({ subscription: async () => ({ ok: false, reason }) })
          const res = await call(instance, local({ url: UI_ROUTES.subscription }))
          is(res.captured.statusCode, 200, reason)
          is(res.json.ok, false, reason)
          is(res.json.reason, reason)
        }
        // Even a throw becomes a reason rather than a 500.
        const { instance } = bridgeUnderTest({
          subscription: async () => {
            throw new Error('the reader fell over')
          },
        })
        const res = await call(instance, local({ url: UI_ROUTES.subscription }))
        is(res.captured.statusCode, 200)
        is(res.json.error, 'unsupported')
      },
    },
    {
      name: 'each endpoint answers only its own methods',
      async run() {
        const { instance } = bridgeUnderTest()
        const onState = await call(instance, local({ method: 'POST', url: UI_ROUTES.state }))
        is(onState.captured.statusCode, 405)
        is(onState.captured.headers.allow, 'GET')
        const onConfig = await call(instance, local({ method: 'GET', url: UI_ROUTES.config }))
        is(onConfig.captured.statusCode, 405)
        is(onConfig.captured.headers.allow, 'POST')
        const onCredential = await call(instance, local({ method: 'PUT', url: UI_ROUTES.credential }))
        is(onCredential.captured.statusCode, 405)
        is(onCredential.captured.headers.allow, 'POST, DELETE')
        const onSubscription = await call(instance, local({ method: 'POST', url: UI_ROUTES.subscription }))
        is(onSubscription.captured.statusCode, 405)
        is(onSubscription.captured.headers.allow, 'GET')
        const onActivity = await call(instance, local({ method: 'DELETE', url: UI_ROUTES.activity }))
        is(onActivity.captured.statusCode, 405)
        is(onActivity.captured.headers.allow, 'GET')
        const onRefresh = await call(instance, local({ url: UI_ROUTES.refresh }))
        is(onRefresh.captured.statusCode, 405)
        is(onRefresh.captured.headers.allow, 'POST')
        const onUsage = await call(instance, local({ method: 'POST', url: UI_ROUTES.usage }))
        is(onUsage.captured.statusCode, 405)
        is(onUsage.captured.headers.allow, 'GET')
      },
    },
    {
      name: 'an unknown path under the prefix is a 404, not a page',
      async run() {
        const { instance } = bridgeUnderTest()
        const res = await call(instance, local({ url: `${UI_ROUTE_PREFIX}/nope` }))
        is(res.captured.statusCode, 404)
        is(res.json.error, 'not-found')
      },
    },
    {
      name: 'a malformed or oversized body is reported as such',
      async run() {
        const { instance } = bridgeUnderTest()
        const bad = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: '{not json',
        }))
        is(bad.captured.statusCode, 400)
        is(bad.json.error, 'invalid-json')
        const huge = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.config,
          headers: { host: '127.0.0.1:1' },
          body: JSON.stringify({ set: { apiKeyEnv: 'x'.repeat(70 * 1024) } }),
        }))
        is(huge.captured.statusCode, 413)
        is(huge.json.error, 'body-too-large')
      },
    },
    {
      name: 'the override builder keeps what differs and drops what does not',
      run() {
        equal(
          nextOverride(
            { provider: 'opencode-go', apiKeyEnv: 'OC_HOME', retryPolicy: { maxRetries: 3 } },
            { provider: 'opencode-go', apiKeyEnv: 'OPENCODE_GO_API_KEY', retryPolicy: { maxRetries: 5 } },
          ),
          { apiKeyEnv: 'OC_HOME', retryPolicy: { maxRetries: 3 } },
        )
        equal(nextOverride({ a: [1, 2] }, { a: [1, 2] }), {})
        equal(nextOverride({ a: [1, 2] }, { a: [1, 3] }), { a: [1, 2] })
        equal(nextOverride(undefined, undefined, {}, ['b']), {})
        // A contradictory request resolves to the value: `set` is applied last.
        equal(nextOverride(undefined, undefined, { b: 1 }, ['b']), { b: 1 })
      },
    },
    {
      name: 'the entry is found by row id, then by module name, and by identity',
      run() {
        // Loader entries nest the row fields under `options`; reading them flat
        // makes the real deployment answer "no profile entry".
        const row = (id, name) => ({ options: { id, name, config: {} }, fiber: { state: 2 } })
        const rows = [row('ui-settings', '@deepseek-ai/dsh-client-ui-settings')]
        is(findEntry(rows, 'opencode-go'), undefined)
        is(findEntry([...rows, row('custom-row', 'dsh-llm-opencode-go')], 'opencode-go')?.options.id, 'custom-row')
        is(findEntry([row('scoped', '@acme/dsh-llm-opencode-go')], 'opencode-go')?.options.id, 'scoped')
        is(
          findEntry([row('opencode-go', 'anything'), row('other', 'dsh-llm-opencode-go')], 'opencode-go')?.options.id,
          'opencode-go',
        )
        // The editor's `edit` demands the object its own `entries()` returned,
        // so the plugin's entry wins by identity even when an id would match.
        const own = row('weird-id', 'weird-name')
        equal(findEntry([row('opencode-go', 'dsh-llm-opencode-go'), own], 'opencode-go', own), own)
        // A flat entry — the shape no Loader produces — is not mistaken for one.
        is(findEntry([{ id: 'opencode-go', name: 'dsh-llm-opencode-go' }], 'opencode-go'), undefined)
      },
    },
    {
      name: 'state carries the gateway facts, and a Host without one says null',
      async run() {
        const withGateway = bridgeUnderTest({ gateway: fakeGateway() })
        const answer = await call(withGateway.instance, local())
        is(answer.json.gateway.state, 'listening')
        is(answer.json.gateway.token.mode, 'verifier')
        const without = bridgeUnderTest()
        is((await call(without.instance, local())).json.gateway, null)
      },
    },
    {
      name: 'a generated gateway token is returned once and only a verifier is stored',
      async run() {
        const credentials = fakeCredentials()
        const { instance, logs } = bridgeUnderTest({ credentials, gateway: fakeGateway() })
        const answer = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.gatewayToken,
          headers: { host: '127.0.0.1:1' },
          body: { generate: true },
        }))
        is(answer.captured.statusCode, 200)
        const token = answer.json.token
        ok(typeof token === 'string' && token.length >= 16)
        const stored = credentials.stored.get('OPENCODE_GO_GATEWAY_TOKEN')
        ok(stored.startsWith('sha256:'), 'the store holds a verifier')
        ok(!stored.includes(token), 'the store does not hold the token')
        ok(verifyToken(token, stored), 'the returned token verifies against the store')
        const later = await call(instance, local())
        ok(!JSON.stringify(later.json).includes(token), 'state never echoes the token')
        ok(!logs.join(' ').includes(token), 'the token is not logged')
      },
    },
    {
      name: 'a typed gateway token is hashed, not echoed',
      async run() {
        const credentials = fakeCredentials()
        const { instance } = bridgeUnderTest({ credentials, gateway: fakeGateway() })
        const token = 'typed-gateway-token-1234'
        const answer = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.gatewayToken,
          headers: { host: '127.0.0.1:1' },
          body: { value: token },
        }))
        is(answer.captured.statusCode, 200)
        is(answer.json.token, undefined, 'only a generated token is returned')
        ok(verifyToken(token, credentials.stored.get('OPENCODE_GO_GATEWAY_TOKEN')))
      },
    },
    {
      name: 'a short or non-header gateway token is refused before the store',
      async run() {
        const credentials = fakeCredentials()
        const { instance } = bridgeUnderTest({ credentials, gateway: fakeGateway() })
        const answer = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.gatewayToken,
          headers: { host: '127.0.0.1:1' },
          body: { value: 'short' },
        }))
        is(answer.captured.statusCode, 400)
        is(answer.json.error, 'invalid-gateway-token')
        is(credentials.stored.size, 0)
      },
    },
    {
      name: 'clearing the gateway token removes the stored verifier',
      async run() {
        const credentials = fakeCredentials({
          OPENCODE_GO_GATEWAY_TOKEN: verifierFor('gateway-token-that-was-cleared'),
        })
        const { instance } = bridgeUnderTest({ credentials, gateway: fakeGateway() })
        const answer = await call(instance, local({
          method: 'DELETE',
          url: UI_ROUTES.gatewayToken,
          headers: { host: '127.0.0.1:1' },
        }))
        is(answer.captured.statusCode, 200)
        is(credentials.stored.has('OPENCODE_GO_GATEWAY_TOKEN'), false)
      },
    },
    {
      name: 'a deployment without a credential store refuses to generate a gateway token',
      async run() {
        const { instance } = bridgeUnderTest({ credentials: undefined, gateway: fakeGateway() })
        const answer = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.gatewayToken,
          headers: { host: '127.0.0.1:1' },
          body: { generate: true },
        }))
        is(answer.captured.statusCode, 503)
        is(answer.json.error, 'no-credential-service')
      },
    },
    {
      name: 'a token the launching environment supplies is refused by name instead of shadowed',
      async run() {
        const credentials = fakeCredentials()
        const { instance } = bridgeUnderTest({
          credentials,
          gateway: fakeGateway({ blockedBy: 'launching-environment' }),
        })
        const answer = await call(instance, local({
          method: 'POST',
          url: UI_ROUTES.gatewayToken,
          headers: { host: '127.0.0.1:1' },
          body: { generate: true },
        }))
        is(answer.captured.statusCode, 409)
        is(answer.json.error, 'gateway-token-shadowed')
        is(credentials.stored.size, 0)
      },
    },
    {
      name: 'the gateway fields are validated by the same rules the schema uses',
      run() {
        is(validateFieldValue('gatewayHost', '127.0.0.1'), undefined)
        includes(validateFieldValue('gatewayHost', '0.0.0.0'), 'one interface')
        includes(validateFieldValue('gatewayHost', 'localhost'), 'concrete')
        is(validateFieldValue('gatewayPort', 8787), undefined)
        is(validateFieldValue('gatewayPort', 0), undefined, '0 asks the OS for a free port')
        includes(validateFieldValue('gatewayPort', -1), 'gatewayPort')
        is(validateFieldValue('gatewayEnabled', true), undefined)
        includes(validateFieldValue('gatewayEnabled', 'yes'), 'true or false')
        is(validateFieldValue('gatewayTokenEnv', 'MY_TOKEN'), undefined)
        includes(validateFieldValue('gatewayTokenEnv', 'not a name'), 'credential reference')
      },
    },
  ],
}
