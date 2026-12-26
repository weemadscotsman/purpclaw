'use strict';
/**
 * lib/core/companion-animations.js — PURPCLAW Companion ASCII Animations
 * ====================================================================
 *
 * Pure ASCII pet faces with frame animation.
 * No enforcement. No LLM. Just vibes.
 */

// ── Animation frames ─────────────────────────────────────────────────
// Each animation has frames; cycling through them creates motion.

const ANIMATIONS = {
  idle: {
    frames: [
      { pet: '(◕ᴥ◕)', label: 'idle a' },
      { pet: '(◕ᴗ◕)', label: 'idle b' },
    ],
  },
  happy: {
    frames: [
      { pet: '(◕‿◕)', label: 'happy a' },
      { pet: '(◕ω◕)', label: 'happy b' },
    ],
  },
  celebrating: {
    frames: [
      { pet: '(✧ᴥ✧)', label: 'celebrating a' },
      { pet: '(★ᴥ★)', label: 'celebrating b' },
      { pet: '(◕ᴥ◕)✨', label: 'celebrating c' },
    ],
  },
  excited: {
    frames: [
      { pet: '(✧ᴥ✧)', label: 'excited' },
      { pet: '(◕ᴗ◕)!', label: 'excited b' },
    ],
  },
  sad: {
    frames: [
      { pet: '(◕︵◕)', label: 'sad a' },
      { pet: '(◕╭╮◕)', label: 'sad b' },
    ],
  },
  tired: {
    frames: [
      { pet: '(◔_◔)', label: 'tired a' },
      { pet: '(◔‸◔)', label: 'tired b' },
    ],
  },
  sleeping: {
    frames: [
      { pet: '(-ᴥ-)', label: 'sleeping a' },
      { pet: '(˘ᴥ˘)', label: 'sleeping b' },
    ],
  },
  eating: {
    frames: [
      { pet: '(◕◡◕)', label: 'eating open' },
      { pet: '(◕~◕)', label: 'eating chew' },
      { pet: '(◕ᴥ◕)', label: 'eating close' },
    ],
  },
  playing: {
    frames: [
      { pet: '(◕ᴥ◕)ﾉ', label: 'playing a' },
      { pet: '(◕ᴥ◕)/', label: 'playing b' },
    ],
  },
  bathing: {
    frames: [
      { pet: '(◕△◕)', label: 'bathing a' },
      { pet: '(◕▽◕)', label: 'bathing b' },
    ],
  },
  sick: {
    frames: [
      { pet: '(@_@)', label: 'sick a' },
      { pet: '(x_x)', label: 'sick b' },
    ],
  },
  confused: {
    frames: [
      { pet: '(◕_◕)?', label: 'confused' },
      { pet: '(◕.◕)?', label: 'confused b' },
    ],
  },
  thinking: {
    frames: [
      { pet: '(◕_◕)', label: 'thinking' },
      { pet: '(◕.◕)', label: 'thinking b' },
    ],
  },
  worried: {
    frames: [
      { pet: '(◔_◔)', label: 'worried a' },
      { pet: '(◔◔)', label: 'worried b' },
    ],
  },
  blink: {
    frames: [
      { pet: '(◕ᴗ◕)', label: 'blink open' },
      { pet: '(◕‿◕)', label: 'blink closed' },
    ],
  },
};

// ── Mood → animation mapping ─────────────────────────────────────────

const MOOD_MAP = {
  normal:      'idle',
  happy:       'happy',
  celebrating: 'celebrating',
  excited:     'excited',
  tired:       'tired',
  sleeping:    'sleeping',
  sad:         'sad',
  sick:        'sick',
  confused:    'confused',
  thinking:    'thinking',
  worried:     'worried',
};

// ── Pet type faces (different character styles) ──────────────────────

const PET_TYPES = {
  dog:  { idle: '(◕ᴥ◕)', base: 'dog' },
  cat:  { idle: '(=^･ω･^=)', base: 'cat' },
  dragon: { idle: '(◉ᴥ◉)', base: 'dragon' },
  robot: { idle: '[◕_◕]', base: 'robot' },
};

// ── Mood emoji for CLI stats display ────────────────────────────────

const MOOD_ICONS = {
  normal:      '🙂',
  happy:       '😊',
  celebrating: '🎉',
  excited:     '🤩',
  tired:       '😪',
  sleeping:    '😴',
  sad:         '😢',
  sick:        '🤒',
  confused:    '😕',
  thinking:    '🤔',
  worried:     '😟',
};

// ── Food emoji map ───────────────────────────────────────────────────

const FOOD_EMOJI = {
  cookie: '🍪', pizza: '🍕', sushi: '🍣', apple: '🍎',
  carrot: '🥕', steak: '🥩', fish: '🐟', candy: '🍬', coffee: '☕',
};

const TOY_EMOJI = {
  ball: '🎾', frisbee: '🥏', laser: '🔴', yarn: '🧶', puzzle: '🧩',
};

// ── Resolve animation for a given state ────────────────────────────

function getAnimation(state) {
  if (state.isAsleep) return 'sleeping';
  if (state.isSick)   return 'sick';
  if (state.hunger < 20) return 'sad';

  // Pending actions take priority
  if (state.pendingAction) {
    return state.pendingAction.type;  // eating | playing | bathing | sleeping
  }

  return MOOD_MAP[state.currentMood] || 'idle';
}

function getFrame(state) {
  const animName = getAnimation(state);
  const anim     = ANIMATIONS[animName] || ANIMATIONS.idle;
  const frames   = anim.frames;

  // Advance frame
  state.animationFrame = ((state.animationFrame || 0) + 1) % frames.length;

  let pet = frames[state.animationFrame].pet;

  // Add pending item emoji
  if (state.pendingAction) {
    if (state.pendingAction.type === 'eating') {
      pet += ' ' + (FOOD_EMOJI[state.pendingAction.item] || '🍪');
    } else if (state.pendingAction.type === 'playing') {
      pet += ' ' + (TOY_EMOJI[state.pendingAction.item] || '🎾');
    } else if (state.pendingAction.type === 'bathing') {
      pet += ' 🛁';
    }
  }

  // Session indicators
  const cnt = state.sessionUpdateCount || 0;
  if (cnt > 200)      pet += ' 🔥';
  else if (cnt > 100) pet += ' 💪';
  else if (cnt === 50 || cnt === 100 || cnt === 150) pet += ' ✨';

  // Need indicators
  if (state.hunger   < 20) pet += ' 🍖';
  if (state.energy   < 20) pet += ' 💤';

  return pet;
}

// ── Compact status bar line ─────────────────────────────────────────

function statusLine(state) {
  const pet   = getFrame(state);
  const mood  = state.currentMood  || 'normal';
  const icon  = MOOD_ICONS[mood]    || '🙂';
  const name  = state.name         || 'Mochi';
  const h     = Math.round(state.hunger   || 0);
  const e     = Math.round(state.energy    || 0);
  const c     = Math.round(state.cleanliness || 0);
  const happy = Math.round(state.happiness  || 0);

  return {
    pet,
    name,
    mood: mood,
    icon,
    stats: { hunger: h, energy: e, clean: c, happy },
    thought:  state.currentThought  || null,
    message:  state.systemMessage   || null,
    pending:  state.pendingAction   || null,
    asleep:   state.isAsleep        || false,
  };
}

// ── Full display string for CLI ─────────────────────────────────────

function display(state) {
  const s = statusLine(state);
  let line = `${s.pet} ${s.name}`;

  if (s.pending) {
    if (s.pending.type === 'eating')   line += ` ${FOOD_EMOJI[s.pending.item] || '🍪'}`;
    else if (s.pending.type === 'playing') line += ` ${TOY_EMOJI[s.pending.item] || '🎾'}`;
    else if (s.pending.type === 'bathing') line += ' 🛁';
    else if (s.pending.type === 'sleeping') line += ' 💤';
  } else {
    line += ` ${s.icon}`;
  }

  return line;
}

// ══════════════════════════════════════════════════════════════════════════════
// MOCHI FACE MULTIVERSE — The 46,080 Face Generator
// (ported from donor mochi-sprites.js)
// ══════════════════════════════════════════════════════════════════════════════
// Components:       10 eye bases × 8 eye modifiers × 12 mouths × 6 cheeks × 8 tops
// Total combos:     46,080
// Emotional presets: 40+ named states

const FACE_PRESETS = {
  // Core states
  calm:        '·ω·',
  happy:       '>ω<',
  sad:         '·ωu·',
  excited:     '^>ω<!',
  overwhelmed: '@ω@',
  dead:        '×ω×',
  inspired:    '★ω★',
  deadInside:  '💀ω💀',
  pleading:    '🥺ω🥺',
  firedUp:     '🔥ω🔥',
  tired:       '·ω·+',
  sleeping:    '-ω-',
  celebrating: '★ω★!',
  sick:        '(x_x)',
  thinking:    '⍜ω⍜',
  worried:     '·ω·+',
  // Eye modifiers
  squinting:   '_ω_',
  sideEye:     '◔ω◔',
  spiraling:   '⍜ω⍜',
  wide:        '⚆ω⚆',
  wider:       '⚈ω⚈',
  blocked:     '⬛ω⬛',
  hypnotized:  '🌀ω🌀',
  neutral:     '-ω-',
  normal:      '·ω·',
  // Mouth variations
  cheeky:      '·ω3·',
  kissy:       '·ωε·',
  smug:        '·ω∀·',
  stressed:    '·ωm·',
  shocked:     '°ω0°',
  pouty:       '·ωu·',
  wavy:        '·ω~·',
  // Cheek accents
  blushing:    '·ω·*',
  sweating:    '·ω·+',
  angry:       '·ω·#',
  confused:    '·ω·?',
  // Top accents
  crying:      '💧·ωu·',
  enraged:     '💢·ω·#',
  sparkling:   '✧·ω·',
  electric:    '⚡·ω·!',
  raging:      '💢◉ωm◉#',
  // Compound emotional states
  lovesick:    '💧🥺ω🥺*',
  maniacal:    '⚡◉ω∀◉!',
  existential: '⍜ω⍜',
  caffeinated: '⚆ω^⚆!',
  judgmental:  '◔ω∀◔',
  plotting:    '-ω3-',
  victorious:  '✧★ω^★',
  devastated:  '💧×ωu×',
  // Voice-reactive states
  listening:   '°ωo°',
  speaking:    '◉ω~◉',
  processing:  '⍜ω⍜+',
  wakeword:    '⚡◉ω◉!',
  heard:       '✧>ω<',
  error_voice: '×ω×+',
  // Gary/Goose/system reactions
  garyMode:    '💢@ωm@#',
  gooseMode:   '>ω<!',
  honking:     '^>ω0<',
  packet_loss: '×ω×+',
  circuit_open:'⬛ωm⬛',
  throbbing:   '◉ω~◉*',
};

/**
 * moodToFace(mood, fallback?) → string
 * Returns the full face multiverse expression for a mood name.
 */
function moodToFace(mood, fallback = '·ω·') {
  if (!mood) return fallback;
  return FACE_PRESETS[mood.toLowerCase()] || FACE_PRESETS[mood] || fallback;
}

// ── Face component constants (mirrors lib/mochi-sprites.js) ──────────────
// Used by generateFace() to build combinatorial expressions.

const FACE_EYES = {
  calm:'·', intense:'◉', excited:'>', surprised:'°', dead:'×',
  overwhelmed:'@', inspired:'★', deadInside:'💀', pleading:'🥺', firedUp:'🔥',
};

const FACE_MOUTHS = {
  default:'ω', smile:'v', happy:'^', flat:'_', wavy:'~', surprised:'o',
  shocked:'0', pout:'u', cheeky:'3', kissy:'ε', smug:'∀', stressed:'m',
};

const FACE_CHEEKS = {
  none:'', blush:'*', sweat:'+', angry:'#', excited:'!', confused:'?', stress:'~',
};

const FACE_TOPS = {
  none:'', raisedBrow:"'", excitedBrow:'^', furrowed:'v', flat:'-',
  sparkle:'✧', lightning:'⚡', tear:'💧', rage:'💢',
};

/**
 * generateFace(opts) → string
 * Build a face from mood preset + component overrides.
 * This is the entry point to the 46,080-face multiverse.
 *
 * @param {Object} opts
 * @param {string}  [opts.mood]   — named preset key from FACE_PRESETS
 * @param {string}  [opts.eyes]  — override eye character
 * @param {string}  [opts.mouth]  — override mouth character
 * @param {string}  [opts.cheek]  — override cheek suffix
 * @param {string}  [opts.top]    — override forehead prefix
 * @param {number}  [opts.variant] — variant index 0-2 for animation variation
 * @returns {string}
 */
function generateFace(opts = {}) {
  const { variant = 0 } = opts;
  const overrides = {};

  // Apply component overrides based on variant for natural animation.
  // Variant cycles 0→1→2 to add/subtract cheeks/tops without changing mood.
  if (opts.mood) {
    const base = FACE_PRESETS[opts.mood.toLowerCase()] || FACE_PRESETS[opts.mood] || '·ω·';
    if (variant === 1) {
      // Variant 1: add blush cheek
      overrides.cheek = FACE_CHEEKS.blush;
    } else if (variant === 2) {
      // Variant 2: add raised brow top
      overrides.top = FACE_TOPS.raisedBrow;
    }
    // Variant 0: pure preset
    let face = base;
    if (opts.mouth) face = face.replace('ω', opts.mouth);
    if (overrides.cheek) face += overrides.cheek;
    if (overrides.top)   face = overrides.top + face;
    if (opts.cheek && variant !== 1) face += opts.cheek;
    if (opts.top   && variant !== 2) face = (opts.top) + face;
    return face;
  }

  // Build from scratch with explicit components
  const eye   = opts.eyes   || FACE_EYES.calm;
  const mouth = opts.mouth  || 'ω';
  const cheek = overrides.cheek || opts.cheek || '';
  const top   = overrides.top   || opts.top   || '';
  return `${top}${eye}${mouth}${eye}${cheek}`;
}

module.exports = {
  ANIMATIONS,
  MOOD_MAP,
  PET_TYPES,
  MOOD_ICONS,
  FOOD_EMOJI,
  TOY_EMOJI,
  getAnimation,
  getFrame,
  statusLine,
  display,
  moodToFace,
  generateFace,
  FACE_PRESETS,
  FACE_EYES,
  FACE_MOUTHS,
  FACE_CHEEKS,
  FACE_TOPS,
};
