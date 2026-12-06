/**
 * Credential facts a settings page may show, never a secret.
 *
 * The bridge and the local gateway both ask the same two questions about a
 * credential reference: is a usable value configured, and which layer supplies
 * it? Keeping the answer here means the API key and the gateway verifier cannot
 * start describing the same layering differently.
 *
 * @module dsh-llm-opencode-go/credential-status
 */

/**
 * What the launching environment says about one reference.
 *
 * The harness layers a reference: the launching environment beats the managed
 * store, which beats a `.env` file. A value the launching environment supplies
 * cannot be replaced or removed from inside a running process, and a value from
 * a `.env` file comes back the moment the store is cleared.
 *
 * @param {string} reference - the credential reference a page is asking about.
 * @param {object | undefined} snapshot - the launch-time environment snapshot.
 * @returns {{variable: string, present: boolean, source: string | null, path: string | null}} the facts.
 */
export function environmentFacts(reference, snapshot) {
  let found
  try {
    found = typeof snapshot?.get === 'function' ? snapshot.get(reference) : undefined
  } catch {
    found = undefined
  }
  if (found !== undefined && found !== null) {
    return {
      variable: reference,
      present: String(found.value ?? '').trim() !== '',
      source: typeof found.source === 'string' ? found.source : null,
      path: typeof found.path === 'string' ? found.path : null,
    }
  }
  // Without a snapshot the inherited environment is the only layer this process
  // can still see, and it is the same one the launcher would report.
  const raw = process.env[reference]
  const present = raw !== undefined && String(raw).trim() !== ''
  return {
    variable: reference,
    present,
    source: present ? 'process' : null,
    path: null,
  }
}

/**
 * The credential state as a UI-safe description, never a value.
 *
 * @param {object} input - what to describe.
 * @param {object | undefined} input.credentials - the credential seam.
 * @param {object | undefined} input.launchEnvironment - the launch-time environment snapshot.
 * @param {string} input.reference - the credential reference.
 * @returns {Promise<object>} the description the page renders.
 */
export async function describeCredential({ credentials, launchEnvironment, reference }) {
  const facts = environmentFacts(reference, launchEnvironment)
  if (credentials === undefined || typeof credentials.describe !== 'function') {
    return {
      reference,
      configured: false,
      source: undefined,
      writable: false,
      removable: false,
      blockedBy: 'no-store',
      environment: facts,
    }
  }
  let info
  try {
    info = await credentials.describe(reference)
  } catch (error) {
    return {
      reference,
      configured: false,
      writable: false,
      removable: false,
      blockedBy: 'no-store',
      error: error?.message ?? String(error),
      environment: facts,
    }
  }
  const source = info?.source ?? undefined
  const configured = info?.configured === true
  const blockedBy = facts.present && facts.source === 'process'
    ? 'launching-environment'
    : (!configured && facts.present && (facts.source === 'project-env' || facts.source === 'user-env'))
      ? 'env-file'
      : null
  return {
    reference,
    configured,
    source,
    writable: info?.writable === true,
    removable: configured && blockedBy === null,
    blockedBy,
    environment: facts,
  }
}
