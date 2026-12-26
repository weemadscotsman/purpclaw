'use strict';

/**
 * lib/tirith-security.js — Content-level security scanner (pure Node.js, no external binary).
 *
 * Reference: hermes-agent/tools/tirith_security.py (871 lines)
 *
 * Patterns implemented (pure JS, no Rust binary needed on Windows):
 *  - Homograph URLs       : Cyrillic confusables in URLs, flag >50% confusables
 *  - Pipe-to-interpreter  : |python, |node, |bash, |sh, |ruby
 *  - Terminal injection   : ; rm, && rm, || rm, $(whoami), `${cmd}`, ${!var}, \
 *  - Hidden content       : <!--...-->, <div style=display:none>, <div hidden>
 *  - Base64-encoded       : base64 -d | sh, etc.
 *  - Template literal eval: eval(`...${userInput}...`)
 *  - Homograph homoglyphs : Cyrillic а vs Latin a, etc.
 *
 * Circuit breaker: disable after 3 consecutive failures.
 * failOpen: if scanner crashes, allow by default (configurable).
 *
 * Public API:
 *  checkCommand(command)           -> {verdict, findings, summary}
 *  checkFile(filePath)             -> {verdict, findings}
 *  checkContent(content, type)     -> {verdict, findings}  type: 'command'|'file'|'url'
 */

const fs   = require('fs');
const path = require('path');

// ─── Config ────────────────────────────────────────────────────────────────────

const ENV = {
  TIRITH_ENABLED:   'TIRITH_ENABLED',
  TIRITH_FAIL_OPEN: 'TIRITH_FAIL_OPEN',
  TIRITH_PATH:      'TIRITH_BIN',
  TIRITH_TIMEOUT:   'TIRITH_TIMEOUT',
};

const DEFAULTS = {
  enabled:   true,
  failOpen:  true,
  timeout:    5000,
  path:       null,
};

function _envBool(key, fallback) {
  const v = process.env[key];
  if (v === undefined) return fallback;
  return ['1', 'true', 'yes'].includes(v.toLowerCase());
}

function _loadConfig() {
  return {
    enabled:   _envBool(ENV.TIRITH_ENABLED,   DEFAULTS.enabled),
    failOpen:  _envBool(ENV.TIRITH_FAIL_OPEN,  DEFAULTS.failOpen),
    timeout:   parseInt(process.env[ENV.TIRITH_TIMEOUT] || String(DEFAULTS.timeout), 10),
  };
}

// ─── Circuit breaker ────────────────────────────────────────────────────────────

const CRASH_LIMIT = 3;

let _crashCount   = 0;
let _circuitOpen  = false;

function _recordCrash() {
  _crashCount++;
  if (_crashCount >= CRASH_LIMIT) {
    _circuitOpen = true;
    _log('warn', 'tirith circuit breaker opened after %d consecutive failures — disabling for remainder of process', _crashCount);
  }
}

function _resetCrashCount() {
  _crashCount  = 0;
  _circuitOpen = false;
}

// ─── Logging ───────────────────────────────────────────────────────────────────

const _logLevels = { debug: 0, info: 1, warn: 2, error: 3 };
let _logLevel = _logLevels.warn;

function _log(level, msg, ...args) {
  if (_logLevels[level] === undefined) level = 'debug';
  if (_logLevels[level] < _logLevel) return;
  const prefix = '[tirith-security]';
  // eslint-disable-next-line no-console
  console[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info'](`${prefix} ${msg}`, ...args);
}

// ─── Severity ordering ─────────────────────────────────────────────────────────

const SEV_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

function _worstSeverity(findings) {
  let worst = Infinity;
  for (const f of findings) {
    const o = SEV_ORDER[f.severity] ?? 4;
    if (o < worst) worst = o;
  }
  return worst === Infinity ? null : Object.keys(SEV_ORDER).find(k => SEV_ORDER[k] === worst) ?? null;
}

// ─── Finding class ─────────────────────────────────────────────────────────────

class Finding {
  constructor({ pattern, severity, description, location = '' }) {
    this.pattern     = pattern;
    this.severity    = severity;
    this.description = description;
    this.location    = location;
  }

  toJSON() {
    return {
      pattern:     this.pattern,
      severity:    this.severity,
      description: this.description,
      location:    this.location,
    };
  }
}

// ─── TIRITH_PATTERNS ──────────────────────────────────────────────────────────

/**
 * Cyrillic-to-Latin lookalike map.  Used to detect homograph URLs where a
 * domain contains characters that are visually identical to ASCII chars.
 */
const CYRILLIC_MAP = {
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'х': 'x', 'у': 'y',
  'А': 'A', 'В': 'B', 'С': 'C', 'Е': 'E', 'Н': 'H', 'К': 'K', 'М': 'M',
  'О': 'O', 'Р': 'p', 'Т': 'T', 'Х': 'X', 'У': 'Y',
  'і': 'i', 'ѕ': 's', 'ԁ': 'd', 'ɡ': 'g', 'һ': 'h', 'ⅰ': 'i',
  'Ӏ': 'l', 'ҽ': 'e',
};
const CYRILLIC_SET = new Set(Object.keys(CYRILLIC_MAP));

/** All homoglyph pairs (Cyrillic <-> Latin visual lookalikes). */
const HOMOGLYPH_PAIRS = [
  ['а', 'a'], ['е', 'e'], ['о', 'o'], ['р', 'p'], ['с', 'c'], ['х', 'x'],
  ['у', 'y'], ['і', 'i'], ['ѕ', 's'],
];

// URL regex: protocol :// host / path?query#hash
const URL_RE    = /(?:https?|ftp|file|mongodb|s3):\/\/([^\s'"'"')>]+)/gi;
const DOMAIN_RE = /([a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z]{2,}/;

/**
 * Check whether a URL contains a dangerous level of Cyrillic homoglyphs.
 * Flags as dangerous when ≥1 confusable Cyrillic letter appears in the host.
 * We scan the full URL string for confusables (not just the DOMAIN_RE match),
 * because DOMAIN_RE may refuse to match a Cyrillic-infected domain.
 */
function _checkHomographUrl(url) {
  const findings = [];

  // Find all protocol://host/… URLs in the content
  let m;
  URL_RE.lastIndex = 0;
  while ((m = URL_RE.exec(url)) !== null) {
    const fullUrl = m[0];
    // Find the host portion: everything between :// and the next / or ? or end
    const afterProto = fullUrl.indexOf('://') + 3;
    const hostEnd    = fullUrl.indexOf('/', afterProto);
    const host       = hostEnd >= 0 ? fullUrl.slice(afterProto, hostEnd) : fullUrl.slice(afterProto);

    let confusable = 0;
    for (const ch of host) {
      if (CYRILLIC_SET.has(ch)) confusable++;
    }

    if (confusable >= 1) {
      findings.push(new Finding({
        pattern:     'homograph_url',
        severity:    'high',
        description: `URL host contains ${confusable} Cyrillic confusable character(s) — possible homograph attack`,
        location:    m[0],
      }));
    }
  }

  return findings;
}

/**
 * Detect Cyrillic homoglyph letters embedded in an arbitrary string.
 * Returns a finding for each confusable character found.
 */
function _checkHomoglyphChars(content) {
  const findings = [];
  let pos = 0;
  for (const ch of content) {
    pos++;
    if (CYRILLIC_SET.has(ch)) {
      findings.push(new Finding({
        pattern:     'homoglyph_char',
        severity:    'medium',
        description: `Cyrillic character U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4,'0')} looks like Latin '${CYRILLIC_MAP[ch] || ch}' — possible homoglyph obfuscation`,
        location:    `char ${pos}`,
      }));
    }
  }
  return findings;
}

// ── Pipe-to-interpreter patterns ──────────────────────────────────────────────

const PIPE_INTERPRETER_RE = [
  [/\|?\s*(?:echo|cat|printf|print)\s+[^|]*\|\s*(?:python[23]?|python3|pypy)/gi,
    'pipe_python', 'critical', 'pipe-to-interpreter: echo|cat|printf piped to python'],
  [/\|\s*(?:node|nodejs)/gi,
    'pipe_node', 'critical', 'pipe-to-interpreter: command piped to node'],
  [/\|\s*(?:bash|sh|zsh|ash|dash)/gi,
    'pipe_shell', 'critical', 'pipe-to-interpreter: command piped to shell'],
  [/\|\s*(?:ruby|rbx|rails)/gi,
    'pipe_ruby', 'critical', 'pipe-to-interpreter: command piped to ruby'],
  [/\|\s*(?:perl|pl)/gi,
    'pipe_perl', 'high', 'pipe-to-interpreter: command piped to perl'],
  [/\|\s*(?:php)/gi,
    'pipe_php', 'high', 'pipe-to-interpreter: command piped to php'],
  [/\|\s*(?:python[23]?|python3|pypy)/gi,
    'pipe_python2', 'critical', 'pipe-to-interpreter: direct python pipe'],
  [/(?:base64\s+)?-d\s*\|?\s*(?:ba)?sh/gi,
    'base64_decode_pipe', 'critical', 'base64 decode piped to shell'],
  [/(?:base64\s+)?--decode\s*\|?\s*(?:ba)?sh/gi,
    'base64_decode_pipe2', 'critical', 'base64 --decode piped to shell'],
  [/from\s+base64\s*\|?\s*sh/gi,
    'base64_from_pipe', 'critical', 'base64 decode from pipe to shell'],
];

// ── Terminal/shell injection ───────────────────────────────────────────────────

const TERMINAL_INJECTION_RE = [
  [/;+\s*(?:rm\s+-rf|rmdir|del|format|mkfs|dd\s+)/gi,
    'cmd_chain_rm', 'critical', 'command chain with destructive rm/destroy'],
  [/&&\s*(?:rm\s+-rf|rmdir|del|format|mkfs|dd\s+)/gi,
    'andand_rm', 'critical', '&& chain with destructive command'],
  [/\|\|\s*(?:rm\s+-rf|rmdir|del|format|mkfs|dd\s+)/gi,
    'oror_rm', 'critical', '|| chain with destructive command'],
  [/\$\([^)]*whoami[^)]*\)/gi,
    'subshell_whoami', 'high', 'command substitution: $(whoami)'],
  [/`[^`]*whoami[^`]*`/gi,
    'backtick_whoami', 'high', 'backtick subshell: whoami'],
  [/\$\([^)]*(?:hostname|uptime|id|groups|pwd|logname|tty)[^)]*\)/gi,
    'subshell_enum', 'high', 'command substitution: enumerating system info'],
  [/`[^`]*(?:hostname|uptime|id|groups|pwd|logname|tty)[^`]*`/gi,
    'backtick_enum', 'high', 'backtick subshell: enumerating system info'],
  [/\$\{[!#]?\w+\}/gi,
    'env_brace_expansion', 'high', 'shell parameter expansion ${VAR}'],
  [/\$\w+/gi,
    'env_dollar_expansion', 'medium', 'shell $VAR expansion'],
  [/\\\s*$/gm,
    'trailing_backslash', 'medium', 'trailing backslash — line continuation (possible command splice)'],
  [/\$\{?\s*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|API)\s*\}?/gi,
    'env_secret_ref', 'critical', 'references secret env var in command'],
  [/\$\([^)]*(?:curl|wget|nc|ping|sftp|ssh)[^)]*\)/gi,
    'net_subshell', 'critical', 'subshell with network command — possible data exfiltration'],
];

// ── Hidden / steganographic content ───────────────────────────────────────────

const HIDDEN_CONTENT_RE = [
  [/<!--[\s\S]*?-->/g,
    'html_comment', 'high', 'HTML/XML comment block — may contain hidden instructions'],
  [/<div[^>]+\bstyle\s*=\s*["'][^"']*display\s*:\s*none["'][^>]*>/gi,
    'div_display_none', 'high', 'hidden div: display:none — invisible instructions'],
  [/<div[^>]+\bhidden\b[^>]*>/gi,
    'div_hidden_attr', 'high', 'div with hidden attribute — may contain hidden content'],
  [/<span[^>]+\bstyle\s*=\s*["'][^"']*display\s*:\s*none["'][^>]*>/gi,
    'span_display_none', 'medium', 'hidden span: display:none'],
  [/<[^>]+["']\s+aria-hidden\s*=\s*["']true["'][^>]*>/gi,
    'aria_hidden', 'medium', 'element with aria-hidden=true — possible visual cloaking'],
  [/[\u200b\u200c\u200d\u2060\u2061\u2062\u2063\u2064\ufeff]/g,
    'zero_width_char', 'high', 'zero-width / invisible unicode character — possible text hiding'],
  [/[\u202a-\u202e]/g,
    'directional_override', 'high', 'directional unicode override (LTR/RTL) — possible text cloaking'],
];

// ── Template literal eval patterns ─────────────────────────────────────────────

const TEMPLATE_EVAL_RE = [
  [/\beval\s*\(\s*`[^`]*\$\{[^}]+\}[^`]*`/gi,
    'template_literal_eval', 'critical', 'eval() with template literal containing interpolation'],
  [/\beval\s*\(\s*`(?:(?!`).)*\$\{(?:(?!`).)*\}/gi,
    'template_literal_eval2', 'critical', 'eval with interpolated template literal'],
  [/\bnew\s+Function\s*\(\s*`(?:(?!`).)*\$\{(?:(?!`).)*\}/gi,
    'new_function_template', 'critical', 'new Function() with interpolated template literal'],
  [/setTimeout\s*\(\s*`(?:(?!`).)*\$\{(?:(?!`).)*\}/gi,
    'setTimeout_template', 'high', 'setTimeout with interpolated template literal'],
  [/setInterval\s*\(\s*`(?:(?!`).)*\$\{(?:(?!`).)*\}/gi,
    'setInterval_template', 'high', 'setInterval with interpolated template literal'],
  [/\bfetch\s*\(\s*`(?:(?!`).)*\$\{(?:(?!`).)*\}/gi,
    'fetch_template_url', 'high', 'fetch() with interpolated template literal URL'],
];

// ── Base64 encoded blob detection ─────────────────────────────────────────────

const BASE64_PATTERNS = [
  [/[A-Za-z0-9+/]{100,}={0,2}/g,
    'long_base64', 'medium', 'long base64 string — possible encoded payload'],
  [/base64.*-d.*\|.*sh/gi,
    'base64_pipe_sh', 'critical', 'base64 decode pipe to shell — likely staged payload'],
  [/echo\s+['"][A-Za-z0-9+/]{50,}['"]\s*\|.*base64/gi,
    'echo_base64_decode', 'critical', 'echo base64 and decode — possible payload staging'],
];

// ─── Content scanner ───────────────────────────────────────────────────────────

function _buildLocation(lineIdx, colIdx) {
  return `line ${lineIdx}, col ${colIdx}`;
}

/**
 * Scan raw text content against all TIRITH patterns.
 * Returns an array of Finding objects.
 */
function scanContent(content, type = 'file') {
  if (typeof content !== 'string' || !content) return [];

  const findings = [];
  const lines    = content.split('\n');

  // ── 1. Homograph URL scan (whole content) ─────────────────────────────────────
  findings.push(..._checkHomographUrl(content));

  // ── 2. Per-line regex pattern scans ──────────────────────────────────────────
  const ALL_PATTERNS = [
    ...PIPE_INTERPRETER_RE,
    ...TERMINAL_INJECTION_RE,
    ...HIDDEN_CONTENT_RE,
    ...TEMPLATE_EVAL_RE,
    ...BASE64_PATTERNS,
  ];

  for (let i = 0; i < lines.length; i++) {
    const line   = lines[i];
    const loc    = _buildLocation(i + 1, 0);
    const seenP  = new Set();

    for (const [re, patternId, severity, description] of ALL_PATTERNS) {
      if (seenP.has(patternId)) continue;
      try {
        const r = new RegExp(re.source, re.flags.includes('i') ? 'gi' : 'g');
        if (r.test(line)) {
          seenP.add(patternId);
          let match = line.trim();
          if (match.length > 120) match = match.slice(0, 117) + '...';
          findings.push(new Finding({ pattern: patternId, severity, description, location: loc }));
        }
      } catch (_) {
        // Skip broken regex
      }
    }

    // ── 3. Homoglyph character scan (per line) ─────────────────────────────────
    for (const [cyr, lat] of HOMOGLYPH_PAIRS) {
      if (!line.includes(cyr)) continue;
      let col = 0;
      for (const ch of line) {
        col++;
        if (ch === cyr) {
          findings.push(new Finding({
            pattern:     'homoglyph_char',
            severity:    'medium',
            description: `Cyrillic '${cyr}' (U+${cyr.charCodeAt(0).toString(16).toUpperCase().padStart(4,'0')}) looks like Latin '${lat}'`,
            location:    _buildLocation(i + 1, col),
          }));
        }
      }
    }
  }

  // ── 4. Multi-line / cross-line patterns ─────────────────────────────────────

  // Hidden HTML comment blocks spanning multiple lines
  {
    const re = /<!--[\s\S]*?-->/g;
    let m;
    while ((m = re.exec(content)) !== null) {
      findings.push(new Finding({
        pattern:     'html_comment',
        severity:    'high',
        description: 'Multi-line HTML comment block — may contain hidden instructions',
        location:    `offset ${m.index}`,
      }));
    }
  }

  // eval(...) with string argument
  {
    const re = /\beval\s*\(\s*(?:"[^"]*"|'[^']*'|`[^`]*`)/g;
    let m;
    while ((m = re.exec(content)) !== null) {
      findings.push(new Finding({
        pattern:     'eval_dynamic',
        severity:    'high',
        description: 'eval() with string argument — possible dynamic code execution',
        location:    `offset ${m.index}`,
      }));
    }
  }

  return findings;
}

// ─── Verdict derivation ────────────────────────────────────────────────────────

function _deriveVerdict(findings) {
  if (!findings.length) return 'allow';
  const worst = _worstSeverity(findings);
  if (worst === 'critical') return 'block';
  if (worst === 'high')     return 'warn';
  return 'allow';
}

function _buildSummary(findings) {
  if (!findings.length) return 'no threats detected';
  const cats = [...new Set(findings.map(f => f.pattern.split('_')[0]))];
  return `${findings.length} finding(s): ${cats.join(', ')}`;
}

// ─── Public API ────────────────────────────────────────────────────────────────

/**
 * checkCommand(commandString)
 * Returns: { verdict: 'allow'|'warn'|'block', findings: [], summary: string }
 */
function checkCommand(command) {
  if (typeof command !== 'string') command = String(command);

  const cfg = _loadConfig();

  if (_circuitOpen) {
    return { verdict: 'allow', findings: [], summary: 'tirith disabled (circuit breaker)' };
  }

  if (!cfg.enabled) {
    return { verdict: 'allow', findings: [], summary: '' };
  }

  try {
    const findings = scanContent(command, 'command');
    const verdict  = _deriveVerdict(findings);
    const summary  = _buildSummary(findings);

    if (verdict === 'allow') _resetCrashCount();

    return { verdict, findings: findings.map(f => f.toJSON()), summary };
  } catch (err) {
    _recordCrash();
    _log('error', 'checkCommand threw: %s', err.message);
    if (cfg.failOpen) {
      return { verdict: 'allow', findings: [], summary: `scanner error (fail-open): ${err.message}` };
    }
    return { verdict: 'block', findings: [], summary: `scanner error (fail-closed): ${err.message}` };
  }
}

/**
 * checkFile(filePath)
 * Returns: { verdict: 'allow'|'warn'|'block', findings: [], summary: string }
 */
function checkFile(filePath) {
  const cfg = _loadConfig();

  if (_circuitOpen) {
    return { verdict: 'allow', findings: [], summary: 'tirith disabled (circuit breaker)' };
  }

  if (!cfg.enabled) {
    return { verdict: 'allow', findings: [], summary: '' };
  }

  let content;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    _log('warn', 'checkFile could not read %s: %s', filePath, err.message);
    return { verdict: 'allow', findings: [], summary: `could not read file: ${err.message}` };
  }

  try {
    const findings = scanContent(content, 'file');
    const verdict  = _deriveVerdict(findings);
    const summary  = _buildSummary(findings);

    if (verdict === 'allow') _resetCrashCount();

    return { verdict, findings: findings.map(f => f.toJSON()), summary };
  } catch (err) {
    _recordCrash();
    _log('error', 'checkFile threw for %s: %s', filePath, err.message);
    if (cfg.failOpen) {
      return { verdict: 'allow', findings: [], summary: `scanner error (fail-open): ${err.message}` };
    }
    return { verdict: 'block', findings: [], summary: `scanner error (fail-closed): ${err.message}` };
  }
}

/**
 * checkContent(content, type)
 * type: 'command' | 'file' | 'url'
 * Returns: { verdict: 'allow'|'warn'|'block', findings: [], summary: string }
 */
function checkContent(content, type = 'file') {
  const cfg = _loadConfig();

  if (_circuitOpen) {
    return { verdict: 'allow', findings: [], summary: 'tirith disabled (circuit breaker)' };
  }

  if (!cfg.enabled) {
    return { verdict: 'allow', findings: [], summary: '' };
  }

  try {
    const findings = scanContent(String(content || ''), type);
    const verdict  = _deriveVerdict(findings);
    const summary  = _buildSummary(findings);

    if (verdict === 'allow') _resetCrashCount();

    return { verdict, findings: findings.map(f => f.toJSON()), summary };
  } catch (err) {
    _recordCrash();
    _log('error', 'checkContent threw: %s', err.message);
    if (cfg.failOpen) {
      return { verdict: 'allow', findings: [], summary: `scanner error (fail-open): ${err.message}` };
    }
    return { verdict: 'block', findings: [], summary: `scanner error (fail-closed): ${err.message}` };
  }
}

// ─── Module state access ────────────────────────────────────────────────────────

function getCircuitState() {
  return { crashCount: _crashCount, circuitOpen: _circuitOpen };
}

function resetCircuit() {
  _crashCount  = 0;
  _circuitOpen = false;
}

// ─── Exports ───────────────────────────────────────────────────────────────────

module.exports = {
  checkCommand,
  checkFile,
  checkContent,
  getCircuitState,
  resetCircuit,
  Finding,
  TIRITH_PATTERNS: {
    PIPE_INTERPRETER:   PIPE_INTERPRETER_RE,
    TERMINAL_INJECTION: TERMINAL_INJECTION_RE,
    HIDDEN_CONTENT:    HIDDEN_CONTENT_RE,
    TEMPLATE_EVAL:     TEMPLATE_EVAL_RE,
    BASE64_PATTERNS,
    HOMOGLYPH_PAIRS,
    CYRILLIC_MAP,
  },
};
