'use strict';
/**
 * lib/telemetry/consent.js — Consent state machine.
 * Stored in .purpclaw/telemetry_consent.json (SEPARATE from identity).
 * OFF is the default for fresh installs.
 */
const fs = require('fs');
const path = require('path');

const CATEGORIES = new Set(['analytics', 'crashReports', 'extendedDiagnostics']);

const EVENT_CLASSIFICATION = {
  // lifecycle
  app_install: 'analytics',
  app_open: 'analytics',
  session_started: 'analytics',
  session_ended: 'analytics',
  // account/device
  account_created: 'analytics',
  account_signed_in: 'analytics',
  account_signed_out: 'analytics',
  device_paired: 'analytics',
  device_unpaired: 'analytics',
  // surface/provider
  surface_used: 'analytics',
  provider_connected: 'analytics',
  provider_disconnected: 'analytics',
  // product/feature
  chat_created: 'analytics',
  work_session_started: 'analytics',
  agent_spawned: 'analytics',
  tool_invoked: 'analytics',
  feature_opened: 'analytics',
  feature_completed: 'analytics',
  feature_failed: 'analytics',
  // reliability — INDEPENDENT gate per spec §3
  crash: 'crashReports',
  runtime_error: 'crashReports',
  // presence
  presence_ping: 'analytics',
  // funnel
  onboarding_started: 'analytics',
  onboarding_completed: 'analytics',
  first_chat: 'analytics',
  first_work_run: 'analytics',
  first_agent_spawn: 'analytics',
  second_day_return: 'analytics',
  seventh_day_return: 'analytics',
};

function consentPath() {
  const dir = process.env.PURPCLAW_STATE_DIR || path.join(path.resolve(__dirname, '..', '..'), '.purpclaw');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'telemetry_consent.json');
}

function defaultState() {
  return { analytics: false, crashReports: false, extendedDiagnostics: false };
}

function getConsent() {
  const fp = consentPath();
  if (!fs.existsSync(fp)) return defaultState();
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    return {
      analytics: !!parsed.analytics,
      crashReports: !!parsed.crashReports,
      extendedDiagnostics: !!parsed.extendedDiagnostics,
    };
  } catch {
    return defaultState();
  }
}

function setConsent(partial) {
  const current = getConsent();
  const next = { ...current };
  for (const key of Object.keys(partial || {})) {
    if (CATEGORIES.has(key)) next[key] = !!partial[key];
  }
  const fp = consentPath();
  const tmp = `${fp}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, fp);
  return next;
}

function canEmit(eventName) {
  if (!eventName) return false;
  const category = EVENT_CLASSIFICATION[eventName];
  if (!category) return false;
  const state = getConsent();
  return !!state[category];
}

module.exports = { getConsent, setConsent, canEmit, EVENT_CLASSIFICATION, CATEGORIES };
