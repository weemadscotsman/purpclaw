/**
 * app/lib/route-registry.ts â€” THE route registry.
 * =================================================
 * UI CONSOLIDATION FREEZE (docs/spec/PURPCLAW_UI_CONSOLIDATION_FREEZE/FREEZE.md):
 * "All route/page definitions must come from one registry object.
 *  No hardcoded route arrays inside random components."
 *
 * This file is the ONLY place routes are defined. Consumers:
 *   - CockpitShell        â†’ rail nav (entries with inRail)
 *   - MissionControl      â†’ drawer tabs (entries with tab)
 *   - anything else that needs to link to a surface
 *
 * The 18 canonical top-level destinations (FREEZE.md, binding):
 *   Mission Spine Â· Control Room Â· Asher Â· Execution Harness Â· Agent Workforce
 *   Â· Tower State Â· Delegation Graph Â· Workflow Flow Â· Event Lens Â· Live Metrics
 *   Â· Raw Signals Â· Dream Swarm Â· Risk Gate Â· Abliterator Â· Cognitive Mesh
 *   Â· Self-Evolution Â· System Map Â· Settings
 *
 * DO NOT add routes here without checking FREEZE.md. A new route must replace
 * at least two duplicates and wire into the canonical shell.
 */

/** Drawer tab ids inside MissionControl (the Mission icon rail). */
export type MissionTabId =
  | 'overview' | 'evolution' | 'graph' | 'agents' | 'tower' | 'swarm'
  | 'harness' | 'pipeline' | 'timeline' | 'gatekeeper' | 'cognitive'
  | 'command' | 'logs' | 'mochi' | 'sampler' | 'dream' | 'abliterator' | 'stream'
  | 'proof-ledger';

export type RouteGroup = 'start' | 'build' | 'observe' | 'control' | 'system';

export interface CanonicalRoute {
  /** stable id â€” used as tab id when the surface lives in the Mission drawer */
  id: string;
  /** full label shown in nav */
  label: string;
  /** compact label / icon-rail code */
  shortLabel: string;
  /** icon glyph or 2-letter code */
  icon: string;
  /** nav group (Start / Build / Observe / Control / System) */
  group: RouteGroup;
  /** browser destination â€” /mission?tab=x for drawer surfaces, real path otherwise */
  href: string;
  /** MissionControl drawer tab this route opens, if it lives in the shell */
  tab?: MissionTabId;
  /** show in the CockpitShell left rail (cross-route nav) */
  inRail: boolean;
  /** show in the MissionControl icon rail / drawer */
  inDrawer: boolean;
  /** one-line purpose (rendered as nav subtitle / tab tooltip) */
  purpose: string;
}

/** The 18 canonical routes. Order = display order. */
export const CANONICAL_ROUTES: CanonicalRoute[] = [
  // â”€â”€ START â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  { id: 'overview',   label: 'Mission Spine',     shortLabel: 'MS', icon: 'MS', group: 'start',   href: '/mission?tab=overview',   tab: 'overview',   inRail: true, inDrawer: true,  purpose: 'Start here. See the whole system, then launch or inspect the latest job.' },
  { id: 'command',    label: 'Control Room',      shortLabel: 'CM', icon: 'CM', group: 'start',   href: '/mission',                tab: 'command',    inRail: true,  inDrawer: true,  purpose: 'Talk to the stack: chat, jobs, missions, delegation â€” everything streams here.' },
  { id: 'mochi',      label: 'Asher',             shortLabel: 'AS', icon: 'âœ¦',  group: 'start',   href: '/mochi',                  tab: 'mochi',      inRail: true,  inDrawer: true,  purpose: 'Your thringlet companion. Live narrator over every event, job, and agent action.' },
  // â”€â”€ BUILD â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  { id: 'harness',    label: 'Execution Harness', shortLabel: 'HX', icon: 'HX', group: 'build',   href: '/mission/harness',        tab: 'harness',    inRail: true,  inDrawer: true,  purpose: 'Run and inspect autonomous harness missions with verification gates.' },
  { id: 'agents',     label: 'Agent Workforce',   shortLabel: 'AG', icon: 'AG', group: 'build',   href: '/mission?tab=agents',     tab: 'agents',     inRail: true, inDrawer: true,  purpose: 'See which specialist agents exist, what they are doing, and where work is stuck.' },
  { id: 'tower',      label: 'Tower State',       shortLabel: 'TW', icon: 'TW', group: 'build',   href: '/mission?tab=tower',      tab: 'tower',      inRail: true, inDrawer: true,  purpose: 'Manage spawned agents and the tower runtime that executes direct assignments.' },
  { id: 'swarm',      label: 'Delegation Graph',  shortLabel: 'DG', icon: 'DG', group: 'build',   href: '/mission?tab=swarm',      tab: 'swarm',      inRail: true, inDrawer: true,  purpose: 'Inspect swarm delegation: who got the work, what happened, and what failed.' },
  // â”€â”€ OBSERVE â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  { id: 'pipeline',   label: 'Workflow Flow',     shortLabel: 'WF', icon: 'WF', group: 'observe', href: '/mission?tab=pipeline',   tab: 'pipeline',   inRail: true, inDrawer: true,  purpose: 'Follow workflow state from queued to active to archived.' },
  { id: 'timeline',   label: 'Event Lens',        shortLabel: 'EL', icon: 'EL', group: 'observe', href: '/mission?tab=timeline',   tab: 'timeline',   inRail: true, inDrawer: true,  purpose: 'Read the event timeline when you need exact runtime history.' },
  { id: 'sampler',    label: 'Live Metrics',      shortLabel: 'SP', icon: 'SP', group: 'observe', href: '/mission?tab=sampler',    tab: 'sampler',    inRail: true, inDrawer: true,  purpose: 'Sampler-style live dashboards from shell metrics (config/samplers.yml).' },
  { id: 'logs',       label: 'Raw Signals',       shortLabel: 'LG', icon: 'LG', group: 'observe', href: '/mission?tab=logs',       tab: 'logs',       inRail: true, inDrawer: true,  purpose: 'Drop to raw signal logs when the pretty panels are not enough.' },
  { id: 'proofmesh',  label: 'ProofMesh Lab',     shortLabel: 'PM', icon: 'PM', group: 'observe', href: '/market-lab',              inRail: true, inDrawer: false, purpose: 'Receipts-over-claims market lab: bids, escrow, proofs, verification, payments, and settlement.' },
  { id: 'dream',      label: 'Dream Swarm',       shortLabel: 'DR', icon: 'DR', group: 'observe', href: '/mission?tab=dream',      tab: 'dream',      inRail: true, inDrawer: true,  purpose: 'Live altered-states WebGL swarm telemetry visualizer.' },
  { id: 'stream',    label: 'Stream TV',         shortLabel: 'TV', icon: '📺', group: 'observe', href: '/stream',               tab: 'stream',    inRail: true, inDrawer: true,  purpose: 'IPTV player — Free-TV M3U with 1000+ live channels, search, favorites, and volume control.' },
  // â”€â”€ CONTROL â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  { id: 'gatekeeper', label: 'Risk Gate',         shortLabel: 'GK', icon: 'GK', group: 'control', href: '/mission?tab=gatekeeper', tab: 'gatekeeper', inRail: true, inDrawer: true,  purpose: 'Check safety gates, approvals, and blocked risky operations.' },
  { id: 'abliterator',label: 'Abliterator',       shortLabel: 'AB', icon: 'AB', group: 'control', href: '/abliterator',            tab: 'abliterator',inRail: true,  inDrawer: true,  purpose: 'OBLITERATUS refusal weight excision and red-team sandbox.' },
  { id: 'proof-ledger',label:'Proof Ledger',      shortLabel: 'PL', icon: 'PL', group: 'control', href: '/proof-ledger',           tab: 'proof-ledger',inRail: true,  inDrawer: true, purpose: 'Append-only evidence trail: receipts, claims, verification, and rollback.' },
  { id: 'cognitive',  label: 'Cognitive Mesh',    shortLabel: 'CG', icon: 'CG', group: 'control', href: '/mission?tab=cognitive',  tab: 'cognitive',  inRail: true, inDrawer: true,  purpose: 'Use memory, rules, diagnostics, and reasoning lenses.' },
  { id: 'evolution',  label: 'Self-Evolution',    shortLabel: 'EV', icon: 'EV', group: 'control', href: '/evolution',              tab: 'evolution',  inRail: true,  inDrawer: true,  purpose: 'Track the human-steers, harness-builds, loop-improves learning cycle.' },
  { id: 'graph',      label: 'System Map',        shortLabel: 'SM', icon: 'SM', group: 'control', href: '/system-map',             tab: 'graph',      inRail: true,  inDrawer: true,  purpose: 'Map system relationships across services, agents, workflows, and events.' },
  // â”€â”€ SYSTEM â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  { id: 'settings',   label: 'Settings',          shortLabel: 'ST', icon: 'ST',  group: 'system',  href: '/settings',               inRail: true,  inDrawer: false, purpose: 'System & runtime configuration.' },
];

export const GROUP_LABELS: Record<RouteGroup, string> = {
  start: 'Start',
  build: 'Build',
  observe: 'Observe',
  control: 'Control',
  system: 'System',
};

/** Canonical routes that render as Mission drawer tabs, in display order. */
export const MISSION_TABS: CanonicalRoute[] = CANONICAL_ROUTES.filter(r => r.tab && r.inDrawer);

/** Rail entries for CockpitShell: one consolidated new UI nav. */
export function railGroups(): { id: RouteGroup; label: string; items: CanonicalRoute[] }[] {
  const groups: RouteGroup[] = ['start', 'build', 'observe', 'control', 'system'];
  const all = CANONICAL_ROUTES;
  return groups
    .map(g => ({ id: g, label: GROUP_LABELS[g], items: all.filter(r => r.group === g && r.inRail) }))
    .filter(g => g.items.length > 0);
}

/** Resolve a drawer tab id to its registry entry (or undefined). */
export function routeForTab(tab: string): CanonicalRoute | undefined {
  return CANONICAL_ROUTES.find(r => r.tab === tab);
}

/** True if the string is a valid Mission drawer tab id. */
export function isMissionTab(tab: string | null | undefined): tab is MissionTabId {
  return !!tab && CANONICAL_ROUTES.some(r => r.tab === tab);
}
