/**
 * The local gateway's access token: generate it, keep only a verifier, compare
 * in constant time.
 *
 * The gateway must be able to tell a correct token from a wrong one without
 * keeping the token. So a generated token is shown to its reader once and only
 * its SHA-256 verifier is stored; a request is checked by hashing what it
 * presented and comparing that digest. The stored value carries a `sha256:`
 * prefix so a verifier can never be mistaken for a token, and a deployment that
 * supplies a plaintext token through its environment is still accepted: both
 * sides are hashed before the comparison, so the comparison is over equal-length
 * bytes and leaks nothing about which prefix matched.
 *
 * @module dsh-llm-opencode-go/gateway/token
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/** The stored-value prefix that marks a SHA-256 verifier. */
export const TOKEN_PREFIX = 'sha256:'

/** A token shorter than this is not worth calling a secret. */
export const TOKEN_MIN_CHARS = 16

/** A token longer than this is a paste accident, not a credential. */
export const TOKEN_MAX_CHARS = 256

/** The digest a store holds: `sha256:` followed by 64 lowercase hex digits. */
const VERIFIER = /^sha256:[0-9a-f]{64}$/

/** A token an HTTP header can carry: printable ASCII, no whitespace. */
const HEADER_SAFE = /^[\x21-\x7e]+$/

/**
 * A fresh token: 256 random bits, URL-safe.
 *
 * 32 bytes rather than 16 because this value is the only thing between a LAN
 * client (once the gateway is bound beyond loopback) and the account's quota.
 *
 * @returns {string} the token to show once.
 */
export function generateToken() {
  return randomBytes(32).toString('base64url')
}

/**
 * The value stored for a token: its SHA-256 verifier.
 *
 * @param {string} token - the token that was shown.
 * @returns {string} `sha256:<hex>`.
 */
export function verifierFor(token) {
  return `${TOKEN_PREFIX}${createHash('sha256').update(String(token), 'utf8').digest('hex')}`
}

/**
 * Whether a stored value is already a verifier.
 *
 * @param {unknown} value - a value read from the credential store or the environment.
 * @returns {boolean} true for a well-formed `sha256:<hex>` value.
 */
export function isVerifier(value) {
  return typeof value === 'string' && VERIFIER.test(value)
}

/**
 * Whether a stored value is a verifier or a plaintext token.
 *
 * `null` means nothing is configured. The distinction is reported to the page so
 * a reader can tell "the plugin stores only a verifier" apart from "the
 * launching environment supplies a token".
 *
 * @param {unknown} value - the stored value.
 * @returns {'verifier' | 'plaintext' | null} how the value is kept.
 */
export function tokenMode(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  return isVerifier(value.trim()) ? 'verifier' : 'plaintext'
}

/**
 * Compare a presented token with the stored verifier.
 *
 * Both paths hash the expected side before comparing, so a plaintext token in
 * the environment and a stored verifier are checked with the same fixed-length
 * operation. A malformed verifier is a refusal, not a crash.
 *
 * @param {string} presented - the token a request carried.
 * @param {string} stored - the verifier or plaintext token on file.
 * @returns {boolean} whether the request may proceed.
 */
export function verifyToken(presented, stored) {
  if (typeof presented !== 'string' || presented === '') return false
  if (typeof stored !== 'string' || stored.trim() === '') return false
  const expected = isVerifier(stored.trim())
    ? stored.trim().slice(TOKEN_PREFIX.length)
    : createHash('sha256').update(stored.trim(), 'utf8').digest('hex')
  if (!/^[0-9a-f]{64}$/.test(expected)) return false
  const actual = createHash('sha256').update(presented, 'utf8').digest()
  const expectedBytes = Buffer.from(expected, 'hex')
  return actual.length === expectedBytes.length && timingSafeEqual(actual, expectedBytes)
}

/**
 * Check a token before it becomes a verifier.
 *
 * The rules are the ones the configuration page applies to the API key, plus a
 * floor: a short token is easier to guess, and this value is the gateway's only
 * authentication. A generated token is 43 characters; 16 is the floor for one a
 * reader types.
 *
 * @param {unknown} raw - the submitted value.
 * @returns {{ok: true, token: string} | {ok: false, message: string}} the verdict.
 */
export function validateToken(raw) {
  if (typeof raw !== 'string') return { ok: false, message: 'the gateway token must be a string' }
  const token = raw.trim()
  if (token === '') return { ok: false, message: 'the gateway token must not be empty' }
  if (token.length < TOKEN_MIN_CHARS) {
    return { ok: false, message: `the gateway token must be at least ${String(TOKEN_MIN_CHARS)} characters` }
  }
  if (token.length > TOKEN_MAX_CHARS) {
    return { ok: false, message: `the gateway token must be at most ${String(TOKEN_MAX_CHARS)} characters` }
  }
  if (!HEADER_SAFE.test(token)) {
    return { ok: false, message: 'the gateway token must be printable ASCII with no whitespace (an HTTP header value)' }
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
    return { ok: false, message: 'paste the token alone, not an "NAME=value" environment line' }
  }
  if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
    return { ok: false, message: 'paste the token without shell quotes' }
  }
  return { ok: true, token }
}
