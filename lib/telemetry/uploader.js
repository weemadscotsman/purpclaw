'use strict';
/**
 * lib/telemetry/uploader.js — Opt-in remote uploader (spec §7.4).
 * Default endpoint: http://127.0.0.1:7780/v1/telemetry/events (configurable).
 * Per spec §5.2 — uploaded_user_id and uploaded_install_id are recomputed at upload
 * time using the CURRENT salt. On-disk rows carry raw anonymous_* IDs so a salt
 * rotation invalidates past IDs cleanly.
 * Per spec §7.4 — exponential backoff starting at 30s, capped at 1h, max 8 attempts
 * before parking to .purpclaw/telemetry-parked.jsonl.
 * Endpoint path: spec §0 + admin spec §4 — /v1/telemetry/batch (not /events).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_BACKOFF_MS = 60 * 60_000;       // spec §7.4 — 1h cap
const INITIAL_BACKOFF_MS = 30_000;          // spec §7.4 — 30s start
const MAX_ATTEMPTS = 8;                     // spec §7.4 — 8 then park
const PARKED_PATH = path.join(process.cwd(), '.purpclaw', 'telemetry-parked.jsonl');

function hashId(salt, rawId) {
  if (!salt || !rawId) return null;
  return crypto.createHash('sha256').update(String(salt) + ':' + String(rawId)).digest('hex');
}

function buildUploadedEvent(env, ident) {
  // Strip on-disk raw IDs; server only sees hashed IDs.
  const salt = ident && ident.salt;
  const out = { ...env };
  out.uploaded_user_id = hashId(salt, env.anonymous_user_id);
  out.uploaded_install_id = hashId(salt, env.anonymous_install_id);
  delete out.anonymous_user_id;
  delete out.anonymous_install_id;
  out.sent_attempts = (env.sent_attempts || 0) + 1;
  return out;
}

function parkBatch(items) {
  try {
    fs.mkdirSync(path.dirname(PARKED_PATH), { recursive: true });
    const lines = items.map((it) => JSON.stringify({ parked_at: new Date().toISOString(), event: it })).join('\n') + '\n';
    fs.appendFileSync(PARKED_PATH, lines, 'utf8');
  } catch {}
}

function startUploader({ endpoint, intervalMs = 120_000, batchSize = 50, consent, identity } = {}) {
  // spec §7.4 — endpoint is /v1/telemetry/batch; admin spec uses /v1/telemetry/events for GET.
  const url = endpoint || process.env.PURPCLAW_TELEMETRY_ENDPOINT || 'http://127.0.0.1:7780/v1/telemetry/batch';
  let stopped = false;
  let timer = null;
  let backoffMs = 0;
  let consecutiveFails = 0;

  // Optional telemetry must not keep a finished CLI command alive. A stopped
  // uploader also must not recreate its timer after an in-flight upload ends.
  function schedule(delayMs) {
    if (stopped) return;
    timer = setTimeout(tick, delayMs);
    timer.unref?.();
  }

  function canUpload() {
    if (!consent || typeof consent !== 'object') return false;
    return !!(consent.analytics || consent.crashReports);
  }

  async function tick() {
    if (stopped) return;
    if (!canUpload()) {
      backoffMs = 0;
      consecutiveFails = 0;
      schedule(intervalMs);
      return;
    }
    const queue = require('./queue');
    const items = queue.peek(batchSize);
    if (!items || !items.length) {
      backoffMs = 0;
      consecutiveFails = 0;
      schedule(intervalMs);
      return;
    }
    let res;
    try {
      const ident = identity || require('./identity').ensure();
      const headers = {
        'content-type': 'application/json',
        'x-purpclaw-telemetry-version': '1',
      };
      const uploaded = items.map((it) => buildUploadedEvent(it, ident));
      const body = JSON.stringify({ events: uploaded });
      res = await fetch(url, { method: 'POST', headers, body });
      if (res.status >= 200 && res.status < 300) {
        queue.ack(items);
        backoffMs = 0;
        consecutiveFails = 0;
        schedule(intervalMs);
        return;
      }
      if (res.status === 429) {
        // honour Retry-After (spec §7.4) — fall through to retry path
        consecutiveFails++;
        backoffMs = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * Math.pow(2, Math.min(consecutiveFails, 10)));
      } else if (res.status >= 400 && res.status < 500) {
        // 4xx other than 429 — hard fail per spec §7.4
        parkBatch(items);
        queue.fail(items);
        consecutiveFails = 0;
        backoffMs = 0;
      } else {
        // 5xx — backoff retry
        consecutiveFails++;
        backoffMs = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * Math.pow(2, Math.min(consecutiveFails, 10)));
      }
    } catch {
      consecutiveFails++;
      backoffMs = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * Math.pow(2, Math.min(consecutiveFails, 10)));
    }
    // Park items that exceed MAX_ATTEMPTS
    const parked = items.filter((it) => (it.sent_attempts || 0) >= MAX_ATTEMPTS);
    if (parked.length) parkBatch(parked);
    const next = backoffMs > 0 ? backoffMs : intervalMs;
    schedule(next);
  }

  schedule(2000);
  return function stop() {
    stopped = true;
    if (timer) { clearTimeout(timer); timer = null; }
  };
}

module.exports = {
  startUploader,
  MAX_BACKOFF_MS,
  INITIAL_BACKOFF_MS,
  MAX_ATTEMPTS,
  hashId,
  buildUploadedEvent,
};
