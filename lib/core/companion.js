'use strict';
/**
 * lib/core/companion.js — PURPCLAW Companion Engine
 * ==============================================
 *
 * The pet lives here. Fun reactions only. No enforcement. No veto power.
 *
 * Reads from: events.js (job, agent, flow, system events)
 * Writes to:  ~/.purpclaw/companion-state.json
 * Surfaces:  TUI status bar, CLI output, WebUI widget
 *
 * ARCHITECTURE:
 *   Companion is a pet/interface layer, not an authority layer.
 *   It does not block, pause, or override user commands.
 */

const path = require('path');
const fs   = require('fs');
const events = require('../events');

const {
  load, save, reset: resetState,
  adjust, setMood, setMessage, ACTIONS,
} = require('./companion-state');

const {
  getFrame, statusLine, display, MOOD_ICONS, FOOD_EMOJI,
} = require('./companion-animations');

// ── Fun observations by event type ──────────────────────────────────

const REACTIONS = {
  // Job events
  'job.started': [
    'Ooh, something is happening!',
    'New job! I love jobs!',
    'Work mode activated. 🐾',
    'Let us do this!',
  ],
  'job.finished': [
    'Job done! I am spiritually fed. 😋',
    'Finished! That calls for a celebration.',
    'Build passed. I demand a biscuit.',
    'Yes! Great work session! 🎉',
    'Another one in the books.',
  ],
  'job.failed': [
    'Aw no. That did not go to plan. 😢',
    'Failed. Happens to the best of us.',
    'Do not let it get to you. We fix it and move.',
    'Bug? More like a feature. Almost. 😬',
  ],
  'job.interrupted': [
    'Hold on — what just happened? 😟',
    'Connection hiccup? Let me check.',
    'Something got cut off — recovering…',
    'Wait — are we still going?',
  ],
  'job.blocked': [
    'Paused — waiting on you to decide something… 🐾',
    'We are stopped here — not giving up though!',
    'Your call on this one. I am right here.',
    'Blocked but not beaten. Waiting…',
    'Something needs your eyes on this. 🐾',
  ],

  // Agent events
  'agent.spawned': [
    'New agent on the scene!',
    'Agent deployed! 🐾',
    'The swarm grows.',
  ],
  'agent.finished': [
    'Agent finished its mission.',
    'One agent down!',
  ],
  'agent.failed': [
    'An agent went down. 😢',
    'That agent did not make it.',
  ],

  // Flow events
  'flow.called': [
    'Something is being planned...',
    'Thoughts are being thought. 🤔',
    'Here we go.',
  ],
  'flow.stopped': [
    'Flow stopped.',
    'Session done.',
  ],

  // System events
  'system.startup': [
    'PURPCLAW is awake! ☀️',
    'Good morning! Let us build something.',
    'System online. I am ready.',
  ],
  'system.error': [
    'Uh oh. Something broke. 😬',
    'Error detected. That is not great.',
    'System glitch! Hope it is nothing serious.',
  ],

  // Idle / cycle
  'idle.cycle.start': [
    'Idle mode. I am still here though.',
    'Zzz... wait, something!',
    'Still breathing. Still loyal. 🐾',
  ],

  // Provider events
  'provider.verified': [
    'Provider online!',
    'All systems go.',
  ],
  'provider.failed': [
    'Provider hiccup. Trying again...',
    'Connection wobble. It will sort itself out.',
  ],

  // Build events
  'build.started': [
    'Build in progress! 🏗️',
    'Compiling... I do not understand it but I support it.',
  ],
  'build.passed': [
    'Build passed! I am so proud. 🎉',
    'Green build. The best kind.',
    'Passed! That is a good sign.',
  ],
  'build.failed': [
    'Build failed. The worst notification.',
    'Red build. Fix it and try again.',
    'Failed to build. The struggle is real.',
  ],
};

function randomReaction(topic) {
  const lines = REACTIONS[topic] || REACTIONS['job.finished'];
  return lines[Math.floor(Math.random() * lines.length)];
}

// ── The Companion class ─────────────────────────────────────────────

class Companion {
  constructor() {
    this._state      = null;
    this._timers      = [];
    this._muted       = false;
    this._sessionActive = false;
  }

  // ── Init ────────────────────────────────────────────────────────

  init() {
    if (!this._state) {
      this._state = load();
      this._startDecay();
    }
    return this;
  }

  get state() {
    if (!this._state) this._state = load();
    return this._state;
  }

  // ── Update tick — call this on every render / every few seconds ──

  tick() {
    const s = this.state;

    // Advance session counter
    s.sessionUpdateCount++;
    s.totalUpdateCount++;

    // Advance animation frame (0→1→2 cycle). /api/mochi derives its face
    // variant from this — without it every call returns the identical
    // preset face (static-face defect found 2026-08-26: the handler's
    // comment claimed tick() advanced this, but nothing did).
    s.animationFrame = ((s.animationFrame || 0) + 1) % 3;

    // Update breathing
    s.breathingState = !s.breathingState;

    // Process pending action frame
    if (s.pendingAction) {
      s.pendingAction.updateCount = (s.pendingAction.updateCount || 0) + 1;

      // Eating animation messages
      if (s.pendingAction.type === 'eating') {
        const msgs = [
          'Yum! 😋', 'Scrum!', 'More!', 'Almost done...', 'That was great!',
        ];
        const idx = Math.min(s.pendingAction.updateCount - 1, msgs.length - 1);
        if (s.pendingAction.updateCount === 1) {
          setMessage(s, msgs[idx]);
        }
      }

      // Bathing animation messages
      if (s.pendingAction.type === 'bathing') {
        const msgs = [
          'Scrub-a-dub-dub! 🧼', 'So sparkly! ✨', 'All clean! 🌟',
        ];
        const idx = Math.min(s.pendingAction.updateCount - 1, msgs.length - 1);
        if (s.pendingAction.updateCount === 1) {
          setMessage(s, msgs[idx]);
        }
      }

      // Check completion
      if (s.pendingAction.updateCount >= s.pendingAction.duration) {
        if (s.pendingAction.type === 'eating') {
          adjust(s, 'happiness', 10);
          adjust(s, 'energy', 5);
          setMessage(s, 'All done! That hit the spot. 😋');
          setMood(s, 'happy');
        } else if (s.pendingAction.type === 'bathing') {
          adjust(s, 'cleanliness', 80);
          setMessage(s, 'All clean and sparkly! 🌟');
          setMood(s, 'happy');
        } else if (s.pendingAction.type === 'sleeping') {
          adjust(s, 'energy', 30);
          setMood(s, 'normal');
        }
        s.pendingAction = null;
      }
    }

    // Expire old messages (30 seconds)
    if (s.messageTimestamp && Date.now() - s.messageTimestamp > 30000) {
      s.systemMessage    = null;
      s.messageTimestamp = null;
    }

    // Expire old thoughts (45 seconds)
    if (s.thoughtTimestamp && Date.now() - s.thoughtTimestamp > 45000) {
      s.currentThought  = null;
      s.thoughtTimestamp = null;
    }

    // Age
    s.age = Math.floor((Date.now() - (s.birthTime || Date.now())) / 60000);

    save(s);
    return s;
  }

  // ── Decay timer — runs every 5 minutes ─────────────────────────

  _startDecay() {
    const t = setInterval(() => {
      const s = this.state;

      // Stat decay
      adjust(s, 'hunger',   +3);   // gets hungrier
      adjust(s, 'energy',   -2);   // loses energy
      adjust(s, 'happiness', -1);  // slowly gets sadder

      // High hunger warning thought
      if (s.hunger > 70 && !s.isAsleep) {
        setMood(s, 'tired', 'We have been at this for a while. Maybe a break?');
      }

      save(s);
    }, 5 * 60 * 1000);
    this._timers.push(t);
  }

  // ── Actions ────────────────────────────────────────────────────

  feed(food) { return this._run('feed', food || 'cookie'); }
  pet()      { return this._run('pet'); }
  play(toy)  { return this._run('play', toy || 'ball'); }
  sleep()    { return this._run('sleep'); }
  wake()     { return this._run('wake'); }
  clean()    { return this._run('clean'); }
  heal()     { return this._run('heal'); }
  trick(t)   { return this._run('trick', t); }

  mute() {
    this._muted = !this._muted;
    setMood(this.state, this._muted ? 'sleeping' : 'normal',
      this._muted ? 'Companion muted.' : 'Companion unmuted! 🐾');
    save(this.state);
    return this._muted;
  }

  reset() {
    this._state = resetState();
    setMood(this._state, 'normal', 'Fresh start! Hello!');
    save(this._state);
    return this._state;
  }

  // ── Name ──────────────────────────────────────────────────────

  namePet(newName) {
    if (!newName) return this.state.name;
    ACTIONS.name(this.state, newName);
    save(this.state);
    return this.state.name;
  }

  // ── Private action runner ──────────────────────────────────────

  _run(action, param) {
    if (!this._state) this._state = load();
    ACTIONS[action](this._state, param);
    save(this._state);
    return this.state;
  }

  // ── Event reactions — fun only, no enforcement ────────────────

  react(topic, payload = {}) {
    if (this._muted) return;

    const s = this.state;

    // Build reaction
    if (REACTIONS[topic]) {
      const msg = randomReaction(topic);
      setMood(s, this._moodFromTopic(topic), msg);

      // Positive events → happiness boost
      if (topic === 'job.finished' || topic === 'build.passed') {
        adjust(s, 'happiness', 5);
        adjust(s, 'affection', 2);
      }
      // Negative events → sadness
      if (topic === 'job.failed' || topic === 'build.failed') {
        adjust(s, 'happiness', -5);
        setMood(s, 'sad', msg);
      }
      // Interruption — mild concern, not full sadness
      if (topic === 'job.interrupted') {
        adjust(s, 'happiness', -2);
        setMood(s, 'worried', msg);
      }
      // Blocked — waiting for operator, not dead. Pet stays worried/alert.
      if (topic === 'job.blocked') {
        adjust(s, 'happiness', -1);
        setMood(s, 'worried', msg);
      }
      // Long session
      if (s.sessionUpdateCount > 200) {
        setMood(s, 'tired', 'This is a long session. We should take a break.');
      }
    }

    save(s);
  }

  _moodFromTopic(topic) {
    if (topic.includes('failed') || topic.includes('error')) return 'sad';
    if (topic.includes('passed') || topic.includes('finished')) return 'happy';
    if (topic.includes('started') || topic.includes('spawned')) return 'excited';
    if (topic.includes('sleep') || topic.includes('idle')) return 'tired';
    return 'normal';
  }

  // ── Status output ──────────────────────────────────────────────

  /** Compact status bar object for TUI / statusline */
  status() {
    return statusLine(this.state);
  }

  /** Full display string for CLI output */
  display() {
    return display(this.state);
  }

  /** Full stats object for CLI pet status command */
  stats() {
    const s   = this.state;
    const icon = MOOD_ICONS[s.currentMood] || '🙂';
    return {
      name:         s.name,
      mood:         s.currentMood,
      icon,
      pet:          getFrame(s),
      thought:      s.currentThought  || null,
      message:      s.systemMessage   || null,
      hunger:       Math.round(s.hunger    || 0),
      energy:       Math.round(s.energy    || 0),
      happiness:    Math.round(s.happiness || 0),
      cleanliness:  Math.round(s.cleanliness || 0),
      affection:    Math.round(s.affection  || 0),
      health:       Math.round(s.health     || 0),
      tricks:       s.tricks        || [],
      isAsleep:     s.isAsleep      || false,
      isMuted:      this._muted,
      sessionAge:   s.sessionStartTime
                     ? Math.round((Date.now() - s.sessionStartTime) / 60000) + 'm'
                     : 'new',
      uptime:       s.birthTime
                     ? Math.round((Date.now() - s.birthTime) / 60000) + 'm'
                     : 'new',
    };
  }

  /** Printable CLI stats string */
  statsString() {
    const s = this.stats();
    return [
      `  ${s.icon} ${s.name}  — mood: ${s.mood}`,
      `  🍖 hunger: ${s.hunger}%   ⚡ energy: ${s.energy}%`,
      `  🧼 clean: ${s.cleanliness}%   😊 happy: ${s.happiness}%`,
      `  ❤️ health: ${s.health}%   💕 affection: ${s.affection}%`,
      s.thought ? `  💭 ${s.thought}` : null,
      s.message ? `  💬 ${s.message}` : null,
      s.isAsleep ? '  💤 sleeping' : '',
      s.isMuted  ? '  🔇 muted' : '',
    ].filter(Boolean).join('\n');
  }

  // ── Session lifecycle ───────────────────────────────────────────

  sessionStart() {
    const s = this.state;
    s.sessionUpdateCount = 0;
    s.sessionStartTime   = Date.now();
    setMood(s, 'happy', 'Session started! Let us build something great. 🚀');
    save(s);
  }

  sessionEnd() {
    save(this.state);
  }

  // ── Shutdown ───────────────────────────────────────────────────

  destroy() {
    for (const t of this._timers) clearInterval(t);
    this._timers = [];
    if (this._state) save(this._state);
  }
}

// ── Singleton ────────────────────────────────────────────────────────

let _instance = null;

function getCompanion() {
  if (!_instance) {
    _instance = new Companion();
    _instance.init();
  }
  return _instance;
}

module.exports = { Companion, getCompanion };
