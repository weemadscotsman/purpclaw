'use strict';
/**
 * lib/telemetry/heartbeat.js — Adaptive presence pinger.
 * foreground 60s | background 5min | idle 30min.
 * Server treats presence as active if last_ping < 180s.
 */
const INTERVALS = { foreground: 60_000, background: 5 * 60_000, idle: 30 * 60_000 };

function startHeartbeat({ surface, sessionId, getForegroundState, onPing } = {}) {
  if (!surface) throw new Error('heartbeat start: surface required');
  if (typeof getForegroundState !== 'function') getForegroundState = () => 'foreground';
  let stopped = false;
  let currentState = null;
  let timer = null;

  function getInterval(state) { return INTERVALS[state] || INTERVALS.foreground; }

  function tick() {
    if (stopped) return;
    const state = getForegroundState() || 'foreground';
    if (state !== currentState) {
      currentState = state;
    }
    const interval = getInterval(state);
    const ping = {
      event_name: 'presence_ping',
      timestamp: new Date().toISOString(),
      surface,
      session_id: sessionId || null,
      foreground_state: state,
      interval_ms: interval,
    };
    try { onPing && onPing(ping); } catch {}
    timer = setTimeout(tick, interval);
    timer.unref?.();
  }

  timer = setTimeout(tick, 1000);
  timer.unref?.();
  return function stop() {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

module.exports = { startHeartbeat, INTERVALS };
