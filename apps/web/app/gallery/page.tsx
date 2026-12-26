'use client';

// UI GALLERY (2026-07-07 consolidation pass)
// ==========================================
// What this page is: a SURVIVOR AUDIT, not an active launcher.
// Each row tells you which UI variant is still served, which is archived,
// and where the canonical surface lives. Two URLs used to compete for the
// "Control Room" entry: /mission (React MissionControl, full drawer) and
// /mission-control (legacy static html, embedded iframe nav). They are now
// merged — /mission-control redirects to /mission, and the static html sits
// in public/_archive/ for reference only.

type Entry = {
  n: number;
  name: string;
  href: string;
  folder: string;
  kind: 'React shell' | 'Static HTML' | 'Static twin' | 'External deploy';
  status: 'live' | 'archived' | 'redirected';
  notes: string;
};

const ENTRIES: Entry[] = [
  {
    n: 1,
    name: 'CockpitShell',
    href: '/',
    folder: 'app/ui-shells/01-cockpit-shell/ → app/components/CockpitShell.tsx',
    kind: 'React shell',
    status: 'live',
    notes: 'Rail + header + footer. Default shell for all non-/mission routes.',
  },
  {
    n: 2,
    name: 'MissionControl (canonical)',
    href: '/mission',
    folder: 'app/ui-shells/02-mission-control-classic/ → app/components/MissionControl.tsx',
    kind: 'React shell',
    status: 'live',
    notes: 'THE consolidated UI. Own chrome. Drawer tabs for all 18 routes. Use this.',
  },
  {
    n: 3,
    name: 'Purple Dawn (React)',
    href: '/dawn',
    folder: 'app/ui-shells/03-purple-dawn/DawnControlRoom.tsx',
    kind: 'React shell',
    status: 'live',
    notes: 'Skin: also reachable via /mission?ui=dawn. Not a separate route surface.',
  },
  {
    n: 4,
    name: 'Legacy Command Center (static)',
    href: '/_archive/ui/index.html',
    folder: 'public/_archive/ui/ (was public/ui/)',
    kind: 'Static HTML',
    status: 'archived',
    notes: 'Moved to /public/_archive/ui/ on 2026-07-07. /ui now 404s. Source preserved as donor.',
  },
  {
    n: 5,
    name: 'Purple Dawn (static twin)',
    href: '/mission',
    folder: 'public/_archive/mission-control/ (was public/mission-control/)',
    kind: 'Static HTML',
    status: 'redirected',
    notes: '/mission-control → /mission (308). Folder moved to /public/_archive/mission-control/.',
  },
  {
    n: 6,
    name: 'Twin-UI byte-identical copy',
    href: '/gallery',
    folder: 'app/public/ui/ (deleted) + app/twin-ui/ route (deleted)',
    kind: 'Static twin',
    status: 'archived',
    notes: 'Was a byte-identical twin of /public/ui/. Both deleted on 2026-07-07. /twin-ui → /gallery.',
  },
  {
    n: 7,
    name: 'Sovereign AI OS showcase',
    href: '/showcase/index.html',
    folder: 'public/showcase/',
    kind: 'Static HTML',
    status: 'live',
    notes: 'Marketing / landing surface. Standalone HTML, not a duplicate of any operational UI.',
  },
  {
    n: 8,
    name: 'Void — agent profile (NOT a UI)',
    href: '/agents/void',
    folder: 'infra/void-site/public/ → wired at /agents/void inside CockpitShell',
    kind: 'React shell',
    status: 'live',
    notes: 'Reclassified: Void is a Tier 4 Special Ops agent, not a UI shell. Profile page lives inside the main UI now.',
  },
  {
    n: 9,
    name: 'Companion Chorus',
    href: '',
    folder: 'apps/companion-chorus/',
    kind: 'External deploy',
    status: 'live',
    notes: 'Node CLI/desktop companion app — not a web shell. Run via apps/companion-chorus/launch.ps1.',
  },
  {
    n: 10,
    name: 'Omni-Surgeon Cockpit',
    href: '/omni',
    folder: 'app/omni/page.tsx',
    kind: 'React shell',
    status: 'live',
    notes: 'Operator surface: truth snapshot, feature registry, patch review. Reads /api/omni/*. Distinct from /mission — specialized operator view.',
  },
  {
    n: 11,
    name: 'Awaken',
    href: '/awaken',
    folder: 'app/awaken/page.tsx',
    kind: 'React shell',
    status: 'live',
    notes: 'Autonomous agent wake/scheduler surface. Reads /api/awaken/*. Distinct from /mission.',
  },
  {
    n: 12,
    name: 'LiveForge',
    href: '/liveforge',
    folder: 'app/liveforge/page.tsx',
    kind: 'React shell',
    status: 'live',
    notes: 'Surface/patch management for codex-integrated tools. Reads /api/liveforge/{surfaces,patches,events}. Distinct from /mission.',
  },
  {
    n: 13,
    name: 'IPTV Stream',
    href: '/stream',
    folder: 'app/stream/page.tsx',
    kind: 'React shell',
    status: 'live',
    notes: 'IPTV channel browser with logo, favorites, search. Reads /api/stream. Distinct from /mission.',
  },
  {
    n: 14,
    name: 'Market Lab',
    href: '/market-lab',
    folder: 'app/market-lab/page.tsx',
    kind: 'Static HTML',
    status: 'live',
    notes: 'ProofMesh Market Lab — iframe embed of /proofmesh/market-lab.html. External market data surface, not a duplicate.',
  },
  {
    n: 15,
    name: 'Settings',
    href: '/settings',
    folder: 'app/settings/page.tsx',
    kind: 'React shell',
    status: 'live',
    notes: 'PersonalityDial + driver/preset management. inRail nav button (/settings route, NOT a /mission tab). Distinct from MissionControl.',
  },
];

const STATUS_COLOR: Record<Entry['status'], string> = {
  live: '#34d399',
  archived: '#fbbf24',
  redirected: '#22d3ee',
};

export default function GalleryPage() {
  return (
    <div style={{ padding: '32px 48px', color: '#e8e6ff', fontFamily: 'Inter, system-ui, sans-serif' }}>
      <h1 style={{ fontSize: 28, marginBottom: 4 }}>PURPCLAW UI Gallery</h1>
      <p style={{ opacity: 0.7, marginBottom: 8 }}>
        One mission, many lenses — and now ONE operational UI. Legacy duplicates
        archived on 2026-07-07.
      </p>
      <div style={{ display: 'flex', gap: 18, marginBottom: 24, fontSize: 11, fontFamily: 'JetBrains Mono, monospace' }}>
        <span><span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 4, background: STATUS_COLOR.live, marginRight: 6 }} />live</span>
        <span><span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 4, background: STATUS_COLOR.redirected, marginRight: 6 }} />redirected</span>
        <span><span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 4, background: STATUS_COLOR.archived, marginRight: 6 }} />archived</span>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(380px, 1fr))', gap: 16 }}>
        {ENTRIES.map((e) => (
          <div
            key={e.n}
            style={{
              border: '1px solid #3a2a5a',
              background: e.status === 'live'
                ? 'linear-gradient(160deg, rgba(58,90,58,0.35), rgba(20,40,20,0.6))'
                : e.status === 'redirected'
                ? 'linear-gradient(160deg, rgba(58,42,90,0.35), rgba(20,10,40,0.6))'
                : 'linear-gradient(160deg, rgba(60,50,30,0.30), rgba(30,25,15,0.55))',
              borderRadius: 10,
              padding: 16,
              opacity: e.status === 'live' ? 1 : 0.78,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
              <div style={{ fontSize: 12, opacity: 0.55 }}>
                #{e.n} · {e.kind}
                <span style={{ marginLeft: 8, padding: '2px 6px', borderRadius: 3, background: STATUS_COLOR[e.status] + '22', color: STATUS_COLOR[e.status], fontWeight: 700 }}>
                  {e.status.toUpperCase()}
                </span>
              </div>
              {e.href && e.status === 'live' && (
                <a
                  href={e.href}
                  target="_blank"
                  rel="noreferrer"
                  style={{
                    fontSize: 12,
                    padding: '4px 10px',
                    border: '1px solid #a06cff',
                    borderRadius: 6,
                    color: '#e4d5ff',
                    textDecoration: 'none',
                  }}
                >
                  open ↗
                </a>
              )}
              {e.href && e.status !== 'live' && (
                <a
                  href={e.href}
                  target="_blank"
                  rel="noreferrer"
                  style={{
                    fontSize: 12,
                    padding: '4px 10px',
                    border: '1px dashed rgba(255,255,255,0.20)',
                    borderRadius: 6,
                    color: 'rgba(255,255,255,0.5)',
                    textDecoration: 'none',
                  }}
                >
                  ref ↗
                </a>
              )}
            </div>
            <div style={{ fontSize: 18, fontWeight: 600, marginTop: 6 }}>{e.name}</div>
            <div style={{ fontSize: 12, opacity: 0.55, marginTop: 4, fontFamily: 'JetBrains Mono, monospace' }}>
              {e.href || '—'}
            </div>
            <div style={{ fontSize: 12, opacity: 0.7, marginTop: 8, fontFamily: 'JetBrains Mono, monospace' }}>
              {e.folder}
            </div>
            <div style={{ fontSize: 13, opacity: 0.85, marginTop: 10 }}>{e.notes}</div>
          </div>
        ))}
      </div>
      <p style={{ opacity: 0.5, fontSize: 12, marginTop: 24 }}>
        Backend is shared — every live shell hits the same /api/* on 7780. ShellRouter
        guarantees the canonical /mission route is never wrapped in CockpitShell, so
        drawer tabs render their full body. Two legacy static surfaces have been
        retired to /public/_archive/ and their old URLs redirect cleanly.
      </p>
    </div>
  );
}