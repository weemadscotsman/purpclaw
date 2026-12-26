'use strict';
/**
 * lib/cli/node-resolver.js — §50 parse-stage backing for `--node` /
 * CURRENT_ANDROID_NODE (spec §48 dispatcher, recovery Phase 0 item 4).
 *
 * Transport resolution ONLY. Mesh vocabulary (§31 S25 LOCAL / DESKTOP LAN /
 * USB-PURP OFFLINE vs Kotlin HOME_ONLINE / SOVEREIGN_LOCAL / HYBRID_DEGRADED)
 * is Lane E territory — this module deliberately does not model it.
 *
 * Fail-closed: when an explicit --node value cannot be resolved, we return
 * { resolved: false } and the caller refuses to dispatch, rather than
 * silently falling back to desktop (truth law).
 */

function withScheme(value, like) {
  if (!value) return value;
  if (/^https?:\/\//i.test(value)) return value;
  // Match whatever scheme convention ctx.PORTS.api uses.
  return /^https?:\/\//i.test(String(like || '')) ? 'http://' + value : value;
}

/**
 * @param {string|null} spec   --node value: undefined | desktop | local | mobile | s25 | host:port | unix:@sock
 * @param {string} currentApi  ctx.PORTS.api — the desktop/local API base
 * @returns {{resolved: boolean, node: string, api?: string, reason?: string, transport?: string}}
 */
function resolve(spec, currentApi) {
  if (!spec || spec === 'desktop' || spec === 'local') {
    return { resolved: true, node: 'desktop', api: currentApi };
  }
  if (spec === 'mobile' || spec === 's25') {
    const envNode = process.env.CURRENT_ANDROID_NODE;
    if (!envNode) {
      return {
        resolved: false,
        node: 's25',
        reason: '--node ' + spec + ': CURRENT_ANDROID_NODE is not set (expected host:port or unix:@abstract-socket)',
      };
    }
    if (envNode.startsWith('unix:@')) {
      // Abstract unix socket — Android local IPC address form.
      // ctx.httpGet cannot speak this transport yet; resolved, but flagged.
      return { resolved: true, node: 's25', api: envNode, transport: 'unix-abstract' };
    }
    return { resolved: true, node: 's25', api: withScheme(envNode.replace(/^https?:\/\//i, ''), currentApi) };
  }
  if (/^[\w.-]+:\d+$/.test(spec) || spec.startsWith('unix:@') || /^https?:\/\//i.test(spec)) {
    return { resolved: true, node: spec, api: withScheme(spec, currentApi) };
  }
  return {
    resolved: false,
    node: spec,
    reason: 'unrecognized --node value: ' + spec + ' (use desktop | mobile | s25 | host:port)',
  };
}

module.exports = { resolve };
