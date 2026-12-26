'use strict';
/**
 * lib/telemetry/index.js — Public surface of the PurpClaw product-telemetry module.
 * Exports: init, shutdown, track, schema, scrubber, identity, consent, queue, heartbeat, uploader.
 * Strict pipeline (spec §11.2): validateEvent -> scrub -> consent.canEmit -> queue.enqueue.
 * Envelope (spec §5): every event becomes {schema_version, event_id, event_name, event_ts,
 *   uploaded_user_id, uploaded_install_id, surface, app_version, platform, payload, consent_state,
 *   sent_attempts}. Hashing happens at UPLOAD time (uploader.js), not at enqueue time.
 */
const crypto = require('crypto');
const path = require('path');
const schema = require('./event-schema');
const scrubber = require('./privacy-filter');
const identity = require('./identity');
const consent = require('./consent');
const queue = require('./queue');
const heartbeat = require('./heartbeat');
const uploader = require('./uploader');

const SCHEMA_VERSION = 'telemetry.envelope.v1';

let _init = null;

function newEventId() {
  return crypto.randomUUID();
}

// Build the on-disk envelope. Raw IDs stay here so salt rotation invalidates them.
// uploaded_* fields are computed at upload time from raw IDs + current salt.
function buildEnvelope(eventName, fields, ident, consentState) {
  const surface = (fields && fields.surface) || (_init && _init.surface) || 'cli';
  const payload = { ...(fields || {}) };
  // surface lives both at envelope top-level AND inside payload, per spec §5 + §4 payload rules
  const env = {
    schema_version: SCHEMA_VERSION,
    event_id: newEventId(),
    event_name: eventName,
    event_ts: new Date().toISOString(),
    anonymous_install_id: ident ? ident.anonymous_install_id : null,
    anonymous_user_id: ident ? ident.anonymous_user_id : null,
    surface,
    app_version: (_init && _init.appVersion) || 'unknown',
    platform: (_init && _init.platform) || process.platform,
    payload,
    consent_state: consentState,
    sent_attempts: 0,
  };
  return env;
}

function init({ surface, appVersion, platform, foregroundFn } = {}) {
  if (_init) return _init;
  if (!surface) throw new Error('telemetry init: surface required');

  const ident = identity.ensure();
  const consentState = consent.getConsent();

  // Heartbeat path: MUST go through validateEvent + scrub before queue (spec §11.2)
  const enrichedOnPing = (ping) => {
    if (!consent.canEmit('presence_ping')) return;
    let env;
    try {
      env = buildEnvelope('presence_ping', ping, ident, consentState);
      schema.validateEvent(env);
      const scrubbed = scrubber.scrub(env);
      if (!scrubbed) return;
      queue.enqueue(scrubbed);
    } catch (e) {
      // drop invalid pings silently — they should never have been built
      return;
    }
  };

  const stopHeartbeat = heartbeat.startHeartbeat({
    surface,
    getForegroundState: foregroundFn || (() => 'foreground'),
    onPing: enrichedOnPing,
  });

  const stopUploader = uploader.startUploader({
    endpoint: process.env.PURPCLAW_TELEMETRY_ENDPOINT,
    consent: consentState,
    identity: ident,
  });

  _init = {
    surface,
    appVersion,
    platform: platform || process.platform,
    identity: ident,
    consent: consentState,
    stopHeartbeat,
    stopUploader,
  };
  return _init;
}

function shutdown() {
  if (!_init) return;
  try { _init.stopHeartbeat && _init.stopHeartbeat(); } catch {}
  try { _init.stopUploader && _init.stopUploader(); } catch {}
  _init = null;
}

function track(eventName, fields = {}) {
  if (!eventName) throw new Error('no_event_name');
  const ident = identity.ensure();
  const consentState = consent.getConsent();
  const env = buildEnvelope(eventName, fields, ident, consentState);
  schema.validateEvent(env);
  const scrubbed = scrubber.scrub(env);
  if (!scrubbed) return { accepted: false, reason: 'scrub_failed' };
  if (!consent.canEmit(eventName)) return { accepted: false, reason: 'consent_denied' };
  return { accepted: true, ...queue.enqueue(scrubbed) };
}

module.exports = {
  init,
  shutdown,
  track,
  schema,
  scrubber,
  identity,
  consent,
  queue,
  heartbeat,
  uploader,
  buildEnvelope,
  SCHEMA_VERSION,
};
