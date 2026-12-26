'use client';

// Void — Tier 4 Special Ops agent profile.
// Rendered inside CockpitShell (via ShellRouter, since /agents/void isn't in
// SELF_SHELLED). The profile HTML is a self-contained themed doc, so we iframe
// it — no shell nesting, no CSS bleed into the main UI.
export default function VoidAgentPage() {
  return (
    <div style={{ padding: 16 }}>
      <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <div>
          <div style={{ fontSize: 12, opacity: 0.55, fontFamily: 'JetBrains Mono, monospace' }}>
            AGENT · TIER 4 · SPECIAL OPS
          </div>
          <div style={{ fontSize: 22, fontWeight: 700, color: '#e8e6ff' }}>Void — Null Handler</div>
        </div>
        <a
          href="/agents/void/raw/"
          target="_blank"
          rel="noreferrer"
          style={{
            fontSize: 12, padding: '4px 10px', border: '1px solid #a06cff',
            borderRadius: 6, color: '#e4d5ff', textDecoration: 'none',
          }}
        >
          full profile ↗
        </a>
      </div>
      <iframe
        src="/agents/void/raw/"
        title="Void agent profile"
        style={{
          width: '100%',
          height: 'calc(100vh - 160px)',
          border: '1px solid #3a2a5a',
          borderRadius: 8,
          background: '#000',
        }}
      />
    </div>
  );
}
