'use strict';

/**
 * friend-turn — one turn from a known friend, resolved to its Soul.
 *
 * resolveFriendTurn({ text, source, deviceId, sessionId, respond }) → boolean
 * (true = handled as a companion turn).
 *
 * Flow per the per-reply lifecycle:
 *   resolve soul (lib/friend-resolver) → recall soul-scoped memory
 *   (fail-closed namespace) → answer via the standard LLM path → record BOTH
 *   sides into the soul's namespace → respond.
 *
 * Returns false when no friend matched ⇒ caller falls through to the generic
 * assistant/orchestration path with global-only recall.
 */

const { resolveTurn } = require('./friend-resolver');

let LLM = null;
try { LLM = require('./llm-provider'); } catch (_) { LLM = null; }

let STORE = null;
try { STORE = require('./memory-store'); } catch (_) { STORE = null; }

function recentContext(friend) {
  if (!STORE || typeof STORE.recall !== 'function') return [];
  try {
    const r = STORE.recall({
      query: '',
      layers: ['episodic'],
      limit: 6,
      namespace: friend.namespace,
    });
    return (r.items || []).slice(0, 6).map(i => ({
      role: 'assistant',
      content: String(i.content || i.text || '').slice(0, 300),
    }));
  } catch (_) {
    return [];
  }
}

function recordTurn(friend, speaker, text) {
  if (!STORE || typeof STORE.record !== 'function') return;
  try {
    STORE.record({
      layer: 'episodic',
      kind: 'turn',
      content: `${speaker}: ${text}`,
      scope: { namespace: friend.namespace },
    });
  } catch (_) {}
}

async function answerWithSoul({ text, friend }) {
  if (!LLM || typeof LLM.chat !== 'function') return null;
  const messages = [
    {
      role: 'system',
      content: `You are ${friend.name}, a companion soul of PurpClaw. Stay in character. ` +
               `Your memory scope is "${friend.namespace}" — you remember only your own shared history.`,
    },
    ...recentContext(friend),
    { role: 'user', content: text },
  ];
  try {
    const res = await LLM.chat(messages, { temperature: 0.7 });
    let out = typeof res === 'string' ? res : (res && (res.text || res.content)) || null;
    if (out) out = String(out).replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    return out || null;
  } catch (_) {
    return null;
  }
}

/**
 * Returns true when the turn was resolved to a companion soul AND handled.
 */
async function resolveFriendTurn(turn) {
  const { text } = turn;
  if (!text) return false;

  const friend = resolveTurn({
    explicitName: turn.explicitName,
    source: turn.source,
    deviceId: turn.deviceId,
    sessionId: turn.sessionId,
  });
  if (!friend) return false;

  const replyText = await answerWithSoul({ text, friend });
  const reply = replyText || `( ${friend.name} is quiet right now )`;

  // Record both sides into the soul's namespace BEFORE responding so the
  // next recall already includes this exchange.
  recordTurn(friend, 'user', text);
  recordTurn(friend, friend.name, reply);

  if (typeof turn.respond === 'function') {
    turn.respond({ soul: friend.soulId, name: friend.name, text: reply });
  }
  return true;
}

module.exports = { resolveFriendTurn };
