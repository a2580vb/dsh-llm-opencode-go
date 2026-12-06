/**
 * The gateway's model listing, in the two shapes a client may ask for.
 *
 * The rows come from the catalog this plugin already built, not from a second
 * read of the service. That is what keeps the gateway and the model picker
 * agreeing about which models exist, which are hidden, and which are variants.
 * An OpenAI-shaped row carries the extra capacity and protocol facts a DSH
 * instance pointed at this gateway needs to discover it; an OpenAI SDK ignores
 * fields it does not know, so the same row serves both readers.
 *
 * @module dsh-llm-opencode-go/gateway/models
 */

import { PROTOCOLS, normalizeProtocol } from '../config.js'

/**
 * The discovery `api` key for each protocol this adapter speaks.
 *
 * `/models` names the Messages API `messages`, not `anthropic`; the gateway
 * keeps that spelling so a second DSH instance reads the row exactly as it
 * reads the service's own answer.
 */
const API_KEYS = Object.freeze({
  [PROTOCOLS.CHAT]: 'chat-completions',
  [PROTOCOLS.RESPONSES]: 'responses',
  [PROTOCOLS.ANTHROPIC]: 'messages',
})

/**
 * A harness modality in the MIME vocabulary discovery uses.
 *
 * `harnessModalities()` reads the service's MIME list into `text`/`image`/…,
 * so a row leaving here has to travel back the other way. One representative
 * MIME per family is enough: the catalog only asks whether the family is
 * present, not which codec it is.
 */
const MODALITY_MIMES = Object.freeze({
  text: 'text',
  image: 'image/png',
  pdf: 'application/pdf',
  audio: 'audio/mpeg',
  video: 'video/mp4',
})

/** The discovery `api` keys for one record's protocol list, without duplicates. */
function apiKeys(protocols) {
  const keys = []
  for (const raw of protocols ?? []) {
    const protocol = normalizeProtocol(raw)
    const key = protocol === undefined ? undefined : API_KEYS[protocol]
    if (key !== undefined && !keys.includes(key)) keys.push(key)
  }
  return keys
}

/** The MIME input modalities for a harness modality list, or undefined. */
function modalities(inputModalities) {
  if (!Array.isArray(inputModalities) || inputModalities.length === 0) return undefined
  const mimes = []
  for (const modality of inputModalities) {
    const mime = MODALITY_MIMES[modality]
    if (mime !== undefined && !mimes.includes(mime)) mimes.push(mime)
  }
  return mimes.length === 0 ? undefined : { input: mimes }
}

/** Whether a snapshot row is a variant offered as its own model id. */
function isVariant(row) {
  return row?.variant !== null && row?.variant !== undefined
}

/** One snapshot row as an OpenAI model object, with discovery extras. */
function modelRow(row, config) {
  const api = apiKeys(row.protocols)
  const mimes = modalities(row.inputModalities)
  const efforts = Array.isArray(row.efforts) ? row.efforts : []
  const limit = {
    ...(Number.isInteger(row.contextWindow) ? { context: row.contextWindow } : {}),
    ...(Number.isInteger(row.maxTokens) ? { output: row.maxTokens } : {}),
  }
  return {
    id: row.id,
    object: 'model',
    created: 0,
    owned_by: config.provider,
    name: row.name ?? row.id,
    ...(Object.keys(limit).length === 0 ? {} : { limit }),
    ...(mimes === undefined ? {} : { modalities: mimes }),
    ...(row.reasoning === true && efforts.length > 0
      ? { capabilities: { reasoning: { supported: true, effort: [...efforts] } } }
      : {}),
    ...(api.length === 0 ? {} : { api }),
  }
}

/**
 * Every model this gateway offers, listed in the order the catalog holds.
 *
 * Hidden models stay out: a listing is a menu, and a hidden model was hidden by
 * this deployment. A direct call naming one is still forwarded — the same rule
 * the adapter follows — so hiding never makes a model unreachable.
 *
 * @param {object} snapshot - the adapter's catalog snapshot.
 * @param {object} config - the resolved plugin configuration.
 * @returns {object[]} OpenAI-shaped model rows.
 */
export function listedModels(snapshot, config) {
  const rows = []
  for (const row of snapshot?.models ?? []) {
    if (row?.hidden === true) continue
    if (config.gatewayExposeVariants !== true && isVariant(row)) continue
    rows.push(modelRow(row, config))
  }
  return rows.sort((left, right) => left.id.localeCompare(right.id))
}

/**
 * The OpenAI `GET /v1/models` answer.
 *
 * @param {object} snapshot - the catalog snapshot.
 * @param {object} config - the resolved plugin configuration.
 * @returns {{object: string, data: object[]}} the list.
 */
export function openAiModelList(snapshot, config) {
  return { object: 'list', data: listedModels(snapshot, config) }
}

/**
 * The Anthropic `GET /v1/models` answer.
 *
 * The Messages API names the fields differently. A client that sends
 * `anthropic-version` gets this shape; everyone else gets the OpenAI one, which
 * is also the shape a second DSH instance discovers.
 *
 * @param {object} snapshot - the catalog snapshot.
 * @param {object} config - the resolved plugin configuration.
 * @returns {{data: object[], has_more: boolean, first_id: string | null, last_id: string | null}} the list.
 */
export function anthropicModelList(snapshot, config) {
  const data = listedModels(snapshot, config).map((row) => ({
    type: 'model',
    id: row.id,
    display_name: row.name,
    created_at: '1970-01-01T00:00:00.000Z',
  }))
  return {
    data,
    has_more: false,
    first_id: data.length === 0 ? null : data[0].id,
    last_id: data.length === 0 ? null : data[data.length - 1].id,
  }
}
