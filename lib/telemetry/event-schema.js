'use strict';
/**
 * lib/telemetry/event-schema.js — PurpClaw product telemetry allow-list and envelope validator.
 * Privacy gate: rejects unknown event names AND unknown envelope fields BEFORE queue write.
 * No raw payload ever survives validateEvent unless it is in ALLOWED_FIELDS.
 */
const ALLOWED_EVENTS = new Set([
  // lifecycle (4)
  'app_install',
  'app_open',
  'session_started',
  'session_ended',
  // account/device (5)
  'account_created',
  'account_signed_in',
  'account_signed_out',
  'device_paired',
  'device_unpaired',
  // surface/provider (3)
  'surface_used',
  'provider_connected',
  'provider_disconnected',
  // product/feature (7)
  'chat_created',
  'work_session_started',
  'agent_spawned',
  'tool_invoked',
  'feature_opened',
  'feature_completed',
  'feature_failed',
  // reliability (2)
  'crash',
  'runtime_error',
  // presence (1)
  'presence_ping',
  // funnel (7)
  'onboarding_started',
  'onboarding_completed',
  'first_chat',
  'first_work_run',
  'first_agent_spawn',
  'second_day_return',
  'seventh_day_return',
]);

const ALLOWED_FIELDS = new Set([
  // envelope-level (spec §5) — these are required for every uploaded event
  'schema_version',
  'event_id',
  'event_name',
  'event_ts',
  'uploaded_user_id',
  'uploaded_install_id',
  'surface',
  'app_version',
  'platform',
  'payload',
  'consent_state',
  'sent_attempts',
  // on-disk raw IDs (spec §5.2) — stored unhashed so salt rotation invalidates them.
  // NEVER uploaded: uploader.js strips these and replaces with uploaded_user_id /
  // uploaded_install_id (hashed with current salt).
  'anonymous_user_id',
  'anonymous_install_id',
  // payload-level fields allowed by spec §4 (required + optional, flattened for client use)
  // lifecycle
  'mode', 'duration_ms', 'end_reason', 'installer_step', 'installer_receipt_id',
  // account/device
  'signin_kind', 'peer_surface', 'pair_kind', 'pair_id', 'reason', 'invite_source',
  // surface/provider
  'route', 'provider', 'model_family',
  // product/feature
  'goal_class', 'agent_role', 'tool_name', 'result_class', 'feature_id', 'outcome', 'error_class',
  'agent_id',
  // reliability
  'service', 'severity', 'fingerprint', 'stack_first_frame',
  // presence
  'interval_class',
]);

const EVENT_REQUIRED_FIELDS = {
  // lifecycle
  app_install: ['surface', 'app_version'],
  app_open: ['surface'],
  session_started: ['surface', 'session_kind'],
  session_ended: ['surface', 'session_kind', 'duration_ms'],
  // account/device
  account_created: ['surface'],
  account_signed_in: ['surface', 'signin_kind'],
  account_signed_out: ['surface'],
  device_paired: ['surface', 'peer_surface', 'pair_kind'],
  device_unpaired: ['surface', 'peer_surface'],
  // surface/provider
  surface_used: ['surface'],
  provider_connected: ['provider', 'surface'],
  provider_disconnected: ['provider', 'surface'],
  // product/feature
  chat_created: ['surface', 'mode'],
  work_session_started: ['surface', 'goal_class'],
  agent_spawned: ['agent_id', 'surface', 'goal_class'],
  tool_invoked: ['tool_name', 'surface', 'result_class'],
  feature_opened: ['feature_id', 'surface'],
  feature_completed: ['feature_id', 'surface', 'duration_ms'],
  feature_failed: ['feature_id', 'surface', 'error_class'],
  // reliability
  crash: ['surface', 'service', 'severity', 'fingerprint'],
  runtime_error: ['surface', 'service', 'error_class', 'severity'],
  // presence
  presence_ping: ['surface', 'interval_class'],
  // funnel
  onboarding_started: ['surface'],
  onboarding_completed: ['surface'],
  first_chat: ['surface'],
  first_work_run: ['surface'],
  first_agent_spawn: ['agent_id', 'surface'],
  second_day_return: ['surface'],
  seventh_day_return: ['surface'],
};

const MAX_STRING_LEN = 256;

function validateEvent(event) {
  if (!event || typeof event !== 'object') throw new Error('event must be an object');
  const name = event.event_name;
  if (typeof name !== 'string' || !ALLOWED_EVENTS.has(name)) {
    throw new Error(`event_name not in allow-list: ${name}`);
  }
  for (const field of Object.keys(event)) {
    // skip 'payload' itself — its inner keys are validated separately below
    if (field === 'payload') continue;
    if (!ALLOWED_FIELDS.has(field)) throw new Error(`field not in allow-list: ${field}`);
  }
  // Validate inner payload keys against the allow-list too (defense in depth)
  if (event.payload && typeof event.payload === 'object') {
    for (const field of Object.keys(event.payload)) {
      if (!ALLOWED_FIELDS.has(field)) throw new Error(`payload field not in allow-list: ${field}`);
    }
  }
  // Required-field check: read from BOTH the envelope top-level AND event.payload,
  // because payload-level fields (spec §4) live inside .payload but the validator
  // doesn't care about the storage layout — only that the values exist.
  const required = EVENT_REQUIRED_FIELDS[name] || [];
  for (const field of required) {
    const val = event[field] !== undefined ? event[field] : (event.payload ? event.payload[field] : undefined);
    if (val === undefined || val === null || val === '') {
      throw new Error(`required field missing for ${name}: ${field}`);
    }
  }
  return true;
}

function envelope(parts = {}) {
  if (!parts || typeof parts !== 'object') throw new Error('envelope parts must be an object');
  const built = {};
  for (const field of Object.keys(parts)) {
    if (!ALLOWED_FIELDS.has(field)) continue;
    const val = parts[field];
    if (typeof val === 'string' && val.length > MAX_STRING_LEN) {
      built[field] = val.slice(0, MAX_STRING_LEN) + '...';
    } else if (val !== undefined && val !== null) {
      built[field] = val;
    }
  }
  if (built.app_version) {
    const v = String(built.app_version);
    built.app_version = v.length > 64 ? v.slice(0, 64) : v;
  }
  validateEvent({ ...built, event_name: built.event_name || 'presence_ping' });
  return built;
}

module.exports = {
  ALLOWED_EVENTS,
  ALLOWED_FIELDS,
  EVENT_REQUIRED_FIELDS,
  MAX_STRING_LEN,
  validateEvent,
  envelope,
};
