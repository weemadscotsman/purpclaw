'use strict';
/**
 * lib/core/companion-state.js — PURPCLAW Companion State Manager
 * ==========================================================
 *
 * Atomic JSON persistence for the pet companion.
 * State file: ~/.purpclaw/companion-state.json
 *
 * No enforcement. No violations. No LLM calls.
 * Pure state management for the pet.
 */

const path = require('path');
const os   = require('os');
const fs   = require('fs');

const STATE_FILE = path.join(os.homedir(), '.purpclaw', 'companion-state.json');

// ── Defaults ──────────────────────────────────────────────────────────

function createDefault() {
  const now = Date.now();
  return {
    name:    'Mochi',
    type:    'dog',     // dog | cat | dragon | robot

    // Stats (0-100)
    hunger:       70,   // higher = need food
    energy:       90,
    happiness:    80,
    cleanliness: 100,
    affection:   80,   // from petting/interaction
    health:      100,

    // Timestamps
    lastFed:     now,
    lastPlayed:  now,
    lastPetted:  now,
    lastCleaned: now,
    lastSlept:   now,
    lastUpdate:  now,

    // Animation / mood
    currentMood:      'normal',  // normal | happy | excited | tired | sleeping | sad | celebrating
    currentAnimation: 'idle',
    animationFrame:   0,
    breathingState:   false,
    isAsleep:        false,
    isSick:          false,

    // Activity tracking
    sessionUpdateCount: 0,
    totalUpdateCount:   0,
    sessionStartTime:    now,

    // Pending actions (eating | playing | bathing | sleeping)
    pendingAction: null,

    // System / thought messages
    systemMessage:    null,
    messageTimestamp: null,
    currentThought:  null,
    thoughtTimestamp: null,

    // Tricks
    tricks: [],

    // Birth / evolution
    birthTime:      now,
    age:            0,   // minutes
    evolutionStage: 0,
    careLevelPoints: 0,

    // Stats history
    foodEaten:      [],
    totalFeedings:  0,
    totalPlaySessions: 0,
    favoriteFood:   'cookie',
  };
}

// ── Load ─────────────────────────────────────────────────────────────

function load() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = fs.readFileSync(STATE_FILE, 'utf8');
      const s = JSON.parse(raw);
      if (s && typeof s === 'object') {
        // Migrate any missing fields from newer versions
        const def = createDefault();
        for (const key of Object.keys(def)) {
          if (s[key] === undefined) s[key] = def[key];
        }
        // Update age
        s.age = Math.floor((Date.now() - (s.birthTime || now)) / 60000);
        return s;
      }
    }
  } catch (_) {}
  return createDefault();
}

// ── Save (atomic: write to .tmp, then rename) ───────────────────────

function save(state) {
  try {
    const dir = path.dirname(STATE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    state.lastUpdate = Date.now();
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, STATE_FILE);
  } catch (_) {}
}

// ── Reset ────────────────────────────────────────────────────────────

function reset() {
  const s = createDefault();
  save(s);
  return s;
}

// ── Mutate helpers ───────────────────────────────────────────────────

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function adjust(state, field, delta, min = 0, max = 100) {
  state[field] = clamp((state[field] || 0) + delta, min, max);
}

function setMood(state, mood, thought = null) {
  state.currentMood = mood;
  if (thought) {
    state.currentThought  = thought;
    state.thoughtTimestamp = Date.now();
  }
}

function setMessage(state, msg) {
  state.systemMessage    = msg;
  state.messageTimestamp = Date.now();
}

// ── Pet actions ──────────────────────────────────────────────────────

const ACTIONS = {
  feed(state, food = 'cookie') {
    state.pendingAction = { type: 'eating', item: food, startTime: Date.now(), duration: 8, updateCount: 0 };
    state.lastFed = Date.now();
    state.hunger  = clamp(state.hunger + 35, 0, 100);
    state.totalFeedings++;
    state.foodEaten.push(food);
    if (state.foodEaten.length > 20) state.foodEaten.shift();
    setMessage(state, `The ${food} was yummy! 😋`);
    setMood(state, 'happy');
  },

  pet(state) {
    state.lastPetted = Date.now();
    adjust(state, 'happiness', 15);
    adjust(state, 'affection', 5);
    setMood(state, 'happy');
    setMessage(state, 'That tickles! 🐾');
  },

  play(state, toy = 'ball') {
    state.pendingAction = { type: 'playing', item: toy, startTime: Date.now(), duration: 6, updateCount: 0 };
    state.lastPlayed = Date.now();
    adjust(state, 'happiness', 20);
    adjust(state, 'energy', -10);
    state.totalPlaySessions++;
    setMood(state, 'excited', 'Ball! Ball! 🎾');
  },

  sleep(state) {
    state.pendingAction = { type: 'sleeping', startTime: Date.now(), duration: 4, updateCount: 0 };
    state.isAsleep = true;
    state.lastSlept = Date.now();
    setMessage(state, `${state.name} is going to sleep... 😴`);
  },

  wake(state) {
    state.isAsleep = false;
    state.pendingAction = null;
    adjust(state, 'energy', 30);
    adjust(state, 'happiness', 10);
    setMood(state, 'normal');
    setMessage(state, `${state.name} woke up! ☀️`);
  },

  clean(state) {
    state.pendingAction = { type: 'bathing', startTime: Date.now(), duration: 10, updateCount: 0 };
    state.lastCleaned = Date.now();
    adjust(state, 'cleanliness', 0);
    setMessage(state, 'Bath time! 🛁');
  },

  heal(state) {
    adjust(state, 'health', 30);
    adjust(state, 'happiness', 15);
    state.isSick = false;
    setMood(state, 'happy', 'Feeling better! 💊');
  },

  name(state, newName) {
    state.name = newName;
    setMessage(state, `Call me ${newName}! 🐾`);
  },

  trick(state, trickName) {
    if (trickName && !state.tricks.includes(trickName)) {
      state.tricks.push(trickName);
      setMood(state, 'celebrating', `I learned ${trickName}! 🎉`);
    }
  },

  reset() {
    return reset();
  },
};

module.exports = {
  STATE_FILE,
  createDefault,
  load,
  save,
  reset,
  clamp,
  adjust,
  setMood,
  setMessage,
  ACTIONS,
};
