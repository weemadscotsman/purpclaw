'use strict';
/**
 * babysitter/drift-detector — deterministic scope-drift scoring. Zero LLM cost.
 *
 * Three signals:
 *   A) file-path overlap: touched files vs tokenized ROOT_REQUEST nouns
 *   B) mutation under conversational intent = instant flag
 *   C) wandering: no queued next actions while tool calls keep flowing
 *
 * Score 0–100. flagged at >= 60.
 */

const STOPWORDS = new Set(['the','a','an','and','or','to','of','in','on','for','with','is','are','be',
  'fix','add','make','create','update','change','please','can','you','it','this','that','file','files']);

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9_\-./\\ ]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOPWORDS.has(w));
}

/**
 * @param {{rootRequest: {text:string}|null, recentTools: string[],
 *          mutationTool: boolean, filesTouched: string[], nextActions: any[]}} p
 * @returns {{score:number, flagged:boolean, reasons:string[], steering:(string|null)}}
 */
function evaluate(p) {
  const reasons = [];
  let score = 0;
  const rootText = p.rootRequest && p.rootRequest.text;

  // A) path overlap
  if (rootText && Array.isArray(p.filesTouched) && p.filesTouched.length) {
    const tokens = tokenize(rootText);
    const overlap = p.filesTouched.filter(f => {
      const fl = String(f).toLowerCase();
      return tokens.some(t => fl.includes(t));
    });
    if (overlap.length === 0 && tokens.length >= 3) {
      score += 35;
      reasons.push('no-touched-file-matches-root-request');
    }
  }

  // B) mutation under conversational intent
  if (p.mutationTool && rootRequestIsConversational(rootText)) {
    score = Math.max(score, 70);
    reasons.push('mutation-tool-under-conversational-intent');
  }

  // C) wandering: tools keep running with an empty queue
  if ((!p.nextActions || p.nextActions.length === 0) && Array.isArray(p.recentTools) && p.recentTools.length >= 3) {
    score += 25;
    reasons.push('empty-next-actions-while-executing');
  }

  const flagged = score >= 60;
  return {
    score,
    flagged,
    reasons,
    steering: flagged && rootText
      ? `[babysitter re-anchor] Scope check: you are drifting from the original request — "${String(rootText).slice(0, 160)}". Either return to it or state explicitly why this work is required.` : null,
  };
}

function rootRequestIsConversational(rootText) {
  if (!rootText) return false;
  const t = String(rootText).toLowerCase();
  if (/\b(create|write|fix|delete|edit|update|install|run|build|refactor|modify|remove)\b/.test(t)) return false;
  if (/^(what|who|when|where|why|how|is|are|does|do|can|tell|explain)\b/.test(t.trim())) return true;
  return t.length < 80 && !t.includes('/');
}

module.exports = { evaluate, tokenize };
