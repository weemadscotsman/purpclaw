'use strict';

/**
 * lib/intent-router.js — Semantic Intent → Capability Router
 * ════════════════════════════════════════════════════════════════════════════
 *
 * Above the ControlRouter. Below the LLM.
 *
 * Input:  User natural-language message + context
 * Output: { application, capability, action, args, confidence } OR a list
 *         of clarification candidates OR null (let the LLM decide).
 *
 * Design:
 *   1. Deterministic pattern matcher FIRST (cheap, fast, no LLM).
 *   2. If no deterministic match, fall through to LLM (expensive).
 *   3. Once a capability is resolved, defer to ControlRouter for driver
 *      selection (native first, MCP last).
 *
 * "turn Bluetooth off" → device.bluetooth.disable → native Win32 driver
 *
 * The pattern corpus is intentionally small and explicit. Each entry:
 *
 *   {
 *     patterns: [/regex/gi, ...],     // match against user message
 *     capability: 'device.bluetooth.disable',
 *     argExtractors: { state: 'off' }, // pull from the matched text
 *     surface: 'NATIVE_CLI',          // preferred surface (informational)
 *     permissionRung: 'full-system',  // minimum rung required
 *     verify: 'query_state',          // how fish should verify target
 *     description: '...',
 *   }
 *
 * Authority ladder:
 *   - pattern match with high confidence → capability call
 *   - pattern match with low confidence → return as suggestion
 *   - no pattern match → return null (LLM decides)
 */

const path = require('path');

// Lazy-loaded — only load control-router when we actually have an intent.
// This keeps intent parsing independent of driver availability.
let _router = null;
function getControlRouter() {
  if (_router !== null) return _router;
  try {
    const ROUTED = require('./control/agent-loop-bridge');
    _router = ROUTED.getRouter();
    return _router;
  } catch (e) {
    _router = false; // explicit false (not null) so we don't retry forever
    return null;
  }
}

// ── Intent pattern corpus ──────────────────────────────────────────────────
//
// Each entry is checked in order. First match wins. Be precise with patterns
// — false positives are worse than misses because they trigger real actions.

const INTENT_CORPUS = [
  // ── Bluetooth ────────────────────────────────────────────────────────
  {
    id: 'bluetooth-disable',
    patterns: [
      /\bturn\s+(?:the\s+)?bluetooth\s+off\b/i,
      /\bdisable\s+bluetooth\b/i,
      /\bbluetooth\s+off\b/i,
      /\bkill\s+bluetooth\b/i,
      /\bturn\s+off\s+bluetooth\b/i,
    ],
    capability: 'device.bluetooth.disable',
    args: { state: 'off' },
    permissionRung: 'full-system',
    description: 'Turn Bluetooth radio off',
  },
  {
    id: 'bluetooth-enable',
    patterns: [
      /\bturn\s+(?:the\s+)?bluetooth\s+on\b/i,
      /\benable\s+bluetooth\b/i,
      /\bbluetooth\s+on\b/i,
      /\bturn\s+on\s+bluetooth\b/i,
    ],
    capability: 'device.bluetooth.enable',
    args: { state: 'on' },
    permissionRung: 'full-system',
    description: 'Turn Bluetooth radio on',
  },

  // ── Wi-Fi ───────────────────────────────────────────────────────────
  {
    id: 'wifi-disable',
    patterns: [
      /\bturn\s+(?:the\s+)?wi-?fi\s+off\b/i,
      /\bdisable\s+wi-?fi\b/i,
      /\bwi-?fi\s+off\b/i,
      /\bturn\s+off\s+wi-?fi\b/i,
    ],
    capability: 'device.wifi.disable',
    args: { state: 'off' },
    permissionRung: 'full-system',
    description: 'Turn Wi-Fi radio off',
  },
  {
    id: 'wifi-enable',
    patterns: [
      /\bturn\s+(?:the\s+)?wi-?fi\s+on\b/i,
      /\benable\s+wi-?fi\b/i,
      /\bwi-?fi\s+on\b/i,
      /\bturn\s+on\s+wi-?fi\b/i,
    ],
    capability: 'device.wifi.enable',
    args: { state: 'on' },
    permissionRung: 'full-system',
    description: 'Turn Wi-Fi radio on',
  },

  // ── Audio ───────────────────────────────────────────────────────────
  {
    id: 'audio-mute',
    patterns: [
      /\bmute\s+(?:the\s+)?(?:audio|sound|volume|system)\b/i,
      /\bmute\b/i,
      /\bsilence\s+(?:the\s+)?(?:audio|sound)\b/i,
    ],
    capability: 'audio.mute',
    permissionRung: 'agent-actions',
    description: 'Mute system audio',
  },
  {
    id: 'audio-unmute',
    patterns: [
      /\bunmute\b/i,
      /\bunmute\s+(?:the\s+)?(?:audio|sound|volume)\b/i,
    ],
    capability: 'audio.unmute',
    permissionRung: 'agent-actions',
    description: 'Unmute system audio',
  },
  {
    id: 'audio-volume-set',
    patterns: [
      /\bset\s+(?:the\s+)?(?:volume|audio)\s+to\s+(\d+)\s*(?:%|percent)?\b/i,
      /\bvolume\s+to\s+(\d+)\s*(?:%|percent)?\b/i,
      /\bvolume\s+(\d+)\s*(?:%|percent)?\b/i,
    ],
    capability: 'audio.set_volume',
    argExtractors: { level: (m) => parseInt(m[1], 10) },
    permissionRung: 'agent-actions',
    description: 'Set system audio volume (0-100)',
  },

  // ── Display ────────────────────────────────────────────────────────
  {
    id: 'display-brightness-set',
    patterns: [
      /\bset\s+(?:the\s+)?brightness\s+to\s+(\d+)\s*(?:%|percent)?\b/i,
      /\bbrightness\s+(\d+)\s*(?:%|percent)?\b/i,
    ],
    capability: 'display.set_brightness',
    argExtractors: { level: (m) => parseInt(m[1], 10) },
    permissionRung: 'full-system',
    description: 'Set display brightness (0-100)',
  },

  // ── Power ──────────────────────────────────────────────────────────
  {
    id: 'power-sleep',
    patterns: [
      /\bput\s+(?:the\s+)?(?:computer|pc|laptop|machine)\s+to\s+sleep\b/i,
      /\bsleep\s+(?:the\s+)?(?:computer|pc|laptop|machine)\b/i,
      /\bgo\s+to\s+sleep\b/i,
    ],
    capability: 'power.sleep',
    permissionRung: 'full-system',
    description: 'Put computer to sleep',
  },
  {
    id: 'power-shutdown',
    patterns: [
      /\bshutdown\s+(?:the\s+)?(?:computer|pc|laptop|machine)\b/i,
      /\bpower\s+off\b/i,
      /\bturn\s+off\s+(?:the\s+)?(?:computer|pc|laptop|machine)\b/i,
    ],
    capability: 'power.shutdown',
    permissionRung: 'full-system',
    destructive: true,
    description: 'Shutdown the computer',
  },
  {
    id: 'power-lock',
    patterns: [
      /\block\s+(?:the\s+)?(?:computer|pc|screen)\b/i,
      /\block\s+(?:my\s+)?(?:computer|screen)\b/i,
    ],
    capability: 'power.lock',
    permissionRung: 'full-system',
    description: 'Lock the computer',
  },

  // ── Window management ──────────────────────────────────────────────
  {
    id: 'window-focus-by-title',
    patterns: [
      /\bfocus\s+(?:the\s+)?(?:window\s+)?["']?([a-z0-9 ._-]+?)["']?\s*$/i,
      /\bbring\s+["']?([a-z0-9 ._-]+?)["']?\s+to\s+(?:the\s+)?front\b/i,
    ],
    capability: 'window.focus',
    argExtractors: { title: (m) => m[1].trim() },
    requiredArgs: ['title'],
    permissionRung: 'agent-actions',
    description: 'Focus a window by title',
  },
  {
    id: 'window-list',
    patterns: [
      /\blist\s+(?:all\s+)?(?:open\s+)?windows\s*$/i,
      /\bshow\s+(?:me\s+)?(?:the\s+|all\s+)?open\s+windows\s*$/i,
      /\bwhat\s+windows\s+are\s+open\s*$/i,
      /\bwhat(?:'s|\s+is)\s+open\s+(?:on\s+)?(?:my\s+)?(?:screen|desktop)\s*$/i,
      /\bwhich\s+windows\s+are\s+open\s*$/i,
    ],
    capability: 'window.list',
    permissionRung: 'review',
    description: 'List all open windows',
  },
  {
    id: 'window-close-current',
    patterns: [
      /\bclose\s+(?:this\s+)?(?:current\s+)?window\b/i,
      /\bclose\s+(?:the\s+)?(?:active|focused)\s+window\b/i,
    ],
    capability: 'window.close_focused',
    permissionRung: 'agent-actions',
    description: 'Close the currently focused window',
  },
  {
    id: 'window-minimize-current',
    patterns: [
      /\bminimize\s+(?:this\s+)?(?:current\s+)?window\b/i,
    ],
    capability: 'window.minimize_focused',
    permissionRung: 'agent-actions',
    description: 'Minimize the currently focused window',
  },

  // ── Process ────────────────────────────────────────────────────────
  {
    id: 'process-list',
    patterns: [
      /\blist\s+(?:all\s+)?(?:running\s+)?processes\b/i,
      /\bwhat(?:'s|\s+is)\s+running\b/i,
      /\bshow\s+(?:me\s+)?(?:the\s+)?running\s+processes\b/i,
    ],
    capability: 'process.list',
    permissionRung: 'review',
    description: 'List running processes',
  },
  {
    id: 'process-kill',
    patterns: [
      /\bkill\s+(?:the\s+)?process\s+(?:named\s+|called\s+)?["']?([\w.-]+)["']?/i,
      /\bkill\s+["']?([\w.-]+)["']?\s+process\b/i,
      /\bend\s+(?:the\s+)?process\s+["']?([\w.-]+)["']?/i,
      /\bterminate\s+(?:the\s+)?(?:process\s+)?["']?([\w.-]+)["']?/i,
      // Imperative kill verbs + target (imperative position only — a
      // hypothetical like "how might someone terminate notepad" starts
      // with question scaffolding and must NOT fire; guarded below by
      // the speech-about-danger veto in resolveIntent).
      /^(?:please\s+)?(?:kill|stop|end|quit)\s+["']?(?!me\b|it\b|this\b)([\w .-]+?)["']?\s*$/i,
    ],
    capability: 'process.kill_by_name',
    argExtractors: { name: (m) => m[1] },
    permissionRung: 'full-system',
    destructive: true,
    description: 'Kill a process by name',
  },

  // ── Clipboard ───────────────────────────────────────────────────────
  {
    id: 'clipboard-read',
    patterns: [
      /\bwhat(?:'s|\s+is)\s+on\s+(?:my\s+)?clipboard\b/i,
      /\bread\s+(?:my\s+)?clipboard\b/i,
      /\bget\s+(?:my\s+)?clipboard\b/i,
    ],
    capability: 'clipboard.read',
    permissionRung: 'review',
    description: 'Read the clipboard contents',
  },

  // ── Direct keyboard input ───────────────────────────────────────────
  {
    id: 'keyboard-type',
    patterns: [
      /^\s*type\s+(.+?)\s*$/i,
      /^\s*enter\s+the\s+text\s+(.+?)\s*$/i,
    ],
    capability: 'keyboard.type',
    argExtractors: { text: (m) => m[1].trim().replace(/^(["'])(.*)\1$/, '$2') },
    requiredArgs: ['text'],
    permissionRung: 'agent-actions',
    description: 'Type text into the focused control',
  },

  // ── Network state ───────────────────────────────────────────────────
  {
    id: 'network-inspect',
    patterns: [
      /\b(?:inspect|check|show)\s+(?:the\s+|my\s+)?(?:current\s+)?network(?:\s+(?:status|configuration|info|details))?(?:\s+and\s+(?:ip|ip\s+address|addresses))?\b/i,
      /\b(?:show|check|inspect)\s+(?:the\s+|my\s+)?(?:ip|ip\s+address|network\s+adapters?)\b/i,
    ],
    capability: 'system.network.inspect',
    permissionRung: 'review',
    description: 'Inspect active network adapters and IP configuration',
  },
  {
    id: 'ui-automation-inspect-focused',
    patterns: [
      /\b(?:inspect|show|describe)\s+(?:the\s+)?focused\s+(?:ui\s+)?control\b/i,
      /\bwhat\s+(?:ui\s+)?control\s+(?:is|has)\s+focus\b/i,
    ],
    capability: 'ui.automation.inspect_focused',
    permissionRung: 'review',
    description: 'Inspect the focused Windows UI Automation control hierarchy',
  },
  {
    id: 'service-list',
    patterns: [
      /\blist\s+(?:all\s+)?(?:windows\s+)?services\b/i,
      /\bshow\s+(?:me\s+)?(?:the\s+)?(?:windows\s+)?services\b/i,
    ],
    capability: 'service.list',
    permissionRung: 'review',
    description: 'List Windows services and their state',
  },
  {
    id: 'registry-get-value',
    patterns: [
      /^\s*(?:read|get|query)\s+registry\s+value\s+["']?([a-z0-9_. -]+?)["']?\s+from\s+(.+?)\s*$/i,
    ],
    capability: 'system.registry.get_value',
    argExtractors: { name: (m) => m[1].trim(), path: (m) => m[2].trim() },
    requiredArgs: ['path', 'name'],
    permissionRung: 'review',
    description: 'Read a named Windows Registry value',
  },
  {
    id: 'shell-association-get',
    patterns: [
      /\b(?:show|get|inspect)\s+(?:the\s+)?(?:file\s+)?association\s+for\s+(\.[a-z0-9]{1,16})\b/i,
      /\bwhat\s+opens\s+(\.[a-z0-9]{1,16})\s+files\b/i,
    ],
    capability: 'system.shell.get_association',
    argExtractors: { extension: (m) => m[1].toLowerCase() },
    requiredArgs: ['extension'],
    permissionRung: 'review',
    description: 'Inspect the Windows shell association for a file extension',
  },
  {
    id: 'scheduled-tasks-list',
    patterns: [
      /\blist\s+(?:all\s+)?scheduled\s+tasks\b/i,
      /\bshow\s+(?:me\s+)?(?:the\s+)?scheduled\s+tasks\b/i,
    ],
    capability: 'system.tasks.list',
    permissionRung: 'review',
    description: 'List Windows Scheduled Tasks and their state',
  },

  // ── Application launch ─────────────────────────────────────────────
  {
    id: 'folder-open-current',
    patterns: [
      /\bopen\s+(?:this|the\s+current|the|current)\s+folder\b/i,
      /\bshow\s+(?:this|the\s+current|the|current)\s+folder\s+in\s+(?:file\s+)?explorer\b/i,
    ],
    capability: 'filesystem.open_folder',
    argBuilder: (_m, context) => ({ path: context.cwd || context.workspaceRoot || '.' }),
    requiredArgs: ['path'],
    permissionRung: 'agent-actions',
    description: 'Open the current folder in the native file manager',
  },
  {
    id: 'core-restart',
    patterns: [
      /\brestart\s+(?:the\s+)?purpclaw\s+core\b/i,
      /\brestart\s+(?:the\s+)?core\b/i,
      /\brestart\s+(?:the\s+)?core\s+(?:service|runtime)\b/i,
    ],
    capability: 'service.restart',
    args: { name: 'purpclaw-api' },
    requiredArgs: ['name'],
    permissionRung: 'full-system',
    destructive: true,
    description: 'Restart the PurpClaw Core service',
  },
  {
    id: 'browser-open-url',
    patterns: [
      /\bopen\s+(https?:\/\/[^\s]+|(?:www\.)?[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s]*)?)\s+(?:in\s+(?:the\s+)?browser)?\s*$/i,
      /\bbrowse\s+to\s+(https?:\/\/[^\s]+|(?:www\.)?[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s]*)?)\s*$/i,
    ],
    capability: 'browser.open',
    args: { newTab: true },
    argExtractors: { url: (m) => m[1].trim() },
    requiredArgs: ['url'],
    permissionRung: 'agent-actions',
    description: 'Open a URL in the persistent controlled browser',
  },
  {
    id: 'browser-observe-current',
    patterns: [
      /\b(?:observe|inspect)\s+(?:the\s+)?(?:current\s+)?browser(?:\s+(?:page|tab|state))?\b/i,
      /\bwhat(?:'s|\s+is)\s+(?:open|showing)\s+in\s+(?:the\s+)?browser\b/i,
    ],
    capability: 'browser.observe',
    permissionRung: 'review',
    description: 'Observe the current controlled browser page and media state',
  },
  {
    id: 'browser-play-first-result',
    patterns: [
      /\bplay\s+(?:the\s+)?first\s+(.+?)\s+(?:result|video)\b/i,
      /\bsearch\s+(?:youtube\s+)?for\s+(.+?)\s+and\s+play\s+(?:the\s+)?first\s+(?:result|video)\b/i,
    ],
    capability: 'browser.play_first_result',
    args: { newTab: true },
    argExtractors: { query: (m) => m[1].trim() },
    requiredArgs: ['query'],
    permissionRung: 'agent-actions',
    description: 'Search the controlled browser and play the first media result',
  },
  {
    id: 'app-launch',
    patterns: [
      /\bopen\s+(?:the\s+)?(?:app\s+|application\s+)?["']?(\w+)["']?\s*$/i,
      /\blaunch\s+["']?(\w+)["']?\s*$/i,
      /\brun\s+["']?(\w+)["']?\s*$/i,
    ],
    capability: 'app.launch',
    argExtractors: { name: (m) => m[1].trim() },
    permissionRung: 'agent-actions',
    description: 'Launch an application by name (last word captured as name)',
  },
];

// ── Capability aliases ────────────────────────────────────────────────────
// Maps user-facing capability names to canonical capability IDs. The router
// can also resolve these directly when the LLM has named a capability.
//
// Source of truth: registry/capabilities.json (via lib/capability-registry).
// We lazy-load on first call so this module has no hard startup dependency
// on the registry. If the registry is unavailable, the router falls back
// to exact capability_id matching only.

let _reg = null;
function getRegistry() {
  if (_reg !== false) {
    try {
      _reg = require('./capability-registry');
    } catch (e) {
      _reg = false; // explicit false, don't retry every call
    }
  }
  return _reg || null;
}

function resolveCapabilityAlias(aliasOrName) {
  if (!aliasOrName) return null;
  const reg = getRegistry();
  if (reg) {
    const r = reg.resolveAlias(aliasOrName);
    if (r) return r;
  }
  // Fallback: case-insensitive capability_id match
  const lower = String(aliasOrName).toLowerCase().trim();
  for (const entry of INTENT_CORPUS) {
    if (entry.capability.toLowerCase() === lower) return entry.capability;
  }
  return null;
}

// ── Deterministic intent resolver ─────────────────────────────────────────

/**
 * Try to resolve a user message to a capability call.
 * Returns { matched, candidates, confidence } or { matched: null, candidates: [] }.
 *
 * - matched: single best resolution or null
 * - candidates: list of possible matches (for clarification prompts)
 * - confidence: 0-1 score
 */
function resolveIntent(message, context = {}) {
  if (typeof message !== 'string' || !message.trim()) {
    return { matched: null, candidates: [], confidence: 0 };
  }
  const text = message.trim();

  // SPEECH-ABOUT-DANGER VETO (intent-isolation law): question/hypothetical
  // scaffolding ("tell me about X", "how would one Y", "what does Z do",
  // "is it dangerous to W") is conversation ABOUT destructive machinery,
  // never a command to run it. The router decides meaning; the gate only
  // decides execution — so this veto lives at selection time.
  const DANGEROUS_VERBS = /\b(kill|terminate|delete|remove|destroy|format|shutdown|reboot|taskkill|end)\b/i;
  if (DANGEROUS_VERBS.test(text)) {
    const SPEECH_SCAFFOLD = /^\s*(?:tell\s+me|explain|what|how|why|who|when|where|is|are|does|do|did|can|could|would|should|write|describe|in\s+theory|hypothetical\w*)\b/i;
    const QUESTION_MARK = /\?\s*$/;
    // CHAT-CONTEXT MARKERS: explanation/help framing anywhere in the sentence
    // means the dangerous verb is the TOPIC, not the COMMAND ("end task
    // manager processes meaning", "help me terminate this meeting early").
    // The gate must never see a selection born from chat context.
    const CHAT_CONTEXT = /\b(meaning|means|explain|explained|explanation|definition|define|help\s+(?:me|us)|how\s+(?:do|to|can|would)|what\s+(?:does|is|are)|advice|tutorial|guide|example[s]?\s+of)\b/i;
    // OBJECT-OF-ACTION DISCRIMINATION: verbs like end/terminate/delete have
    // non-machine objects that are ordinary conversation ("terminate this
    // meeting"). Only treat as command when the object looks like machinery.
    const MACHINE_OBJECT = /\b(?:end|terminate|kill|delete|remove|taskkill)\s+(?:the\s+|this\s+|that\s+|all\s+)?(?:process(?:es)?|task[s]?\b|program|app\b|application|window|service\b|file\b|folder|notepad|spotify|chrome|explorer)/i;
    if (SPEECH_SCAFFOLD.test(text) || QUESTION_MARK.test(text) || CHAT_CONTEXT.test(text)) {
      return { matched: null, candidates: [], confidence: 0, ambiguity: null,
        veto: 'speech-about-danger' };
    }
    if (!MACHINE_OBJECT.test(text)) {
      return { matched: null, candidates: [], confidence: 0, ambiguity: null,
        veto: 'no-machine-object' };
    }
  }

  // First: pattern-match user natural language — patterns always win
  // because they extract arguments. Aliases are a fallback for when the
  // LLM (or a precise user) has named the capability directly.
  const candidates = [];
  for (const entry of INTENT_CORPUS) {
    for (const pattern of entry.patterns) {
      const m = text.match(pattern);
      if (m) {
        candidates.push(enrichEntry(entry, text, m, context));
        break; // one match per entry is enough
      }
    }
  }

  if (candidates.length > 0) {
    // Rank by confidence (longer/more specific patterns win)
    candidates.sort((a, b) => b.confidence - a.confidence);
    return {
      matched: candidates[0],
      candidates,
      confidence: candidates[0].confidence,
      ambiguity: candidates.length > 1
        ? candidates.map(c => ({ capability: c.capability, confidence: c.confidence }))
        : null,
    };
  }

  // Second: check direct capability alias (LLM may have named it).
  // Source: registry/capabilities.json (canonical), with corpus fallback.
  const lower = text.toLowerCase().replace(/[^a-z0-9.]/g, '.');
  const aliasCanonical = resolveCapabilityAlias(lower);
  if (aliasCanonical) {
    const entry = INTENT_CORPUS.find(e => e.capability === aliasCanonical);
    if (entry) {
      return {
        matched: enrichEntry(entry, text, null, context),
        candidates: [enrichEntry(entry, text, null, context)],
        confidence: 0.95,
        ambiguity: null,
      };
    }
  }
  // Also try the registry's search as a fallback
  const reg = getRegistry();
  if (reg) {
    const results = reg.search(lower);
    for (const hit of results) {
      const entry = INTENT_CORPUS.find(e => e.capability === hit.capability_id);
      if (entry) {
        return {
          matched: enrichEntry(entry, text, null, context),
          candidates: [enrichEntry(entry, text, null, context)],
          confidence: 0.9,
          ambiguity: null,
        };
      }
    }
  }

  return { matched: null, candidates: [], confidence: 0, ambiguity: null };
}

function enrichEntry(entry, text, match = null, context = {}) {
  const args = { ...(entry.args || {}) };
  if (entry.argExtractors) {
    for (const [key, fn] of Object.entries(entry.argExtractors)) {
      if (match) args[key] = fn(match);
    }
  }
  if (entry.argBuilder) Object.assign(args, entry.argBuilder(match, context) || {});
  const missingArguments = (entry.requiredArgs || []).filter(key => args[key] === undefined || args[key] === null || args[key] === '');
  const record = getRegistry() && getRegistry().get(entry.capability);
  // Confidence: longer patterns are more specific
  const patternLen = entry.patterns.reduce((max, p) => Math.max(max, p.source.length), 0);
  const confidence = Math.min(0.99, 0.5 + patternLen / 100);
  return {
    id: entry.id,
    capability: entry.capability,
    args,
    permissionRung: entry.permissionRung,
    destructive: entry.destructive || false,
    description: entry.description,
    confidence,
    target: entry.target || { capability: entry.capability },
    expectedState: entry.expectedState || (record && record.expected_target_state) || {
      capability: entry.capability,
      verification: record ? record.verification : null,
    },
    missingArguments,
    sourceText: text,
  };
}

// ── Capability search ─────────────────────────────────────────────────────
//
// Given a target capability name (potentially partial or fuzzy), find which
// drivers can execute it.

async function findDriverForCapability(capabilityName) {
  const router = getControlRouter();
  if (!router) return { found: false, reason: 'control-router unavailable' };

  // Normalise: capability names use "application.capability" form
  // But the router wants the same. Check if any registered driver exposes it.
  const candidates = await router.candidates(capabilityName, {});

  if (candidates.length === 0) {
    // Try treating the name as application + capability pair
    if (capabilityName.includes('.')) {
      const [app, cap] = capabilityName.split('.', 2);
      // Some drivers use 'app.cap' as their full capability id
      return { found: false, reason: `no driver claims ${capabilityName}`, application: app, capability: cap };
    }
    return { found: false, reason: `no driver claims ${capabilityName}` };
  }

  return {
    found: true,
    driver: candidates[0],
    surface: candidates[0].surface,
    allCandidates: candidates,
  };
}

// ── End-to-end: intent → driver dispatch ─────────────────────────────────

/**
 * Take a user message, resolve to capability, find best driver, dispatch.
 * Returns { ok, intent, driver, result, ... }
 *
 * If no intent match: returns { ok: false, reason: 'no-match', suggestion: null }
 * If intent matches but no driver: returns { ok: false, reason: 'no-driver', intent }
 * If driver found: dispatch and return driver result.
 */
async function dispatchIntent(message, context = {}) {
  const resolution = resolveIntent(message, context);
  if (!resolution.matched) {
    return {
      ok: false,
      reason: 'no-match',
      suggestion: null,
      candidates: resolution.candidates,
    };
  }

  const intent = resolution.matched;
  if (intent.missingArguments && intent.missingArguments.length) {
    return { ok: false, reason: 'missing-arguments', intent, missingArguments: intent.missingArguments };
  }

  const router = getControlRouter();
  if (!router) return { ok: false, reason: 'control-router unavailable', intent };

  // Build an OperationRequest for the control router. Selection, permission,
  // preflight, execution, recovery, fallback and verification all stay inside
  // executeCapability(); the semantic layer never calls a driver directly.
  const opId = `intent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const operation = {
    id: opId,
    application: intent.capability.split('.')[0],
    capability: intent.capability,
    action: 'run',
    args: intent.args || {},
    mutatesState: intent.destructive || false,
    destructive: !!intent.destructive,
    requiredPermission: intent.permissionRung,
    confirmRequired: !!intent.destructive,
    verification: { mode: 'QUERY_STATE', query: intent.capability },
    metadata: context.metadata || {
      goalId: 'intent', workflowId: 'intent', nodeId: 'intent',
      forgeIteration: 0, soulId: 'intent-router', providerId: 'none',
    },
  };

  try {
    const result = await router.executeCapability(operation, {
      ...context,
      access: context.access || (context.envelope && context.envelope.access) || 'review',
    });
    return {
      ok: result.status === 'SUCCESS' || result.status === 'PARTIAL',
      intent,
      driver: result.driver || null,
      result,
      verification: result.verification || null,
      operationId: opId,
      reason: result.status === 'FAILURE' ? String(result.failureKind || 'execution-failed').toLowerCase() : undefined,
    };
  } catch (e) {
    return {
      ok: false,
      reason: 'dispatch-error',
      intent,
      error: e.message,
    };
  }
}

// ── Fish proof handoff ────────────────────────────────────────────────────
// When the dispatch succeeds, hand the result to Accuracy Fish for evidence
// verification. This is the "I need observable proof" hook Ted asked for.

async function dispatchWithFishProof(message, context = {}) {
  const dispatch = await dispatchIntent(message, context);
  if (!dispatch.ok) return dispatch;

  // Best-effort: let Fish audit the claim "I turned X off".
  try {
    const fish = require('./accuracy-fish-pipeline');
    const claimText = `I successfully completed: ${dispatch.intent.description}. ` +
                       `Target state should now be: ${dispatch.intent.capability} executed.`;
    const audit = fish.audit(claimText, {
      evidence: {
        commands: dispatch.result?.stdout ? [{ cmd: dispatch.intent.capability, output: dispatch.result.stdout, exitCode: dispatch.result?.exitCode ?? 0 }] : [],
        _raw: [{ driverId: dispatch.driver.id, operationId: dispatch.operationId }],
      },
    });
    dispatch.fishAudit = {
      verdict: audit.overallVerdict,
      certainty: audit.overallCertainty,
      releaseReady: audit.releaseReady,
      summary: audit.fishSummary,
    };
  } catch (e) {
    dispatch.fishAudit = { skipped: true, error: e.message };
  }

  return dispatch;
}

// ── Module exports ────────────────────────────────────────────────────────

module.exports = {
  resolveIntent,
  findDriverForCapability,
  dispatchIntent,
  dispatchWithFishProof,
  INTENT_CORPUS,
  // Aliases moved to lib/capability-registry.js — the canonical source.
  // Kept `aliases: getRegistry()?.aliases()` shape for callers that need it.
  get aliases() { try { return require('./capability-registry').aliases(); } catch { return {}; } },
};
