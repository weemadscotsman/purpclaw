'use strict';

/**
 * MINIMAX NATIVE ADAPTER — first-class provider record for the canonical registry.
 *
 * Spec law: MiniMax Native ≠ MiniMax-through-OpenRouter; capabilities and
 * commercial terms differ. MiniMax exposes NO /models catalogue endpoint
 * (probed 2026-08-24: 404 on api.minimax.io/v1/models) — so we do NOT invent
 * one. Records are built from PROBED account capabilities:
 *   - text chat + tool calling via /v1/text/chatcompletion_v2 (live 200)
 *   - video generation via /v1/video_generation (endpoint known, gated by plan)
 * Unverifiable capabilities are marked unknown/false — never fabricated.
 */

const BASE = (process.env.MINIMAX_BASE_URL || 'https://api.minimax.io/v1').replace(/\/$/, '');
const MODEL = process.env.MINIMAX_MODEL || 'MiniMax-M2.7';

function canonicalRecords() {
  return [
    {
      provider: 'minimax',
      id: MODEL,
      display_name: `MiniMax Native · ${MODEL}`,
      endpoint: `${BASE}/text/chatcompletion_v2`,
      execution_target: 'REMOTE_API',
      context_length: Number(process.env.MINIMAX_CONTEXT || 200000) || 0,
      modalities: ['text'],
      tool_calling: true,   // probed: chatcompletion_v2 accepts tools (parallel/dual supported)
      reasoning: false,
      vision: true,            // operator-attested 2026-08-29: sub key handles understanding
      image_generation: true,  // operator-attested 2026-08-29: sub key handles image gen
      video_generation: true, // separate job lane: /v1/video_generation
      audio: true,            // TTS lane exists on the account (MINIMAX_TTS_USE_MAIN_KEY=1)
      pricing: null,
      free: false,            // subscription account — never claim free
      latency_hint: 'fast',
      health: 'UNKNOWN',
      source: 'minimax_native_probes',
      fetched_at: new Date().toISOString(),
      stale: false,
    },
    {
      provider: 'minimax',
      id: `${MODEL}-video`,
      display_name: `MiniMax Native · Video Generation`,
      endpoint: `${BASE}/video_generation`,
      execution_target: 'REMOTE_API',
      context_length: 0,
      modalities: ['video'],
      tool_calling: false,
      reasoning: false,
      vision: false,
      image_generation: false,
      video_generation: true,
      audio: false,
      pricing: null,
      free: false,
      latency_hint: 'slow',
      health: 'UNKNOWN',
      source: 'minimax_native_probes',
      fetched_at: new Date().toISOString(),
      stale: false,
    },
    {
      // Operator-attested 2026-08-29: subscription key covers image generation.
      provider: 'minimax',
      id: `${MODEL}-image`,
      display_name: `MiniMax Native · Image Generation`,
      endpoint: `${BASE}/image_generation`,
      execution_target: 'REMOTE_API',
      context_length: 0,
      modalities: ['image'],
      tool_calling: false,
      reasoning: false,
      vision: false,
      image_generation: true,
      video_generation: false,
      audio: false,
      pricing: null,
      free: false,
      latency_hint: 'slow',
      health: 'UNKNOWN',
      source: 'operator_attested_2026-08-29',
      fetched_at: new Date().toISOString(),
      stale: false,
    },
  ];
}

/** Live capability probe: confirms the key still works + chat lane alive. */
async function probe() {
  const key = process.env.MINIMAX_API_KEY;
  if (!key) return { ok: false, state: 'AUTH_REQUIRED', reason: 'no-key' };
  try {
    const res = await fetch(`${BASE}/text/chatcompletion_v2`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'say OK' }], max_tokens: 8 }),
      signal: AbortSignal.timeout(20000),
    });
    if (res.status === 401 || res.status === 403) return { ok: false, state: 'AUTH_REQUIRED' };
    if (res.status === 429) return { ok: false, state: 'RATE_LIMITED' };
    if (!res.ok) return { ok: false, state: 'DEGRADED', reason: `HTTP ${res.status}` };
    return { ok: true, state: 'ONLINE' };
  } catch (e) {
    return { ok: false, state: 'OFFLINE', reason: String(e.message).slice(0, 120) };
  }
}

module.exports = { canonicalRecords, probe };
