'use client';

import { useEffect, useMemo, useState } from 'react';

// MochiWidget — MissionControl companion slot.
// Lane 1 of the UI restoration: replace the text-face pill with the real
// Lil-U / Lil-Babshaggoth 12-state sprite pack already shipped at
// /public/mochi-sprites/ (manifest.json + lil-u.css + 12 state folders
// each with _strip.png / .gif / .webp + frames/).
//
// mood contract:
//   • /api/mochi returns identity + mood (satisfied, happy, proud, …)
//   • map mood → sprite state via a small lookup; fall back to idle
//   • companion "narrator" events from MissionControl can push state
//     updates through the `nudge` prop to flash a transient anim
//
// This component is the slot. MissionControl mounts it at line 1720
// in a ~120px-tall box (border-fuchsia, bg-black/40). It's the slot's
// job to fit that envelope.

type Mochi = {
  hatched?: boolean;
  name?: string;
  species?: string;
  eye?: string;
  hat?: string;
  rarity?: string;
  shiny?: boolean;
  tone?: string;
  verb?: string;
  mood?: string;
  bond?: number;
  interactions?: number;
};

type SpriteManifest = {
  frame_size: [number, number];
  states: Record<
    string,
    {
      frames: number;
      fps: number;
      strip: string;
      gif: string;
      webp: string;
      css: {
        frameWidth: number;
        frameHeight: number;
        backgroundSize: string;
        steps: number;
        durationMs: number;
      };
    }
  >;
  runtime_map: Record<string, string>;
};

const RUNTIME_MAP: Record<string, string> = {
  IDLE: 'idle',
  RECEIVED: 'wave',
  THINKING: 'loading',
  ROUTING: 'loading',
  TOOL_RUNNING: 'tool_use',
  OBSERVING: 'working',
  VERIFYING: 'working',
  COMPLETE: 'done',
  FAILED: 'error',
  CANCELLED: 'error',
  RECOVERING: 'recover',
  AUTODREAM: 'sleep',
};

// /api/mochi mood → sprite state. The API has moods like "satisfied",
// "happy", "proud", "loved", "rested" — pick the closest visual.
const MOOD_TO_STATE: Record<string, string> = {
  curious: 'idle',
  idle: 'idle',
  satisfied: 'idle',
  happy: 'hop',
  loved: 'excited',
  excited: 'excited',
  playful: 'hop',
  proud: 'done',
  rested: 'sleep',
  hungry: 'blink',
  dirty: 'blink',
  tired: 'sleep',
  bored: 'blink',
  working: 'working',
  loading: 'loading',
  thinking: 'loading',
  error: 'error',
  failed: 'error',
};

const RARITY_RING: Record<string, string> = {
  common: 'rgba(160,160,180,0.35)',
  rare: 'rgba(80,160,255,0.55)',
  epic: 'rgba(180,90,255,0.65)',
  legendary: 'rgba(255,180,80,0.75)',
};

export function MochiWidget({ nudge }: { nudge?: string } = {}) {
  const [mochi, setMochi] = useState<Mochi | null>(null);
  const [manifest, setManifest] = useState<SpriteManifest | null>(null);
  const [loading, setLoading] = useState(true);
  const [transientState, setTransientState] = useState<string | null>(null);

  // Load /api/mochi identity (poll every 30s — slot is small, no need to spam).
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const r = await fetch('/api/mochi', { cache: 'no-store' });
        if (!alive) return;
        if (r.ok) {
          const j = (await r.json()) as Mochi;
          setMochi(j);
        } else {
          setMochi(null);
        }
      } catch {
        /* keep last state */
      } finally {
        if (alive) setLoading(false);
      }
    };
    tick();
    const id = setInterval(tick, 30000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  // Load sprite manifest once. The strip-PNG approach is what lil-u.css
  // expects; CSS keyframe `steps(N)` scrolls the strip horizontally.
  useEffect(() => {
    let alive = true;
    fetch('/mochi-sprites/manifest.json', { cache: 'force-cache' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (alive && j) setManifest(j as SpriteManifest);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // Nudge handling: a parent can pass `nudge="wave"` to flash a transient
  // animation that reverts to the mood-derived state after 1.5s.
  useEffect(() => {
    if (!nudge) return;
    setTransientState(nudge);
    const t = setTimeout(() => setTransientState(null), 1500);
    return () => clearTimeout(t);
  }, [nudge]);

  const spriteState = useMemo(() => {
    if (transientState) return transientState;
    const mood = (mochi?.mood || 'curious').toLowerCase();
    return MOOD_TO_STATE[mood] || 'idle';
  }, [mochi?.mood, transientState]);

  const spriteCfg = manifest?.states?.[spriteState];

  // Hatch prompt when no Mochi exists yet.
  if (!loading && mochi && mochi.hatched === false) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-1 px-3 text-center">
        <span className="text-[9px] font-mono uppercase tracking-[0.2em] text-fuchsia-300/40">
          companion
        </span>
        <span className="text-[10px] font-mono text-white/40 leading-tight">
          no egg yet
        </span>
        <code className="text-[9px] font-mono text-fuchsia-300/60 mt-1">
          purpclaw mochi hatch
        </code>
        <a
          href="/mochi"
          className="text-[8px] font-mono text-fuchsia-300/40 hover:text-fuchsia-200 mt-0.5"
        >
          open →
        </a>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="h-full flex items-center justify-center">
        <span className="text-[10px] font-mono text-white/20 animate-pulse">
          hatching...
        </span>
      </div>
    );
  }

  const name = mochi?.name || 'Mochi';
  const species = mochi?.species || 'blob';
  const rarity = mochi?.rarity || 'common';
  const ring = RARITY_RING[rarity] || RARITY_RING.common;
  const bond = Math.min(100, Math.max(0, mochi?.bond ?? 0));
  const interactions = mochi?.interactions ?? 0;

  return (
    <div className="h-full flex flex-col">
      {/* Header row */}
      <div className="flex items-center justify-between px-3 pt-2 pb-1">
        <span className="text-[8px] uppercase tracking-[0.22em] font-mono text-fuchsia-300/40">
          companion
        </span>
        <a
          href="/mochi"
          className="text-[8px] font-mono text-fuchsia-300/50 hover:text-fuchsia-200 transition-colors"
          title={`${name} · ${species} · ${rarity}`}
        >
          {species} · {rarity} ↗
        </a>
      </div>

      {/* Sprite stage — the heart of the slot.
          frameWidth 88px keeps the body clear of the 120px box; the
          sprite is centered with a rarity ring + soft glow. CSS keyframe
          scrolls background-position across the strip. */}
      <div className="flex-1 flex items-center justify-center px-2 min-h-0">
        <div
          className="relative flex items-center justify-center"
          style={{
            width: 96,
            height: 96,
            borderRadius: 14,
            background:
              'radial-gradient(ellipse at center, rgba(217,70,239,0.10) 0%, rgba(0,0,0,0) 70%)',
            boxShadow: `0 0 18px ${ring}, inset 0 0 0 1px ${ring}`,
          }}
        >
          {spriteCfg ? (
            <div
              key={spriteState}
              role="img"
              aria-label={`${name} ${spriteState}`}
              style={{
                width: spriteCfg.css.frameWidth / 1.45,
                height: spriteCfg.css.frameHeight / 1.45,
                backgroundImage: `url(/mochi-sprites/${spriteCfg.strip})`,
                backgroundSize: spriteCfg.css.backgroundSize.replace(
                  /(\d+)px /,
                  (_m, w) => `${Number(w) / 1.45}px `,
                ),
                backgroundRepeat: 'no-repeat',
                imageRendering: 'pixelated',
                animation: `mochi-${spriteState} ${spriteCfg.css.durationMs}ms steps(${spriteCfg.css.steps}) infinite`,
              }}
            />
          ) : (
            // Manifest not yet loaded — show the static gif as a graceful fallback
            <img
              src={`/mochi-sprites/${spriteState}/${spriteState}.gif`}
              alt={name}
              width={88}
              height={88}
              style={{ imageRendering: 'pixelated' }}
            />
          )}
        </div>
      </div>

      {/* Footer: name + bond + interaction count */}
      <div className="px-3 pb-2 pt-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-bold text-white/85 truncate">
            {name}
            {mochi?.shiny && (
              <span className="text-yellow-300 ml-1" title="shiny">
                ✦
              </span>
            )}
          </span>
          <span className="text-[8px] font-mono text-fuchsia-300/40 shrink-0">
            {spriteState}
          </span>
        </div>
        {/* Bond bar */}
        <div className="mt-1 h-1 rounded-full bg-white/5 overflow-hidden">
          <div
            className="h-full rounded-full transition-all duration-700"
            style={{
              width: `${bond}%`,
              background:
                'linear-gradient(90deg, rgba(217,70,239,0.7), rgba(251,191,36,0.85))',
            }}
          />
        </div>
        <div className="flex items-center justify-between mt-0.5">
          <span className="text-[8px] font-mono text-white/25">
            bond {bond}
          </span>
          <span className="text-[8px] font-mono text-white/25">
            {interactions} chat{interactions === 1 ? '' : 's'}
          </span>
        </div>
      </div>

      {/* Keyframes for the active state. Injected inline so we don't
          need a global stylesheet and don't pollute other components. */}
      <SpriteKeyframes manifest={manifest} />
    </div>
  );
}

/**
 * Build a per-state `@keyframes` for every state in the manifest. We
 * inject once per mount via a <style> tag and animate
 * `background-position-x` from 0 → -stripWidth. CSS `steps(N)` on the
 * div snaps to each frame. Mirrors lil-u.css exactly.
 */
function SpriteKeyframes({ manifest }: { manifest: SpriteManifest | null }) {
  if (!manifest) return null;
  const css: string[] = [];
  for (const [state, cfg] of Object.entries(manifest.states)) {
    const w = Number(cfg.css.backgroundSize.split(' ')[0]);
    css.push(
      `@keyframes mochi-${state}{from{background-position-x:0}to{background-position-x:-${w}px}}`,
    );
  }
  return <style dangerouslySetInnerHTML={{ __html: css.join('\n') }} />;
}

export default MochiWidget;
