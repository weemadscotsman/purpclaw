'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SoulRegistry } = require('../soul-registry');
const { createSlashRegistry } = require('../slash-registry');
const { KOKORO_VOICES, resolveSoulVoiceProfile } = require('../soul-voice-profile');

test('every canonical Soul physically owns a valid permanent voice profile', () => {
  const registry = new SoulRegistry();
  const entries = Object.entries(registry.souls);
  assert.equal(entries.length, 96);
  for (const [id, soul] of entries) {
    assert.ok(soul.voice_profile, `${id} missing voice_profile`);
    assert.ok(KOKORO_VOICES.includes(soul.voice_profile.voice_id), `${id} invalid voice`);
    assert.deepEqual(resolveSoulVoiceProfile(id, soul), soul.voice_profile);
  }
});

test('same Soul resolves identically across non-adjacent turns and reloads', () => {
  const firstRegistry = new SoulRegistry();
  const first = resolveSoulVoiceProfile('oracle', firstRegistry.get('oracle'));
  resolveSoulVoiceProfile('goose', firstRegistry.get('goose'));
  const returning = resolveSoulVoiceProfile('oracle', firstRegistry.get('oracle'));
  const afterRelaunch = resolveSoulVoiceProfile('oracle', new SoulRegistry().get('oracle'));
  assert.deepEqual(returning, first);
  assert.deepEqual(afterRelaunch, first);
});

test('mobile roster projection carries worldview and voice from the same Soul', () => {
  const slash = createSlashRegistry({
    loadAgentRoster: () => [{ key: 'oracle', name: 'Oracle', division: 'STRATEGIC' }],
    TOOLS: { list: () => [] },
    skillRegistry: { list: () => [] },
  });
  const [oracle] = slash.agents();
  assert.match(oracle.wants, /complete information/i);
  assert.match(oracle.goals, /failure mode/i);
  assert.equal(oracle.voiceProfile.voice_id, new SoulRegistry().get('oracle').voice_profile.voice_id);
});
