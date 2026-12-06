/**
 * The gateway's token: a verifier at rest, a constant-time comparison, and a
 * status that never returns the secret.
 */

import {
  generateToken,
  isVerifier,
  tokenMode,
  validateToken,
  verifierFor,
  verifyToken,
} from '../../lib/gateway/token.js'
import { describeGatewayToken } from '../../lib/gateway/token-status.js'
import { equal, is, ok } from '../helpers.mjs'

/** A reference no real environment defines, so a host's own env cannot decide a case. */
const REF = 'DSH_TEST_GATEWAY_TOKEN_7f3a'

/** A credential seam backed by a map, with the same shape the bridge uses. */
function fakeCredentials(values = {}) {
  const store = new Map(Object.entries(values))
  return {
    store,
    async resolve(reference) {
      const value = store.get(reference)
      return value === undefined ? undefined : { value, source: 'store' }
    },
    async describe(reference) {
      const configured = store.has(reference)
      return { configured, source: configured ? 'store' : undefined, writable: true }
    },
  }
}

export default {
  name: 'gateway token',
  cases: [
    {
      name: 'a generated token is shown as a value, stored as a verifier',
      run() {
        const token = generateToken()
        is(token.length, 43, '32 random bytes as base64url')
        ok(!token.includes('='), 'base64url carries no padding')
        const verifier = verifierFor(token)
        ok(isVerifier(verifier), 'the stored value is a verifier')
        is(tokenMode(verifier), 'verifier')
        is(tokenMode(token), 'plaintext')
        is(tokenMode(undefined), null)
        ok(verifyToken(token, verifier))
        ok(!verifyToken(`${token}x`, verifier), 'a different token is refused')
        ok(!verifyToken(token, verifierFor(`${token}x`)), 'a different verifier is refused')
      },
    },
    {
      name: 'a plaintext value in the environment is accepted without being stored',
      run() {
        const token = 'a-plaintext-token-long-enough'
        ok(verifyToken(token, token), 'a plaintext stored value still compares')
        ok(!verifyToken('wrong-token', token))
        is(tokenMode(token), 'plaintext')
      },
    },
    {
      name: 'a malformed verifier is a refusal, not a crash',
      run() {
        ok(!verifyToken('anything', 'sha256:not-hex'))
        ok(!verifyToken('anything', 'sha256:'))
        ok(!verifyToken('', verifierFor('whatever')))
        ok(!verifyToken(undefined, verifierFor('whatever')))
        ok(!verifyToken('anything', ''))
      },
    },
    {
      name: 'a token is header-safe, long enough, and not an environment line',
      run() {
        const accepted = validateToken('a'.repeat(16))
        is(accepted.ok, true)
        is(accepted.token, 'a'.repeat(16))
        is(validateToken('short').ok, false, 'too short')
        is(validateToken('has space in it and is long').ok, false, 'whitespace')
        is(validateToken('OPENCODE_GO_GATEWAY_TOKEN=abc').ok, false, 'NAME=value')
        is(validateToken('"quoted-token-value"').ok, false, 'shell quotes')
        is(validateToken('x'.repeat(257)).ok, false, 'overlong')
        is(validateToken(42).ok, false, 'not a string')
        is(validateToken('  padded-token-value  ').ok, true, 'surrounding whitespace is trimmed')
      },
    },
    {
      name: 'the description reports the layer and the mode, never the value',
      async run() {
        const token = 'gateway-token-for-the-description'
        const credentials = fakeCredentials({ [REF]: verifierFor(token) })
        const facts = await describeGatewayToken({
          credentials,
          launchEnvironment: undefined,
          reference: REF,
          resolveToken: async () => verifierFor(token),
        })
        is(facts.configured, true)
        is(facts.mode, 'verifier')
        is(facts.source, 'store')
        is(facts.writable, true)
        is(facts.removable, true)
        is(facts.blockedBy, null)
        ok(!JSON.stringify(facts).includes(token), 'the token never reaches the description')
        ok(!JSON.stringify(facts).includes(verifierFor(token)), 'the verifier is not echoed either')
      },
    },
    {
      name: 'an environment token is reported as the shadowing layer',
      async run() {
        const token = 'environment-token-value'
        const facts = await describeGatewayToken({
          credentials: fakeCredentials(),
          launchEnvironment: { get: () => ({ value: token, source: 'process', path: null }) },
          reference: REF,
          resolveToken: async () => token,
        })
        is(facts.configured, true)
        is(facts.mode, 'plaintext')
        is(facts.removable, false)
        is(facts.blockedBy, 'launching-environment')
        is(facts.environment.source, 'process')
        equal(facts.environment.variable, REF)
      },
    },
    {
      name: 'no token reports not configured without inventing a store',
      async run() {
        const facts = await describeGatewayToken({
          credentials: undefined,
          launchEnvironment: undefined,
          reference: REF,
          resolveToken: async () => undefined,
        })
        is(facts.configured, false)
        is(facts.mode, null)
        is(facts.writable, false)
        is(facts.blockedBy, null)
      },
    },
  ],
}
