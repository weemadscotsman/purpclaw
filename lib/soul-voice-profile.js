'use strict';

// Voice identity is derived from the canonical Soul record, never selected by
// the model or UI. Existing souls already own a qualitative `voice`; this
// adapter turns it into a stable, cross-surface Kokoro profile.
const KOKORO_VOICES = Object.freeze([
  'af_heart', 'af_bella', 'af_nicole', 'af_sarah', 'am_adam',
  'am_michael', 'bf_emma', 'bf_isabella', 'bm_george', 'bm_lewis',
]);

function stableHash(value) {
  let hash = 0x811c9dc5;
  for (const char of String(value || '').toLowerCase()) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function resolveSoulVoiceProfile(id, soul = {}) {
  const existing = soul.voice_profile;
  if (existing && KOKORO_VOICES.includes(existing.voice_id)) {
    return { ...existing, source: 'soul-registry' };
  }

  const identity = String(id || soul.name || 'purpangolin').trim().toLowerCase();
  const hash = stableHash(identity);
  const voiceIndex = hash % KOKORO_VOICES.length;
  const descriptor = String(soul.voice || '').toLowerCase();
  const energetic = /fast|energetic|loud|urgent|chaotic|animated/.test(descriptor);
  const measured = /slow|measured|calm|deliberate|unhurried|deep/.test(descriptor);

  return Object.freeze({
    voice_id: KOKORO_VOICES[voiceIndex],
    voice_slot: voiceIndex,
    speaking_rate: Number((energetic ? 1.02 : measured ? 0.90 : 0.95 + ((hash >>> 8) % 7) / 100).toFixed(2)),
    pitch: Number((0.94 + ((hash >>> 16) % 13) / 100).toFixed(2)),
    pause_style: measured ? 'deliberate' : energetic ? 'tight' : 'natural',
    energy: energetic ? 0.82 : measured ? 0.48 : 0.64,
    fallback_voice: KOKORO_VOICES[(voiceIndex + 1) % KOKORO_VOICES.length],
    source: 'soul-registry',
  });
}

module.exports = { KOKORO_VOICES, stableHash, resolveSoulVoiceProfile };
