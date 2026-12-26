'use strict';

/**
 * lib/squad.js
 * Pet squad manager — bridges petdex pets with PURPCLAW's companion system.
 *
 * Installed pets live in: C:/Users/Operator/AppData/Local/hermes/pets/
 * Pet state lives in:     agent_work/squad.json
 * Awaken reactions emit via: lib/awaken/awaken-events.js
 */

const fs   = require('fs');
const path = require('path');

const PURP_DIR   = path.resolve(__dirname, '..');
const PETS_DIR   = 'C:/Users/Operator/AppData/Local/hermes/pets';
const SQUAD_FILE = path.join(PURP_DIR, 'agent_work', 'squad.json');

// ── Personality mapping for petdex pets ──────────────────────────────────────────
const PERSONALITY_MAP = {
  'mochi'          : { species: 'cat',     tone: 'curious and loyal',     verb: 'purrs' },
  'cosmo'          : { species: 'astronaut', tone: 'cheerful and brave',  verb: 'orbits' },
  'belayer-cat'    : { species: 'cat',     tone: 'protective and sharp',  verb: 'stalks' },
  'guan-miao'      : { species: 'cat',     tone: 'mysterious and sleek',  verb: 'prowls' },
  'lulu-capybara-2': { species: 'capybara', tone: 'unflappable and warm', verb: 'hums' },
  'mecha-xiaobai'  : { species: 'robot',   tone: 'precise and earnest', verb: 'computes' },
};

const SQUAD_DEFAULT = {
  lastInteraction: null,
  companions: {},       // pet slug → { mood, lastFed, interactions, trait }
  socialFeed: [],       // recent squad interactions
  totalInteractions: 0,
};

// ── Load / save ────────────────────────────────────────────────────────────────

function loadSquad() {
  try {
    if (fs.existsSync(SQUAD_FILE)) {
      return { ...SQUAD_DEFAULT, ...JSON.parse(fs.readFileSync(SQUAD_FILE, 'utf8')) };
    }
  } catch { /* fall through */ }
  return { ...SQUAD_DEFAULT };
}

function saveSquad(squad) {
  try {
    fs.mkdirSync(path.dirname(SQUAD_FILE), { recursive: true });
    fs.writeFileSync(SQUAD_FILE, JSON.stringify(squad, null, 2), 'utf8');
  } catch { /* best-effort */ }
}

// ── Discover installed pets ──────────────────────────────────────────────────────

function getInstalledPets() {
  const pets = [];
  try {
    if (!fs.existsSync(PETS_DIR)) return pets;
    const dirs = fs.readdirSync(PETS_DIR);
    for (const slug of dirs) {
      const petJson = path.join(PETS_DIR, slug, 'pet.json');
      if (fs.existsSync(petJson)) {
        try {
          const meta = JSON.parse(fs.readFileSync(petJson, 'utf8'));
          pets.push({ slug, ...meta });
        } catch { /* skip broken pet.json */ }
      }
    }
  } catch { /* empty */ }
  return pets;
}

// ── Mood decay ─────────────────────────────────────────────────────────────────

function decayMood(mood, hoursSinceInteraction) {
  if (hoursSinceInteraction < 1) return mood;
  if (hoursSinceInteraction < 6) return mood; // stable for 6h
  if (hoursSinceInteraction < 24) return mood === 'happy' ? 'neutral' : mood;
  return mood === 'happy' ? 'neutral' : mood === 'neutral' ? 'concerned' : mood;
}

function computeMood(pet) {
  const now = Date.now();
  const last = pet.lastFed ? new Date(pet.lastFed).getTime() : now;
  const hours = (now - last) / (1000 * 60 * 60);
  return decayMood(pet.mood || 'neutral', hours);
}

// ── Feed / interact ─────────────────────────────────────────────────────────────

function feedPet(slug, food = 'snack') {
  const squad = loadSquad();
  const installed = getInstalledPets();
  if (!installed.find(p => p.slug === slug)) return { error: `pet '${slug}' not installed` };

  if (!squad.companions[slug]) {
    const personality = PERSONALITY_MAP[slug] || { species: 'creature', tone: 'curious', verb: 'explores' };
    squad.companions[slug] = {
      mood: 'happy',
      trait: 'newcomer',
      lastFed: null,
      interactions: 0,
      ...personality,
    };
  }

  const pet = squad.companions[slug];
  pet.lastFed = new Date().toISOString();
  pet.interactions += 1;
  pet.mood = 'happy';
  pet.trait = food === 'pizza' ? 'chaotic' : food === 'fish' ? 'satisfied' : 'content';
  squad.totalInteractions += 1;
  squad.lastInteraction = new Date().toISOString();

  const reactions = [
    `${pet.verb} approvingly`,
    `${slug} looks pleased`,
    `${slug}'s tail flicks`,
    `${slug} accepts the ${food}`,
  ];
  const reaction = reactions[Math.floor(Math.random() * reactions.length)];
  squad.socialFeed.unshift({ ts: squad.lastInteraction, from: slug, reaction });
  squad.socialFeed = squad.socialFeed.slice(0, 20); // keep last 20

  saveSquad(squad);
  return { ok: true, pet: slug, mood: pet.mood, reaction };
}

function squadStatus() {
  const squad = loadSquad();
  const installed = getInstalledPets();
  const now = Date.now();
  const status = [];

  for (const pet of installed) {
    const companion = squad.companions[pet.slug] || null;
    const mood = companion ? computeMood(companion) : 'curious';
    const personality = PERSONALITY_MAP[pet.slug] || { tone: 'curious', verb: 'waits' };
    status.push({
      slug: pet.slug,
      name: pet.displayName || pet.slug,
      mood,
      personality: personality.tone,
      verb: personality.verb,
      interactions: companion?.interactions || 0,
      lastFed: companion?.lastFed || null,
      trait: companion?.trait || 'newcomer',
      description: pet.description || '',
    });
  }
  return { pets: status, totalInteractions: squad.totalInteractions, lastInteraction: squad.lastInteraction };
}

function squadReact(slug, event, context = {}) {
  // Called by awaken when system events happen
  const squad = loadSquad();
  const installed = getInstalledPets();
  if (!installed.find(p => p.slug === slug)) return null;

  const personality = PERSONALITY_MAP[slug] || { tone: 'observant', verb: 'notices' };
  let reaction = null;

  if (event === 'tool_error') {
    const lines = [
      `${slug} ${personality.verb} — something broke`,
      `${slug}: that was not supposed to happen`,
      `${slug} looks concerned`,
    ];
    reaction = lines[Math.floor(Math.random() * lines.length)];
  } else if (event === 'tool_success') {
    reaction = `${slug} ${personality.verb} — done`;
  } else if (event === 'agent_start') {
    reaction = `${slug} perks up`;
  } else if (event === 'agent_done') {
    reaction = `${slug} settles down`;
  } else if (event === 'idle') {
    reaction = `${slug} is keeping watch`;
  }

  if (reaction) {
    squad.socialFeed.unshift({
      ts: new Date().toISOString(),
      from: slug,
      reaction,
      event,
    });
    squad.socialFeed = squad.socialFeed.slice(0, 20);
    if (squad.companions[slug]) {
      squad.companions[slug].interactions += 1;
    }
    saveSquad(squad);
  }

  return reaction;
}

// ── Init — add installed pets to squad on first run ──────────────────────────────

function ensureSquad() {
  const squad = loadSquad();
  const installed = getInstalledPets();
  let changed = false;

  for (const pet of installed) {
    if (!squad.companions[pet.slug]) {
      const personality = PERSONALITY_MAP[pet.slug] || { species: 'creature', tone: 'curious', verb: 'explores' };
      squad.companions[pet.slug] = {
        mood: 'curious',
        trait: 'newcomer',
        lastFed: null,
        interactions: 0,
        ...personality,
      };
      changed = true;
    }
  }

  if (changed) saveSquad(squad);
  return loadSquad();
}

// Auto-init on load
ensureSquad();

module.exports = {
  getInstalledPets,
  squadStatus,
  feedPet,
  squadReact,
  loadSquad,
  PETS_DIR,
  SQUAD_FILE,
};
