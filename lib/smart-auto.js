'use strict';
// SMART AUTO — provider/model selection intelligence for streamChatAuto.
// Three layers (operator board: SMART AUTO + SESSION AFFINITY + OUTPUT GATE):
//
// 1. SESSION AFFINITY — once a session has a healthy serving model, keep it.
//    Failover only on actual failure (health tracker already handles that).
// 2. MODEL-CLASS FILTER — exclude classifier/embedding/VL-only models from
//    chat routing. HTTP 200 from a content-safety classifier is not a good
//    answer; it's a wrong semantic type.
// 3. OUTPUT-QUALITY GATE — catastrophic no-space garbage, empty responses,
//    and classifier-style output are REJECTED before AUTO declares success;
//    the caller retries the next candidate.

const fs = require('fs');
const path = require('path');
const PATHS = require('./paths');

// ── 1. SESSION AFFINITY ──────────────────────────────────────────────
const affinityFile = path.join(PATHS.DATA_ROOT, 'provider-health', 'session-affinity.json');
let _affinity = null;
try { _affinity = JSON.parse(fs.readFileSync(affinityFile, 'utf8')); } catch { _affinity = {}; }

function saveAffinity() {
  try {
    fs.mkdirSync(path.dirname(affinityFile), { recursive: true });
    const tmp = affinityFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(_affinity));
    fs.renameSync(tmp, affinityFile);
  } catch { /* non-fatal */ }
}

// Returns {provider, model} if this session has an affinity that isn't the
// excluded candidate. TTL 30min so stale sessions don't pin forever.
function getSessionAffinity(sessionId) {
  if (!sessionId) return null;
  const rec = _affinity[sessionId];
  if (!rec || !rec.provider) return null;
  if (Date.now() - rec.at > 30 * 60 * 1000) { delete _affinity[sessionId]; return null; }
  return rec;
}

function setSessionAffinity(sessionId, provider, model, reason) {
  if (!sessionId || !provider) return;
  // Cap map size.
  const ids = Object.keys(_affinity);
  if (ids.length > 200 && !_affinity[sessionId]) delete _affinity[ids[0]];
  _affinity[sessionId] = { provider, model: model || null, at: Date.now(), reason: reason || 'success' };
  saveAffinity();
}

function clearSessionAffinity(sessionId, reason) {
  if (sessionId && _affinity[sessionId]) {
    delete _affinity[sessionId];
    saveAffinity();
  }
}

// ── 2. MODEL-CLASS FILTER ────────────────────────────────────────────
// Substrings that mark a model as wrong SEMANTIC TYPE for ordinary chat.
const BAD_MODEL_PATTERNS = [
  /classif/i, /moderation/i, /safety/i, /guard/i, /content-filter/i,
  /embed/i, /rerank/i, /vl\b/i, /vision(-only)?$/i, /ocr/i, /whisper/i,
  /tts/i, /speech/i, /audio/i, /image-gen/i, /dall|flux|stable-diff/i,
];

function isChatCapableModel(modelId) {
  if (!modelId || typeof modelId !== 'string') return true; // unknown → allow (provider default)
  return !BAD_MODEL_PATTERNS.some((re) => re.test(modelId));
}

// ── 3. OUTPUT-QUALITY GATE ───────────────────────────────────────────
// Inspects accumulated visible text. Returns null when sane, else a reason.
function checkOutputQuality(text) {
  if (text == null) return 'empty response';
  const t = String(text);
  if (!t.trim()) return 'empty response';

  // Classifier-style receipt instead of an answer.
  if (/^\s*(User Safety|Safety classification)\s*:\s*\w+/i.test(t)) {
    return 'classifier-style output, not chat';
  }

  // No-space word soup: long alphabetic runs that aren't URLs/code/paths.
  // Only flag when it's pervasive (>25% of characters are inside fused runs).
  if (t.length > 200 && !/(https?:\/\/|\/|\{|<)/.test(t.slice(0, 80))) {
    const runs = t.match(/[A-Za-z]{22,}/g) || [];
    const runChars = runs.reduce((n, r) => n + r.length, 0);
    if (runChars / t.length > 0.25) {
      return 'formatting collapse (no-space word soup)';
    }
  }
  return null;
}

module.exports = {
  getSessionAffinity,
  setSessionAffinity,
  clearSessionAffinity,
  isChatCapableModel,
  checkOutputQuality,
};
