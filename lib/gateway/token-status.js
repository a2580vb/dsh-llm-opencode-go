/**
 * The gateway token as a page may describe it.
 *
 * The gateway differs from the API key in one way that matters to a reader: a
 * managed token is stored as a verifier, not as the token itself, and an
 * external token can be supplied through the launching environment without ever
 * being written by this plugin. So the description starts from the shared
 * credential facts and adds the one fact only this feature has: whether the
 * effective value is a verifier or a plaintext token.
 *
 * @module dsh-llm-opencode-go/gateway/token-status
 */

import { describeCredential, environmentFacts } from '../credential-status.js'
import { tokenMode } from './token.js'

/**
 * Describe the gateway token without returning any part of its value.
 *
 * @param {object} input - what to describe.
 * @param {object | undefined} input.credentials - the credential seam.
 * @param {object | undefined} input.launchEnvironment - the launch-time environment snapshot.
 * @param {string} input.reference - the credential reference holding the verifier.
 * @param {() => Promise<string | undefined>} input.resolveToken - the effective value, including the environment fallback.
 * @returns {Promise<object>} the description the page renders.
 */
export async function describeGatewayToken({ credentials, launchEnvironment, reference, resolveToken }) {
  const facts = environmentFacts(reference, launchEnvironment)
  const base = await describeCredential({ credentials, launchEnvironment, reference })
  let raw
  try {
    raw = await resolveToken()
  } catch {
    raw = undefined
  }
  const effective = raw === undefined || raw === null ? undefined : String(raw).trim()
  const configured = effective !== undefined && effective !== ''
  // A value the launching environment supplies beats the store, even when the
  // store also holds one: clearing the store then removes nothing the route
  // reads. That is the same rule the API key's description follows.
  const blockedBy = facts.present && facts.source === 'process'
    ? 'launching-environment'
    : (!base.configured && facts.present && (facts.source === 'project-env' || facts.source === 'user-env'))
      ? 'env-file'
      : null
  return {
    reference,
    configured,
    source: base.configured ? base.source : (configured ? (facts.source ?? 'environment') : undefined),
    mode: configured ? tokenMode(effective) : null,
    writable: base.writable === true,
    // Clearing can only remove what the store holds; an environment value stays.
    removable: configured && base.configured === true && blockedBy === null,
    blockedBy,
    environment: facts,
  }
}
