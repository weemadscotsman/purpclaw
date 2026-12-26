'use strict';
/**
 * lib/browse-policy.js — the canonical BROWSE CONTROL PLANE for PurpClaw.
 *
 * WHY THIS FILE EXISTS
 *   Three sibling modules each held a piece of "may the browser go there":
 *   permission-manager decided on TOOL tiers, approval-queue matched regexes
 *   against dangerous COMMANDS, browser-memory remembered outcomes. None of
 *   them answered the question that actually matters for browsing — where is
 *   the egress going, and who decided. A browser can navigate to
 *   http://169.254.169.254/ or http://10.0.0.5/ and every one of those tiers
 *   says fine, because the tool name is still just `browser_open`.
 *
 * WHAT THIS FILE OWNS
 *   URL-shaped authority for every browse tool call. One evaluate() answers
 *   ALLOW | DENY | ASK with a machine-readable code, and it is the only place
 *   that answer is minted. Surfaces (CLI, HTTP, MCP, Sam/XiaoZhi, subagents)
 *   consume the verdict; they never re-implement it.
 *
 * WHY THE DEFAULT IS FAIL-SAFE
 *   A control plane that opens by default is not a control plane. Out of the
 *   box, with ZERO operator setup, this policy:
 *     - denies every non-http(s) scheme (file:, data:, javascript:, ws:, …)
 *     - denies private / loopback / link-local / CGNAT / multicast egress,
 *       including loopback, because a browser that can reach 127.0.0.1 on
 *       demand can reach every unauthenticated service the agent's own machine
 *       exposes — that is the whole SSRF-to-localhost payload
 *     - denies cloud metadata endpoints unconditionally — allowHost() cannot
 *       re-open them, because an agent that reads instance credentials off
 *       169.254.169.254 has escaped the machine, not used the browser
 *     - denies credentials embedded in the URL (http://u:p@host)
 *     - honours the operator's permission profile for the tool tier, so this
 *       module never widens what permission-manager already restricts
 *     - refuses any URL it cannot parse
 *   Serving a local artifact on 127.0.0.1 and opening it is therefore a
 *   deliberate act: allowHost('127.0.0.1') once, in this state dir, visible in
 *   the audit trail and revocable in the same call. Opting in is the point; a
 *   control plane that cannot be opened by hand is not one.
 *
 * WHY DENY MUST BE UNAMBIGUOUS
 *   The caller enforces, this module decides, so a refusal has to survive any
 *   caller-side sloppiness. A verdict therefore carries:
 *     decision  'ALLOW' | 'DENY' | 'ASK'   — the human/surface-facing answer
 *     blocked   true iff decision === 'DENY' — the caller-facing answer, so a
 *                                            naive `if (verdict.blocked)` gate
 *                                            cannot accidentally treat ASK as
 *                                            a refusal, nor ALLOW as a pass
 *     code      stable identifier (see CODES) so callers switch on identity
 *               instead of matching English strings
 *     reason    one sentence for a human, safe to log or send to a surface
 *   ASK is deliberately NOT a block: it means "route this through the existing
 *   approval flow", exactly as browse behaved before this file existed. Only
 *   DENY is an instruction the caller must obey unconditionally.
 *
 * WHY EVERY FILESYSTEM TOUCH IS WRAPPED
 *   This module runs inside tool dispatch. A read-only disk, a locked file, a
 *   deleted state dir or a full volume must never break a browse call, so all
 *   persistence degrades to in-memory defaults and every read is
 *   try/catch-wrapped. The one exception is deliberate and is itself a
 *   refusal: if evaluating throws internally, the catch-all verdict is DENY
 *   (INTERNAL_ERROR) rather than ALLOW. A bug in the gate must never open it.
 *
 * STATE
 *   <DATA_ROOT>/browse/policy.json   the policy document (load/save/ensure)
 *   <DATA_ROOT>/browse/audit.jsonl   append-only decision trail (capped)
 *   <DATA_ROOT>/browse/session.json  live browser identity for affinity
 *   <DATA_ROOT>/browse/usage.json    budget window counters
 *   All paths derive from lib/paths.js DATA_ROOT, so PURPCLAW_DATA /
 *   PURPCLAW_STATE_DIR relocate state for tests and sandboxes.
 *
 * USAGE
 *   const BROWSE = require('./browse-policy');
 *
 *   const v = BROWSE.evaluate({ tool: 'browser_open', url: 'https://example.com' });
 *   if (v.blocked) return { ok: false, error: v.reason, code: v.code };
 *
 *   // or let it build the tool-result shape itself
 *   const gate = BROWSE.enforce({ tool: 'browser_click', url });
 *   if (!gate.ok) return gate;
 *
 *   BROWSE.setKillSwitch(true, 'incident 4412 — egress looks wrong');
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_ROOT = require('./paths').DATA_ROOT;

// Glob matching is shared with permission-manager so host patterns behave the
// same as tool patterns on every surface (`*.corp.example`, `?`, exact).
const globMatch = require('./permission-manager').match;

// ── paths ──────────────────────────────────────────────────────────────────
// Resolved once at load: the state root is process-wide configuration, and a
// mid-flight relocation would silently split the audit trail in two.

const BROWSE_DIR = path.join(DATA_ROOT, 'browse');
const POLICY_FILE = path.join(BROWSE_DIR, 'policy.json');
const AUDIT_FILE = path.join(BROWSE_DIR, 'audit.jsonl');
const SESSION_FILE = path.join(BROWSE_DIR, 'session.json');
const USAGE_FILE = path.join(BROWSE_DIR, 'usage.json');

const POLICY_VERSION = 1;

// The audit trail is a diagnostic, not an archive. It is capped like the
// receipt log in browser-memory.js so a long-lived daemon cannot fill a disk
// with decisions nobody will read; half is dropped on overflow, which keeps
// recent history while bounding the file.
const MAX_AUDIT_ENTRIES = 1000;
const DEFAULT_AUDIT_LIMIT = 50;
const MAX_REASON_LEN = 400;
const MAX_URL_LEN = 512;

// ── default policy ─────────────────────────────────────────────────────────

/**
 * The shipped policy. Usable with no operator setup and still fail-safe: it
 * allows ordinary public http(s) browsing plus PurpClaw's own loopback
 * artifacts, and refuses everything else until an operator says otherwise.
 *
 * @type {Readonly<object>}
 */
const DEFAULT_POLICY = Object.freeze({
  version: POLICY_VERSION,

  // Panic button. Lives in the policy document rather than in memory so an
  // operator engaging it from the CLI stops every process that consults it.
  killSwitch: Object.freeze({ on: false, reason: null, engagedAt: null, engagedBy: null }),

  // Anything outside these schemes can execute in the page's own origin
  // (data:, javascript:) or escape the HTTP model entirely (file:, ftp:).
  schemes: Object.freeze(['http:', 'https:']),

  // Operator opt-ins. Empty on purpose: private and loopback egress is refused
  // until someone opens it deliberately. The local-artifact workflow (serving
  // on 127.0.0.1 and opening it) therefore needs one explicit
  // allowHost('127.0.0.1') rather than working by default — which is the
  // correct trade, because a browser that can reach loopback by default can
  // reach every unauthenticated service the agent's own machine exposes.
  allowHosts: Object.freeze([]),

  // Operator denials. A denied host also denies its subdomains.
  denyHosts: Object.freeze([]),

  // Private ranges an operator has explicitly opened (e.g. a lab LAN).
  allowPrivateHosts: Object.freeze([]),

  // Refused before any allow-list is consulted: these hand out cloud
  // credentials to anything that asks. allowHost() must not resurrect them.
  hardDenyHosts: Object.freeze([
    '169.254.169.254',
    'metadata.google.internal',
    'metadata.goog',
    '100.100.100.200',
    'fd00:ec2::254',
  ]),

  // u:p@host leaks credentials into logs, history and referrers. Deny outright.
  blockCredentialsInUrl: true,

  // Tool tier. Honoured, never widened: this module can only ever be as
  // permissive as permission-manager already is for the same tool.
  profile: 'standard',

  // An operator-typed call clears an ASK (not a DENY). This mirrors
  // permission-manager.canExecute so the two cannot disagree.
  operatorInitiatedClearsAsk: true,

  // Operator denials are sticky even for operator-initiated calls: a deny list
  // exists precisely to stop the same site being re-reached by another route.
  operatorInitiatedClearsDeny: false,

  // Budget: counters reset every `maxMs`, allowing `maxCalls` allowed calls and
  // `maxHosts` distinct hosts inside that window. Disabled until an operator
  // calls setBudget(), so shipping a default cap cannot throttle real work.
  budget: Object.freeze({
    enabled: false,
    maxCalls: 0,
    maxHosts: 0,
    maxMs: 60000,
  }),

  // Whether evaluate() files non-ALLOW verdicts into the audit trail. On by
  // default: a control plane nobody can audit is a control plane nobody can
  // debug after an incident.
  auditDecisions: true,

  session: Object.freeze({
    // Whether a caller that presents a stale browserId is refused. On: acting
    // on a handle from a browser that no longer exists is how clicks land on
    // the wrong page.
    enforceAffinity: true,
  }),
});

/**
 * Stable verdict codes. Callers switch on these; the reason strings are prose
 * and are allowed to improve without breaking anyone.
 * @type {Readonly<Object<string,string>>}
 */
const CODES = Object.freeze({
  // DENY
  KILL_SWITCH: 'KILL_SWITCH',
  STALE_SESSION: 'STALE_SESSION',
  BUDGET_EXHAUSTED: 'BUDGET_EXHAUSTED',
  URL_UNPARSEABLE: 'URL_UNPARSEABLE',
  SCHEME_NOT_ALLOWED: 'SCHEME_NOT_ALLOWED',
  CREDENTIALS_IN_URL: 'CREDENTIALS_IN_URL',
  HOST_DENIED: 'HOST_DENIED',
  HARD_DENIED: 'HARD_DENIED',
  PRIVATE_EGRESS: 'PRIVATE_EGRESS',
  PROFILE_DENY: 'PROFILE_DENY',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  // ASK
  PROFILE_ASK: 'PROFILE_ASK',
  // ALLOW
  ALLOWED_HOST: 'ALLOWED_HOST',
  ALLOWED_PROFILE: 'ALLOWED_PROFILE',
  ALLOWED_OPERATOR: 'ALLOWED_OPERATOR',
});

// ── small helpers ──────────────────────────────────────────────────────────

function clone(value) {
  try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
}

/**
 * Merge an operator document over a base policy. Nested plain objects merge
 * key-by-key so a partial edit (e.g. only `killSwitch`) cannot blank out
 * unrelated defaults, while unknown keys are preserved verbatim — save() then
 * load() is a true round trip of whatever the caller stored.
 */
function mergePolicy(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) return clone(base);
  const out = { ...base, ...override };
  for (const key of ['killSwitch', 'budget', 'session']) {
    if (override[key] && typeof override[key] === 'object' && !Array.isArray(override[key])
      && base[key] && typeof base[key] === 'object') {
      out[key] = { ...base[key], ...override[key] };
    }
  }
  return out;
}

function asList(value) {
  if (Array.isArray(value)) return value.filter(v => typeof v === 'string');
  if (typeof value === 'string' && value) return [value];
  return [];
}

function truncate(text, max) {
  const s = typeof text === 'string' ? text : String(text == null ? '' : text);
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function nowMs() {
  return Date.now();
}

function coerceSwitch(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return ['on', 'true', '1', 'engaged', 'kill'].includes(value.toLowerCase());
  if (value && typeof value === 'object') {
    for (const k of ['on', 'active', 'enabled', 'engaged', 'killSwitch']) {
      if (typeof value[k] === 'boolean') return value[k];
    }
  }
  return Boolean(value);
}

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

// Atomic write via temp file + rename: a control-plane document that is read by
// every process must never be observed half-written.
function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean up */ }
    throw e;
  }
}

// ── IP / host classification ───────────────────────────────────────────────

function ipv4ToBytes(host) {
  const parts = String(host).split('.');
  if (parts.length !== 4) return null;
  const bytes = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    bytes.push(n);
  }
  return bytes;
}

function ipv4ToString(bytes) {
  return bytes.join('.');
}

/**
 * Expand an IPv6 literal to 8 bytes. Handles `::` compression, an embedded
 * IPv4 tail (`::ffff:127.0.0.1`) and a `%zone` suffix. Returns null for
 * anything malformed, which the caller treats as an unclassifiable host.
 * @param {string} host
 * @returns {number[]|null}
 */
function ipv6ToBytes(host) {
  let h = String(host);
  if (h.startsWith('[')) h = h.slice(1);
  if (h.endsWith(']')) h = h.slice(0, -1);
  const zone = h.indexOf('%');
  if (zone !== -1) h = h.slice(0, zone);
  if (!h.includes(':')) return null;

  const dot = h.indexOf('.');
  if (dot !== -1) {
    const lastColon = h.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = ipv4ToBytes(h.slice(lastColon + 1));
    if (!v4) return null;
    // Rewrite the dotted tail as two hex groups so group counting stays honest.
    const g1 = ((v4[0] << 8) | v4[1]).toString(16);
    const g2 = ((v4[2] << 8) | v4[3]).toString(16);
    h = h.slice(0, lastColon + 1) + g1 + ':' + g2;
  }

  const dbl = h.indexOf('::');
  let head = h;
  let tail = '';
  if (dbl !== -1) {
    if (h.indexOf('::', dbl + 1) !== -1) return null; // at most one '::'
    head = h.slice(0, dbl);
    tail = h.slice(dbl + 2);
  }
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  if (headGroups.some(g => g === '') || tailGroups.some(g => g === '')) return null;

  const missing = 8 - headGroups.length - tailGroups.length;
  if (dbl === -1) {
    if (missing !== 0) return null;
  } else if (missing < 1) {
    return null; // '::' must stand for at least one zero group
  }

  const groups = [
    ...headGroups,
    ...new Array(Math.max(0, missing)).fill('0'),
    ...tailGroups,
  ];
  if (groups.length !== 8) return null;

  const bytes = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const n = parseInt(g, 16);
    bytes.push((n >> 8) & 0xff, n & 0xff);
  }
  return bytes;
}

const METADATA_IPV4 = ['169.254.169.254', '100.100.100.200'];

/**
 * Is this IPv4 literal private, loopback, link-local or otherwise not a public
 * destination? Documentation ranges (192.0.2.0/24, 198.51.100.0/24,
 * 203.0.113.0/24) are intentionally NOT private — they are unroutable by
 * design and harmless, and blocking them would only confuse an operator.
 * @param {number[]} b four bytes
 * @returns {boolean}
 */
function isPrivateIPv4(b) {
  const [a, x, y] = b;
  if (a === 0) return true;                       // "this network"
  if (a === 10) return true;                      // RFC1918
  if (a === 127) return true;                     // loopback
  if (a === 100 && x >= 64 && x <= 127) return true; // RFC6598 CGNAT
  if (a === 169 && x === 254) return true;        // link-local (and metadata)
  if (a === 172 && x >= 16 && x <= 31) return true; // RFC1918
  if (a === 192 && x === 168) return true;        // RFC1918
  if (a === 192 && x === 0 && y === 0) return true; // 192.0.0.0/24 assignments
  if (a === 198 && (x === 18 || x === 19)) return true; // benchmarking
  if (a >= 224) return true;                      // multicast + reserved
  return false;
}

/**
 * Is this IPv6 literal private/loopback/link-local/ULA, including the
 * IPv4-mapped and NAT64 forms that would otherwise smuggle a private v4 host
 * past an IPv4-only check?
 * @param {number[]} b sixteen bytes
 * @returns {boolean}
 */
function isPrivateIPv6(b) {
  const isZero = (from, to) => b.slice(from, to).every(v => v === 0);
  if (isZero(0, 16)) return true;                 // ::
  if (isZero(0, 15) && b[15] === 1) return true; // ::1

  if (b[0] === 0xff) return true;                          // ff00::/8 multicast
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if ((b[0] & 0xfe) === 0xfc) return true;                  // fc00::/7 unique-local

  // ::ffff:0:0/96 IPv4-mapped and 64:ff9b::/96 NAT64 both carry a v4 address
  // in the low 32 bits; judge that address on the v4 rules.
  const mapped = isZero(0, 10) && b[10] === 0xff && b[11] === 0xff;
  const nat64 = b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b
    && isZero(4, 12);
  if (mapped || nat64) return isPrivateIPv4(b.slice(12, 16));

  // ::/96 IPv4-compatible (deprecated) — treat as private rather than special.
  if (isZero(0, 12)) return true;
  return false;
}

/**
 * Host names that always resolve inside the local trust boundary.
 * @type {ReadonlySet<string>}
 */
const PRIVATE_HOST_SUFFIXES = Object.freeze([
  '.localhost', '.local', '.internal', '.home.arpa', '.lan', '.corp', '.intranet',
]);

const PRIVATE_HOST_NAMES = Object.freeze([
  'localhost', 'localhost.localdomain', 'local', 'ip6-localhost', 'ip6-loopback',
]);

/**
 * Classify a hostname as private egress or not. IP literals are decoded by the
 * same code path for IPv4 and IPv6, so there is no "IPv6-only" bypass.
 * @param {string} host hostname, optionally bracketed for IPv6
 * @returns {{private: boolean, literal: boolean, address: string|null, ipVersion: number|null}}
 */
/**
 * True when a resolved address IS a cloud-metadata endpoint, compared as an
 * ADDRESS rather than as the string the caller happened to type.
 *
 * This exists because the string form is not stable: WHATWG URL rewrites
 * ::ffff:169.254.169.254 as ::ffff:a9fe:a9fe, so a deny list written in dotted
 * quad silently stops matching. Any operator rule keyed on the literal host can
 * be routed around by re-spelling the address; this one cannot.
 */
function isHardDeniedAddress(address) {
  if (!address) return false;
  const literal = String(address).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  for (const denied of DEFAULT_POLICY.hardDenyHosts) {
    if (literal === String(denied).toLowerCase()) return true;
  }
  // IPv4-mapped / NAT64 forms carry a dotted quad inside an IPv6 literal.
  // ::ffff:169.254.169.254 is presented by URL parsers as ::ffff:a9fe:a9fe,
  // so the dotted spelling above never matches and the deny would be bypassed
  // by re-spelling the address. Decode both wrappers back to dotted quad and
  // compare that too.
  const bytes = ipv6ToBytes(literal);
  if (bytes) {
    const dotted = bytes.slice(12, 16).join('.');
    for (const denied of DEFAULT_POLICY.hardDenyHosts) {
      if (dotted === String(denied).toLowerCase()) return true;
    }
  }
  return false;
}

function classifyHost(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h) return { private: true, literal: false, address: null, ipVersion: null };

  const v4 = ipv4ToBytes(h);
  if (v4) {
    return { private: isPrivateIPv4(v4), literal: true, address: h, ipVersion: 4 };
  }

  if (h.includes(':')) {
    const v6 = ipv6ToBytes(h);
    if (v6) {
      return { private: isPrivateIPv6(v6), literal: true, address: h, ipVersion: 6 };
    }
    // Unparseable literal: refuse rather than guess.
    return { private: true, literal: true, address: null, ipVersion: 6 };
  }

  if (PRIVATE_HOST_NAMES.includes(h)) {
    return { private: true, literal: false, address: null, ipVersion: null };
  }
  for (const suffix of PRIVATE_HOST_SUFFIXES) {
    if (h.endsWith(suffix)) return { private: true, literal: false, address: null, ipVersion: null };
  }
  return { private: false, literal: false, address: null, ipVersion: null };
}

/**
 * Would this host name/address resolve inside the operator's own network?
 * Exported so the network layer can re-check a post-DNS address — this module
 * is synchronous and cannot resolve names, which is documented rather than
 * hidden: a caller that has the resolved IP should pass it in.
 * @param {string} host
 * @returns {boolean}
 */
function isPrivateHost(host) {
  return classifyHost(host).private;
}

/**
 * Does a host list entry cover this host? An entry matches the host exactly,
 * any subdomain of it, or via glob (`*.corp.example`). Denying a parent must
 * deny its subdomains — an allow/deny list that only matches the literal host
 * is trivially bypassed by prepending a label.
 * @param {string} host
 * @param {string} entry
 * @returns {boolean}
 */
function hostMatches(host, entry) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  const e = String(entry || '').toLowerCase().replace(/\.$/, '').replace(/^\*\./, '');
  if (!h || !e) return false;
  if (h === e) return true;
  if (h.endsWith(`.${e}`)) return true;
  // Glob support, shared with permission-manager so host and tool patterns
  // behave identically. Wrapped because an operator typo must not throw.
  try { return globMatch(String(entry).toLowerCase(), h); } catch { return false; }
}

function matchesAny(host, entries) {
  for (const entry of entries) {
    if (hostMatches(host, entry)) return entry;
  }
  return null;
}

// ── URL handling ───────────────────────────────────────────────────────────

/**
 * Reduce a browse call's arguments to the URL it is actually targeting. Tools
 * disagree on the field name, and a gate that only reads `url` would pass a
 * navigation that arrived as `href`.
 * @param {{url?: any, args?: object|null}} input
 * @returns {string|null}
 */
function targetUrl(input = {}) {
  const direct = typeof input.url === 'string' ? input.url : null;
  if (direct && direct.trim()) return direct.trim();
  const args = (input.args && typeof input.args === 'object') ? input.args : {};
  for (const key of ['url', 'href', 'startUrl', 'target', 'pageUrl']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim();
  }
  return null;
}

/**
 * Parse a browse target into its judgement inputs. Never throws: an unparseable
 * target comes back as `{ok:false}` so the caller can refuse it.
 * @param {string} raw
 * @returns {{ok: boolean, url: URL|null, raw: string|null, scheme: string|null,
 *            host: string|null, hostname: string|null, port: string|null,
 *            hasCredentials: boolean, error: string|null}}
 */
function parseUrl(raw) {
  const empty = {
    ok: false, url: null, raw: raw || null, scheme: null, host: null,
    hostname: null, port: null, hasCredentials: false, error: 'unparseable',
  };
  if (typeof raw !== 'string' || !raw.trim()) return empty;
  let parsed;
  try {
    // No base: a relative target is not a navigable authority and must not be
    // silently resolved against some ambient origin.
    parsed = new URL(raw.trim());
  } catch (e) {
    return { ...empty, error: (e && e.code) || 'unparseable' };
  }
  return {
    ok: true,
    url: parsed,
    raw,
    scheme: parsed.protocol,
    host: parsed.host,
    hostname: parsed.hostname,
    port: parsed.port || null,
    hasCredentials: !!(parsed.username || parsed.password),
    error: null,
  };
}

// ── persistence ────────────────────────────────────────────────────────────

/**
 * Load the effective policy: the stored document merged over the defaults, so
 * a policy file written by an older version (or hand-edited into an odd shape)
 * still yields a complete, usable document. Read errors degrade to defaults —
 * a control plane that cannot read its state must still be able to deny.
 * @returns {object}
 */
function load() {
  return mergePolicy(DEFAULT_POLICY, readJson(POLICY_FILE, null));
}

/**
 * Persist a policy document. The object is stored as given (merged over the
 * defaults), so save(policy) followed by load() returns the same policy.
 * @param {object} policy
 * @returns {{saved: boolean, policy: object, error?: string}}
 */
function save(policy) {
  const merged = mergePolicy(load(), policy && typeof policy === 'object' ? policy : null);
  try {
    fs.mkdirSync(BROWSE_DIR, { recursive: true });
    writeJsonAtomic(POLICY_FILE, merged);
    return { saved: true, policy: merged };
  } catch (e) {
    return { saved: false, policy: merged, error: e.message };
  }
}

/**
 * Make the state directory and seed the policy file if it is missing.
 * Idempotent, and never throws — safe to call at the top of any tool.
 * @returns {object} the effective policy
 */
function ensure() {
  try {
    fs.mkdirSync(BROWSE_DIR, { recursive: true });
    if (!fs.existsSync(POLICY_FILE)) {
      writeJsonAtomic(POLICY_FILE, clone(DEFAULT_POLICY));
    }
  } catch { /* read-only fs: the in-memory default is still authoritative */ }
  return load();
}

// ── kill switch ────────────────────────────────────────────────────────────

/**
 * Current kill-switch state.
 * @returns {{on: boolean, reason: string|null, engagedAt: string|null, engagedBy: string|null}}
 */
function killSwitch() {
  const ks = load().killSwitch || {};
  return {
    on: !!ks.on,
    reason: ks.reason || null,
    engagedAt: ks.engagedAt || null,
    engagedBy: ks.engagedBy || null,
  };
}

/**
 * Engage or release the kill switch. Every deny/allow decision in every process
 * consults it, so this is the one control that must outlive the process that
 * set it — hence it is written to the policy document, not to memory.
 * Accepts a boolean, an existing killSwitch() object (so a caller can restore
 * what it read), or an 'on'/'off' string.
 * @param {boolean|object|string} on
 * @param {string} [reason] recorded for the audit trail
 * @param {{engagedBy?: string}} [meta]
 * @returns {{on: boolean, reason: string|null, engagedAt: string|null, engagedBy: string|null}}
 */
function setKillSwitch(on, reason = null, meta = {}) {
  const engaged = coerceSwitch(on);
  const current = killSwitch();
  const next = engaged
    ? {
      on: true,
      reason: reason || 'engage requested with no reason given',
      engagedAt: current.on && current.engagedAt ? current.engagedAt : new Date().toISOString(),
      engagedBy: meta.engagedBy || (engaged ? 'api' : current.engagedBy || null),
    }
    : { on: false, reason: null, engagedAt: null, engagedBy: null };

  save({ killSwitch: next });
  if (engaged && !current.on) {
    // The engagement itself is an audit event: "who stopped the browser, when,
    // and why" is the first question anyone asks after an incident.
    recordDecision({
      tool: 'browse_control_plane',
      decision: 'DENY',
      code: CODES.KILL_SWITCH,
      reason: `kill switch engaged: ${next.reason}`,
    });
  }
  return next;
}

// ── host lists ─────────────────────────────────────────────────────────────

/**
 * Admit a host. Accepts a bare host, a host:port, or a full URL, so an
 * operator can paste what the browser showed them. Removes any matching entry
 * from denyHosts — last explicit operator action wins, which is what "I meant
 * to un-block this" means.
 * @param {string} hostOrUrl
 * @returns {{host: string, allowHosts: string[], denyHosts: string[]}}
 */
function allowHost(hostOrUrl) {
  const host = normalizeHost(hostOrUrl);
  const policy = load();
  const allowHosts = asList(policy.allowHosts).filter(h => h !== host);
  const denyHosts = asList(policy.denyHosts).filter(h => !hostMatches(host, h) && !hostMatches(h, host));
  allowHosts.push(host);
  save({ allowHosts, denyHosts });
  // An allow-list edit is a policy change, and "who opened what, when" is the
  // first question asked after a browsing incident.
  recordDecision({
    tool: 'browse_control_plane',
    host,
    decision: 'ALLOW',
    code: 'HOST_ALLOWLISTED',
    reason: truncate(`${host} added to the browse allow-list (subdomains included)`, MAX_REASON_LEN),
  });
  return { host, allowHosts, denyHosts };
}

/**
 * Deny a host and its subdomains, removing any allow-list entry for it. A deny
 * is the stronger statement, so it always wins over an earlier allow.
 * @param {string} hostOrUrl
 * @returns {{host: string, allowHosts: string[], denyHosts: string[]}}
 */
function denyHost(hostOrUrl) {
  const host = normalizeHost(hostOrUrl);
  const policy = load();
  const allowHosts = asList(policy.allowHosts).filter(h => !(h === host || hostMatches(host, h)));
  const denyHosts = asList(policy.denyHosts).filter(h => h !== host);
  denyHosts.push(host);
  save({ allowHosts, denyHosts });
  recordDecision({
    tool: 'browse_control_plane',
    host,
    decision: 'DENY',
    code: 'HOST_DENYLISTED',
    reason: truncate(`${host} added to the browse deny-list (subdomains included)`, MAX_REASON_LEN),
  });
  return { host, allowHosts, denyHosts };
}

/**
 * Reduce whatever an operator passed to a comparable host token: strip scheme,
 * credentials, port and path; lowercase; drop IPv6 brackets and a trailing dot.
 * @param {string} hostOrUrl
 * @returns {string}
 */
function normalizeHost(hostOrUrl) {
  let raw = String(hostOrUrl == null ? '' : hostOrUrl).trim();
  if (!raw) return '';
  const parsed = parseUrl(raw);
  if (parsed.ok && parsed.hostname) {
    return String(parsed.hostname).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  }
  // Bare host or host:port.
  raw = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  raw = raw.split('/')[0].split('?')[0].split('#')[0];
  raw = raw.replace(/^[^@/]*@/, '');
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']');
    if (close !== -1) return raw.slice(1, close).toLowerCase();
  }
  raw = raw.split(':')[0];
  return raw.toLowerCase().replace(/\.$/, '');
}

// ── budget ─────────────────────────────────────────────────────────────────

function readUsage() {
  const u = readJson(USAGE_FILE, null);
  if (!u || typeof u !== 'object') return { windowStartedAt: 0, calls: 0, hosts: {} };
  return {
    windowStartedAt: Number(u.windowStartedAt) || 0,
    calls: Number(u.calls) || 0,
    hosts: (u.hosts && typeof u.hosts === 'object' && !Array.isArray(u.hosts)) ? u.hosts : {},
  };
}

function writeUsage(usage) {
  try {
    fs.mkdirSync(BROWSE_DIR, { recursive: true });
    writeJsonAtomic(USAGE_FILE, usage);
    return true;
  } catch {
    // The call still proceeds; budgetState() reports usagePersisted:false so a
    // caller that cares can surface that the cap is not being enforced.
    return false;
  }
}

/**
 * Apply and persist a budget. Calling setBudget() is the opt-in: any object
 * with a positive maxCalls or maxHosts enables the cap, so an operator never
 * has to also remember to flip an `enabled` flag.
 * @param {{maxCalls?: number, maxHosts?: number, maxMs?: number, enabled?: boolean}|number} budget
 *   A bare number is read as maxCalls.
 * @returns {object} the budget now in force
 */
function setBudget(budget) {
  const b = (budget && typeof budget === 'object') ? budget : { maxCalls: Number(budget) || 0 };
  const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
  const next = {
    maxCalls: Math.max(0, num(b.maxCalls, load().budget.maxCalls)),
    maxHosts: Math.max(0, num(b.maxHosts, load().budget.maxHosts)),
    maxMs: Math.max(1000, num(b.maxMs, load().budget.maxMs)),
    enabled: typeof b.enabled === 'boolean' ? b.enabled : (Number(b.maxCalls) > 0 || Number(b.maxHosts) > 0),
  };
  save({ budget: next });
  resetBudget('budget reconfigured');
  return next;
}

/**
 * Can the state directory actually be written? Reported rather than assumed:
 * if the volume is full or read-only, the budget still runs in memory but a
 * caller that cares must be able to see that the cap is not durable.
 * @returns {boolean}
 */
function usagePersisted() {
  try {
    fs.accessSync(BROWSE_DIR, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Live budget window: counters plus the limits they are measured against.
 * `usagePersisted:false` means the disk could not be written, so the cap is
 * being tracked in memory only for this process.
 * @returns {{enabled: boolean, maxCalls: number, maxHosts: number, maxMs: number,
 *            calls: number, hosts: string[], hostCount: number, exceeded: boolean,
 *            windowStartedAt: string|null, usagePersisted: boolean}}
 */
function budgetState() {
  const policy = load();
  const budget = policy.budget || {};
  const usage = readUsage();
  const windowMs = Math.max(1000, Number(budget.maxMs) || 60000);
  const stale = nowMs() - (usage.windowStartedAt || 0) >= windowMs;
  const calls = stale ? 0 : usage.calls;
  const hosts = stale ? [] : Object.keys(usage.hosts || {});
  const enabled = !!budget.enabled;
  return {
    enabled,
    maxCalls: Number(budget.maxCalls) || 0,
    maxHosts: Number(budget.maxHosts) || 0,
    maxMs: windowMs,
    calls,
    hosts,
    hostCount: hosts.length,
    exceeded: enabled && (
      ((Number(budget.maxCalls) || 0) > 0 && calls >= (Number(budget.maxCalls) || 0))
      || ((Number(budget.maxHosts) || 0) > 0 && hosts.length >= (Number(budget.maxHosts) || 0))
    ),
    windowStartedAt: stale || !usage.windowStartedAt ? null : new Date(usage.windowStartedAt).toISOString(),
    usagePersisted: usagePersisted(),
  };
}

/**
 * Clear the budget window and start a fresh one. Call this after an operator
 * raises a limit or after an intentional bulk run so the cap measures what
 * comes next rather than what already happened.
 * @param {string} [reason] recorded for the audit trail
 * @returns {{ok: boolean, windowStartedAt: string}}
 */
function resetBudget(reason = 'budget reset') {
  const startedAt = nowMs();
  const persisted = writeUsage({ windowStartedAt: startedAt, calls: 0, hosts: {} });
  recordDecision({
    tool: 'browse_control_plane',
    decision: 'ALLOW',
    code: 'BUDGET_RESET',
    reason: truncate(`${reason} (usagePersisted:${persisted})`, MAX_REASON_LEN),
  });
  return { ok: persisted, windowStartedAt: new Date(startedAt).toISOString() };
}

/**
 * Would this call exceed the budget? Refusals cost nothing, so only an
 * otherwise-allowed call is counted against the window.
 * @param {object} policy
 * @param {string|null} host
 * @returns {{exceeded: boolean, reason: string|null}}
 */
function budgetViolation(policy, host) {
  const budget = policy.budget || {};
  if (!budget.enabled) return { exceeded: false, reason: null };

  const windowMs = Math.max(1000, Number(budget.maxMs) || 60000);
  const maxCalls = Math.max(0, Number(budget.maxCalls) || 0);
  const maxHosts = Math.max(0, Number(budget.maxHosts) || 0);
  const usage = readUsage();

  let counters = usage;
  if (!usage.windowStartedAt || nowMs() - usage.windowStartedAt >= windowMs) {
    counters = { windowStartedAt: nowMs(), calls: 0, hosts: {} };
  }
  const hostCount = Object.keys(counters.hosts || {}).length;
  const isNewHost = !!(host && !counters.hosts[host]);

  if (maxCalls > 0 && counters.calls >= maxCalls) {
    return { exceeded: true, reason: `browse budget exhausted: ${counters.calls} of ${maxCalls} calls used in the current ${windowMs}ms window` };
  }
  if (maxHosts > 0 && hostCount >= maxHosts && isNewHost) {
    return { exceeded: true, reason: `browse budget exhausted: ${hostCount} of ${maxHosts} distinct hosts used in the current ${windowMs}ms window` };
  }

  const hosts = { ...counters.hosts };
  if (host) hosts[host] = (Number(hosts[host]) || 0) + 1;
  writeUsage({ windowStartedAt: counters.windowStartedAt || nowMs(), calls: counters.calls + 1, hosts });
  return { exceeded: false, reason: null };
}

// ── audit trail ────────────────────────────────────────────────────────────

/**
 * Append one decision to the audit trail. The URL is folded into the stored
 * reason so an entry is self-contained: a denial that names no target is
 * useless when someone is reading the trail during an incident.
 * Never throws — a full disk must not break the call being audited.
 * @param {{tool?: string, url?: string|null, host?: string|null, decision?: string,
 *          code?: string|null, reason?: string|null, profile?: string|null,
 *          operatorInitiated?: boolean, browserId?: string|null}} entry
 * @returns {{recorded: boolean, entry?: object, error?: string}}
 */
function recordDecision(entry = {}) {
  const decision = typeof entry.decision === 'string' ? entry.decision.toUpperCase() : null;
  const rawUrl = typeof entry.url === 'string' ? entry.url.trim() : '';
  const url = rawUrl ? truncate(rawUrl, MAX_URL_LEN) : null;
  const host = entry.host || (url ? normalizeHost(url) : null);
  const baseReason = truncate(entry.reason || (decision ? decision.toLowerCase() : 'no reason recorded'), MAX_REASON_LEN);

  const record = {
    ts: new Date().toISOString(),
    tool: entry.tool || 'unknown',
    decision: decision || 'UNKNOWN',
    code: entry.code || null,
    // Self-contained by construction: the target is part of the reason.
    reason: url ? `${baseReason} — ${url}` : baseReason,
    url,
    host,
    profile: entry.profile || null,
    operatorInitiated: !!entry.operatorInitiated,
    browserId: entry.browserId || null,
  };

  try {
    fs.mkdirSync(BROWSE_DIR, { recursive: true });
    let lines = [];
    try {
      if (fs.existsSync(AUDIT_FILE)) {
        lines = fs.readFileSync(AUDIT_FILE, 'utf8').split('\n').filter(Boolean);
        if (lines.length >= MAX_AUDIT_ENTRIES) lines = lines.slice(-Math.floor(MAX_AUDIT_ENTRIES / 2));
      }
    } catch { /* unreadable trail is replaced, not fatal */ }
    lines.push(JSON.stringify(record));
    fs.writeFileSync(AUDIT_FILE, lines.join('\n') + '\n');
    return { recorded: true, entry: record };
  } catch (e) {
    return { recorded: false, error: e.message };
  }
}

/**
 * Read the decision trail, newest first.
 * @param {{limit?: number, decision?: string, code?: string, host?: string,
 *          since?: string|number, tool?: string}} [options]
 * @returns {Array<object>}
 */
function auditTrail(options = {}) {
  const opts = (options && typeof options === 'object') ? options : {};
  const rawLimit = Number(opts.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.floor(rawLimit)
    : DEFAULT_AUDIT_LIMIT;

  let lines;
  try {
    if (!fs.existsSync(AUDIT_FILE)) return [];
    lines = fs.readFileSync(AUDIT_FILE, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }

  const sinceMs = typeof opts.since === 'number'
    ? opts.since
    : (typeof opts.since === 'string' ? Date.parse(opts.since) || 0 : 0);
  const wantDecision = typeof opts.decision === 'string' ? opts.decision.toUpperCase() : null;
  const wantCode = typeof opts.code === 'string' ? opts.code : null;
  const wantTool = typeof opts.tool === 'string' ? opts.tool : null;
  const wantHost = typeof opts.host === 'string' ? normalizeHost(opts.host) : null;

  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    let row;
    try { row = JSON.parse(lines[i]); } catch { continue; }
    if (!row || typeof row !== 'object') continue;
    if (wantDecision && String(row.decision).toUpperCase() !== wantDecision) continue;
    if (wantCode && row.code !== wantCode) continue;
    if (wantTool && row.tool !== wantTool) continue;
    if (wantHost && normalizeHost(row.host || row.url || '') !== wantHost) continue;
    if (sinceMs) {
      const ts = Date.parse(row.ts);
      if (Number.isFinite(ts) && ts < sinceMs) continue;
    }
    out.push(row);
  }
  return out;
}

// ── session identity / affinity ────────────────────────────────────────────

function mintBrowserId() {
  try { return crypto.randomUUID(); } catch { return `browser-${nowMs()}-${Math.random().toString(36).slice(2, 10)}`; }
}

/**
 * The live browse session. Mints an id on first read so there is always
 * something to stamp receipts with, and so two processes that both call this
 * for the first time converge on the same persisted id rather than each
 * believing it owns a fresh browser.
 * @returns {{browserId: string, mintedAt: string|null, lastActiveAt: string|null, persisted: boolean}}
 */
function session() {
  const stored = readJson(SESSION_FILE, null);
  const browserId = stored && typeof stored.browserId === 'string' && stored.browserId
    ? stored.browserId
    : mintBrowserId();
  const result = {
    browserId,
    mintedAt: stored && stored.mintedAt ? stored.mintedAt : null,
    lastActiveAt: stored && stored.lastActiveAt ? stored.lastActiveAt : null,
    persisted: false,
  };
  if (result.browserId !== (stored && stored.browserId)) {
    result.mintedAt = new Date().toISOString();
    const persisted = writeSession(result);
    result.persisted = persisted;
  } else {
    result.persisted = true;
  }
  return result;
}

/**
 * Alias of session(). Exists because browser-memory.js treats this module as
 * the authority for "which browser is live right now" and reaches for
 * getSession() by that name.
 * @returns {{browserId: string, mintedAt: string|null, lastActiveAt: string|null, persisted: boolean}}
 */
function getSession() {
  return session();
}

function writeSession(value) {
  try {
    fs.mkdirSync(BROWSE_DIR, { recursive: true });
    writeJsonAtomic(SESSION_FILE, { ...value, lastActiveAt: value.lastActiveAt || new Date().toISOString() });
    return true;
  } catch {
    return false;
  }
}

/**
 * Record activity on the live session (call after a successful launch/open).
 * @param {{url?: string|null, lastActiveAt?: string}} [extra]
 * @returns {object} the session
 */
function touchSession(extra = {}) {
  const current = readJson(SESSION_FILE, null);
  const next = {
    browserId: (current && current.browserId) || mintBrowserId(),
    mintedAt: (current && current.mintedAt) || new Date().toISOString(),
    lastActiveAt: extra.lastActiveAt || new Date().toISOString(),
  };
  writeSession(next);
  return { ...next, persisted: true };
}

/**
 * Replace the live browser id. This is what a relaunch must call: it invalidates
 * every handle an agent is still holding, which is exactly the point.
 * Accepts an id, or an object carrying `browserId` or `id`.
 * @param {string|{browserId?: string, id?: string}} value
 * @param {{rotatedFrom?: string|null}} [meta]
 * @returns {{browserId: string, mintedAt: string|null, lastActiveAt: string|null, persisted: boolean}}
 */
function setSession(value, meta = {}) {
  const stored = readJson(SESSION_FILE, null);
  const id = (typeof value === 'string' && value)
    ? value
    : (value && typeof value === 'object' ? (value.browserId || value.id || '') : '');
  if (!id) return session();

  const next = {
    browserId: String(id),
    mintedAt: (stored && stored.mintedAt && stored.browserId === String(id))
      ? stored.mintedAt
      : new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    rotatedFrom: meta.rotatedFrom || (stored && stored.browserId) || null,
  };
  const persisted = writeSession(next);
  return { ...next, persisted };
}

/**
 * Is the caller's browser handle still the live one? A caller holding a handle
 * from a browser that has since been relaunched is about to act on a page that
 * no longer exists, so evaluate() refuses it and this returns the evidence.
 * @param {string} browserId
 * @returns {{affinity: 'MATCH'|'MISMATCH', browserId: string, expected: string,
 *            got: string|null, hint: string}}
 */
function affinity(browserId) {
  const live = session();
  if (!browserId || browserId === live.browserId) {
    return {
      affinity: 'MATCH',
      browserId: live.browserId,
      expected: live.browserId,
      got: browserId || null,
      hint: 'handle is current',
    };
  }
  return {
    affinity: 'MISMATCH',
    browserId: live.browserId,
    expected: live.browserId,
    got: browserId,
    hint: 'the browser was relaunched; re-acquire the live id via browser_observe or browser_tabs, then retry',
  };
}

// ── verdicts ───────────────────────────────────────────────────────────────

/**
 * Build a verdict. `blocked` is derived here and nowhere else so it can never
 * drift from `decision`.
 * @param {string} decision
 * @param {string} code
 * @param {string} reason
 * @param {object} [extra]
 * @returns {object}
 */
function verdict(decision, code, reason, extra = {}) {
  return {
    decision,
    // The caller-facing answer. DENY ⇔ blocked. ASK is not a block.
    blocked: decision === 'DENY',
    code,
    reason: truncate(reason || decision, MAX_REASON_LEN),
    ts: new Date().toISOString(),
    ...extra,
  };
}

/**
 * The single authority for whether a browse call may proceed.
 *
 * Precedence is chosen so the cheapest, most absolute refusals are settled
 * first: an engaged kill switch must deny without needing a URL, and a stale
 * browser handle must be caught before anything touches the network.
 *
 *   1. kill switch          — deny everything, no exceptions
 *   2. session affinity     — refuse a handle from a dead browser
 *   3. URL presence/parse   — refuse what cannot be understood
 *   4. scheme               — refuse file:, data:, javascript:, ws:, …
 *   5. credentials in URL   — refuse u:p@host
 *   6. host deny list       — refuse denied hosts and their subdomains
 *   7. hard-deny hosts      — cloud metadata; allowHost cannot reopen these
 *   8. private egress       — refuse private/loopback/LAN unless allow-listed
 *   9. permission profile   — defer to permission-manager for the tool tier
 *  10. budget               — refuse when the operator's cap is spent
 *  11. allow                — otherwise ALLOW (or ASK, per the profile)
 *
 * Never throws. If evaluation itself fails, the catch-all is DENY
 * (INTERNAL_ERROR): a bug in the gate must never open it.
 *
 * @param {{tool?: string, url?: string|null, args?: object|null,
 *          profile?: string, sessionId?: string|null, browserId?: string|null,
 *          operatorInitiated?: boolean, resolvedHost?: string|null}} input
 * @returns {{decision: 'ALLOW'|'DENY'|'ASK', blocked: boolean, code: string,
 *            reason: string, url: string|null, host: string|null,
 *            tool: string|null, profile: string, browserId: string|null}}
 */
function evaluate(input = {}) {
  const call = (input && typeof input === 'object') ? input : {};
  const tool = typeof call.tool === 'string' ? call.tool : null;
  const operatorInitiated = call.operatorInitiated === true;

  try {
    const policy = load();

    // 1. Kill switch — absolute. Checked before anything else so it works even
    //    for a URL-less call and cannot be argued around.
    const ks = policy.killSwitch || {};
    if (ks.on) {
      return finish(verdict(
        'DENY', CODES.KILL_SWITCH,
        `browse is halted by the kill switch${ks.reason ? `: ${ks.reason}` : ''}`,
        { tool, url: null, host: null, profile: call.profile || policy.profile },
      ), call, tool, null, operatorInitiated);
    }

    // 2. Session affinity. A caller that presents a handle must present the
    //    live one; callers that present none are simply not claiming affinity.
    const live = session();
    const presented = call.sessionId || call.browserId || null;
    const sessionCheck = affinity(presented);
    if (presented && sessionCheck.affinity === 'MISMATCH' && (policy.session || {}).enforceAffinity !== false) {
      return finish(verdict(
        'DENY', CODES.STALE_SESSION,
        sessionCheck.hint,
        { tool, url: null, host: null, profile: call.profile || policy.profile, browserId: live.browserId },
      ), call, tool, null, operatorInitiated);
    }

    const profile = call.profile || policy.profile || 'standard';
    const raw = targetUrl(call);

    // A browse tool that takes no URL (browser_tabs, browser_observe) has
    // nothing to vet here; it is judged on its tool tier alone.
    if (!raw) {
      const tier = toolTierVerdict({ policy, tool, profile, call, operatorInitiated, live, url: null, host: null });
      return finish(tier, call, tool, null, operatorInitiated);
    }

    // 3. Parse. An unparseable target fails closed — the gate does not guess.
    const parsed = parseUrl(raw);
    if (!parsed.ok) {
      return finish(verdict(
        'DENY', CODES.URL_UNPARSEABLE,
        `refusing a target this gate cannot parse (${parsed.error}): ${truncate(raw, MAX_URL_LEN)}`,
        { tool, url: raw, host: null, profile, browserId: live.browserId },
      ), call, tool, raw, operatorInitiated);
    }

    const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    const context = { tool, url: parsed.raw, host, profile, browserId: live.browserId, scheme: parsed.scheme };

    // 4. Scheme.
    const schemes = asList(policy.schemes).length ? asList(policy.schemes) : asList(DEFAULT_POLICY.schemes);
    if (!schemes.includes(parsed.scheme)) {
      return finish(verdict(
        'DENY', CODES.SCHEME_NOT_ALLOWED,
        `scheme ${parsed.scheme} is not permitted for browsing (allowed: ${schemes.join(', ')})`,
        context,
      ), call, tool, parsed.raw, operatorInitiated);
    }

    // 5. Embedded credentials.
    if (parsed.hasCredentials && policy.blockCredentialsInUrl !== false) {
      return finish(verdict(
        'DENY', CODES.CREDENTIALS_IN_URL,
        'refusing a URL with embedded credentials: they leak into history, logs and referrers',
        context,
      ), call, tool, parsed.raw, operatorInitiated);
    }

    // 6. Operator deny list — checked before every allow path.
    const denied = matchesAny(host, asList(policy.denyHosts));
    if (denied && !(operatorInitiated && policy.operatorInitiatedClearsDeny === true)) {
      return finish(verdict(
        'DENY', CODES.HOST_DENIED,
        `${host} is on the browse deny list (matched "${denied}"); denying subdomains too`,
        context,
      ), call, tool, parsed.raw, operatorInitiated);
    }

    // Classification of the destination, hoisted so the hard-deny below can
    // compare the ADDRESS and not just the string the caller typed. Pure: it
    // reads host / call.resolvedHost and allocates nothing.
    const classification = classifyHost(call.resolvedHost || host);

    // 7. Hard-deny hosts. Deliberately unreachable by allowHost(): an agent
    //    that reads instance credentials off metadata has left the machine.
    //
    //    The literal spelling is NOT sufficient. WHATWG URL normalises an
    //    IPv4-mapped address to HEX, so http://[::ffff:169.254.169.254]/ arrives
    //    with hostname "[::ffff:a9fe:a9fe]" -- which matches no string in
    //    hardDenyHosts. An operator who followed this module's own advice
    //    ("allowHost("::ffff:a9fe:a9fe")") could therefore open the metadata
    //    service through the mapped form while the literal form stayed blocked.
    //
    //    Compare the CLASSIFIED ADDRESS as well as the host string, so a deny
    //    written as an IP is honoured however the caller spelled it.
    const hardDenied = matchesAny(host, asList(policy.hardDenyHosts))
      || isHardDeniedAddress(classification.address);
    if (hardDenied) {
      return finish(verdict(
        'DENY', CODES.HARD_DENIED,
        `${host} is a credential-metadata endpoint and can never be opened by the browser`,
        context,
      ), call, tool, parsed.raw, operatorInitiated);
    }

    // 8. Private egress.
    const allowHosts = asList(policy.allowHosts);
    const explicitAllow = matchesAny(host, allowHosts);
    const privateAllow = matchesAny(classification.address || host, asList(policy.allowPrivateHosts));
    if (classification.private && !explicitAllow && !privateAllow) {
      const via = classification.literal
        ? `${classification.address} is a ${classification.ipVersion === 6 ? 'private/loopback IPv6' : 'private/loopback'} address`
        : `${host} is a private-network name`;
      // Only offer the remedy when it would actually work. For an IPv4-mapped
      // address the host string is the hex re-spelling (::ffff:a9fe:a9fe), and
      // allowHost() compares against the same normalised form -- so the advice
      // is dead. A control that hands the operator a command which cannot
      // succeed teaches them the control is broken, and invites them to go
      // hunting for a spelling that does work.
      const remedy = isHardDeniedAddress(classification.address)
        ? 'This is a credential-metadata endpoint and cannot be opened'
        : (classification.literal && /:/.test(String(classification.address))
            && String(classification.address).toLowerCase().includes('ffff')
            ? 'If you genuinely need this host, add it by name (a DNS name always works) -- the mapped-address spelling cannot be allow-listed'
            : `allow it deliberately with allowHost("${host}") if that is really intended`);
      return finish(verdict(
        'DENY', isHardDeniedAddress(classification.address) ? CODES.HARD_DENIED : CODES.PRIVATE_EGRESS,
        `${via}; ${remedy}`,
        { ...context, resolvedHost: call.resolvedHost || undefined },
      ), call, tool, parsed.raw, operatorInitiated);
    }

    // 9. Tool tier, via permission-manager so this plane cannot widen it.
    const tier = toolTierVerdict({ policy, tool, profile, call, operatorInitiated, live, url: parsed.raw, host });
    if (tier.decision === 'DENY') return finish(tier, call, tool, parsed.raw, operatorInitiated);

    // 10. Budget. Checked before the ASK verdict is returned, not after the
    //     ALLOW path: under the default 'standard' profile a browse tool asks
    //     rather than allows, so a budget placed after the allow decision would
    //     never count a single real call and the cap would be decorative. A
    //     call that is merely asking still consumes the budget.
    const budget = budgetViolation(policy, host);
    if (budget.exceeded) {
      return finish(verdict('DENY', CODES.BUDGET_EXHAUSTED, budget.reason, context), call, tool, parsed.raw, operatorInitiated);
    }

    if (tier.decision === 'ASK') return finish(tier, call, tool, parsed.raw, operatorInitiated);

    // 11. Allow, naming the rule that allowed it so the trail is legible.
    const code = explicitAllow || privateAllow ? CODES.ALLOWED_HOST : CODES.ALLOWED_PROFILE;
    const reason = explicitAllow || privateAllow
      ? `${host} is explicitly allow-listed for browsing`
      : `profile "${profile}" allows ${tool || 'this tool'} and ${host} is not a restricted destination`;
    return finish(verdict('ALLOW', code, reason, context), call, tool, parsed.raw, operatorInitiated);
  } catch (e) {
    // A broken gate is a closed gate.
    return verdict(
      'DENY', CODES.INTERNAL_ERROR,
      `browse policy could not evaluate this call and refuses it: ${(e && e.message) || e}`,
      { tool, url: typeof call.url === 'string' ? call.url : null, host: null, profile: call.profile || 'standard' },
    );
  }
}

/**
 * Resolve the tool tier through permission-manager and the browse-specific
 * profile interaction rules.
 * @returns {object} a verdict
 */
function toolTierVerdict({ policy, tool, profile, call, operatorInitiated, live, url, host }) {
  let tier = { action: 'ask', profile };
  try {
    // Required here, not at load: permission-manager is the authority for tool
    // tiers and a control plane must reflect its current view, not a snapshot.
    tier = require('./permission-manager').evaluate(profile, tool || '*');
  } catch {
    // Without permission-manager we cannot prove the tier is allowed, so we
    // ask rather than allow.
    tier = { action: 'ask', profile };
  }

  const context = { tool, url, host, profile, browserId: live ? live.browserId : null };

  if (tier.action === 'deny') {
    return verdict('DENY', CODES.PROFILE_DENY, `permission profile "${tier.profile}" denies ${tool || 'this tool'}`, context);
  }
  if (tier.action === 'allow') {
    return verdict('ALLOW', CODES.ALLOWED_PROFILE, `permission profile "${tier.profile}" allows ${tool || 'this tool'}`, context);
  }
  if (operatorInitiated && policy.operatorInitiatedClearsAsk !== false) {
    return verdict('ALLOW', CODES.ALLOWED_OPERATOR, 'operator-initiated call cleared the approval requirement', context);
  }
  return verdict(
    'ASK', CODES.PROFILE_ASK,
    `permission profile "${tier.profile}" requires approval for ${tool || 'this tool'}; route it through the approval queue`,
    context,
  );
}

/**
 * File a non-ALLOW verdict into the audit trail, then hand it back. ALLOW
 * verdicts are not filed: they are the overwhelming majority, and a trail of
 * them buries the refusals that are the reason the trail exists.
 * @returns {object} the same verdict
 */
function finish(v, call, tool, url, operatorInitiated) {
  const policy = load();
  if (policy.auditDecisions !== false && v.decision !== 'ALLOW') {
    recordDecision({
      tool,
      url,
      host: v.host || null,
      decision: v.decision,
      code: v.code,
      reason: v.reason,
      profile: v.profile,
      operatorInitiated,
      browserId: v.browserId || null,
    });
  }
  return v;
}

/**
 * Evaluate and return the `{ok, error}` shape browse tools already speak, so a
 * caller can gate in one line. DENY becomes `blocked:true`; ASK becomes
 * `blocked:false, needsApproval:true` — the two must never be conflated.
 * @param {object|string} input evaluate input, or a tool name
 * @param {string} [url] target url, when the first argument was a tool name
 * @returns {{ok: boolean, decision: string, blocked: boolean, needsApproval: boolean,
 *            code: string, reason: string, verdict: object}}
 */
function enforce(input, url) {
  const call = typeof input === 'string'
    ? { tool: input, url: url || null }
    : (input && typeof input === 'object' ? input : {});
  const v = evaluate(call);
  return {
    ok: v.decision === 'ALLOW',
    decision: v.decision,
    blocked: v.blocked === true,
    needsApproval: v.decision === 'ASK',
    code: v.code,
    reason: v.reason,
    verdict: v,
  };
}

/**
 * Everything a surface needs to explain the current policy to an operator.
 * @returns {{policy: object, killSwitch: object, budget: object, session: object, paths: object}}
 */
function summary() {
  return {
    policy: load(),
    killSwitch: killSwitch(),
    budget: budgetState(),
    session: session(),
    paths: { dir: BROWSE_DIR, policy: POLICY_FILE, audit: AUDIT_FILE, session: SESSION_FILE, usage: USAGE_FILE },
  };
}

module.exports = {
  // persistence
  load,
  save,
  ensure,
  // decisions
  evaluate,
  enforce,
  summary,
  // controls
  killSwitch,
  setKillSwitch,
  allowHost,
  denyHost,
  setBudget,
  resetBudget,
  budgetState,
  // session
  session,
  getSession,
  setSession,
  touchSession,
  affinity,
  // audit
  recordDecision,
  auditTrail,
  // inspection helpers
  parseUrl,
  isPrivateHost,
  classifyHost,
  normalizeHost,
  usagePersisted,
  // constants
  DEFAULT_POLICY,
  CODES,
  BROWSE_DIR,
  POLICY_FILE,
  AUDIT_FILE,
  SESSION_FILE,
  USAGE_FILE,
};
