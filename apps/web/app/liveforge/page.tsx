'use client';

import { useEffect, useMemo, useState } from 'react';

type Surface = {
  id: string;
  title: string;
  owner: string;
  scope: string;
  allowedEventIds: string[];
  state: Record<string, unknown>;
};

type PatchPreview = {
  id: string;
  surfaceId: string;
  title: string;
  sanitizedHtml: string;
  blocked: boolean;
  warnings: string[];
  status: string;
  createdAt: string;
};

type ProposalKind = 'css' | 'config' | 'prompt';

export default function LiveForgePage() {
  const [surfaces, setSurfaces] = useState<Surface[]>([]);
  const [patches, setPatches] = useState<PatchPreview[]>([]);
  const [selectedSurface, setSelectedSurface] = useState('');
  const [html, setHtml] = useState('<article class="lf-card"><h2>Generated card</h2><p>Static preview only.</p></article>');
  const [eventId, setEventId] = useState('');
  const [stateKey, setStateKey] = useState('note');
  const [stateValue, setStateValue] = useState('updated from form');
  const [proposalKind, setProposalKind] = useState<ProposalKind>('prompt');
  const [proposalContent, setProposalContent] = useState('Use the selected surface state as the only source of truth.');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function refresh() {
    const [surfaceRes, patchRes] = await Promise.all([
      fetch('/api/liveforge/surfaces', { cache: 'no-store' }),
      fetch('/api/liveforge/patches', { cache: 'no-store' }),
    ]);
    const surfaceJson = await surfaceRes.json();
    const patchJson = await patchRes.json();
    const nextSurfaces = surfaceJson.surfaces || [];
    setSurfaces(nextSurfaces);
    setPatches(patchJson.patches || []);
    setSelectedSurface(current => current || nextSurfaces[0]?.id || '');
    setEventId(current => current || nextSurfaces[0]?.allowedEventIds?.[0] || '');
  }

  useEffect(() => {
    refresh().catch(e => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  const selectedPatches = useMemo(
    () => patches.filter(p => !selectedSurface || p.surfaceId === selectedSurface).slice().reverse(),
    [patches, selectedSurface],
  );
  const selected = useMemo(() => surfaces.find(s => s.id === selectedSurface) || null, [surfaces, selectedSurface]);

  async function createSurface() {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/liveforge/surfaces', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'LiveForge WebUI Surface',
          owner: 'operator',
          scope: 'chat',
          allowedEventIds: ['surface.note', 'patch.preview'],
          eventSchemas: {
            'surface.note': {
              required: ['statePatch'],
              additionalProperties: false,
              properties: { statePatch: { type: 'object' } },
            },
            'patch.preview': {
              required: ['statePatch'],
              additionalProperties: false,
              properties: { statePatch: { type: 'object' } },
            },
          },
          state: {},
        }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || 'surface create failed');
      await refresh();
      setSelectedSurface(json.surface.id);
      setEventId(json.surface.allowedEventIds[0] || '');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function submitEvent() {
    if (!selectedSurface || !eventId || !stateKey.trim()) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/liveforge/events', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          surfaceId: selectedSurface,
          eventId,
          actor: { type: 'operator', id: 'liveforge-webui' },
          payload: { statePatch: { [stateKey.trim()]: stateValue } },
        }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || 'event submit failed');
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveProposal() {
    if (!selectedSurface || !proposalContent.trim()) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/liveforge/generated-tools/proposals', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          surfaceId: selectedSurface,
          kind: proposalKind,
          title: `${proposalKind} proposal`,
          content: proposalContent,
        }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || 'proposal save failed');
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function previewPatch() {
    if (!selectedSurface) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/liveforge/patches', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          surfaceId: selectedSurface,
          title: 'WebUI patch preview',
          html,
        }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || 'patch preview failed');
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="min-h-screen bg-zinc-950 text-zinc-100">
      <div className="mx-auto grid max-w-7xl gap-4 px-4 py-5 lg:grid-cols-[320px_minmax(0,1fr)]">
        <aside className="space-y-3 border-r border-zinc-800 pr-4">
          <div className="flex items-center justify-between gap-2">
            <h1 className="text-lg font-semibold">LiveForge</h1>
            <button
              onClick={createSurface}
              disabled={busy}
              className="rounded border border-violet-500/50 px-2 py-1 text-sm text-violet-100 hover:bg-violet-500/15 disabled:opacity-50"
            >
              New
            </button>
          </div>
          <select
            value={selectedSurface}
            onChange={e => {
              const nextId = e.target.value;
              setSelectedSurface(nextId);
              const nextSurface = surfaces.find(surface => surface.id === nextId);
              setEventId(nextSurface?.allowedEventIds?.[0] || '');
            }}
            className="w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-2 text-sm"
          >
            {surfaces.map(surface => (
              <option key={surface.id} value={surface.id}>{surface.title}</option>
            ))}
          </select>
          <pre className="max-h-48 overflow-auto rounded border border-zinc-800 bg-zinc-950 p-2 text-xs text-zinc-300">
            {JSON.stringify(selected?.state || {}, null, 2)}
          </pre>
          <div className="space-y-2 text-xs text-zinc-400">
            {surfaces.filter(s => s.id === selectedSurface).map(surface => (
              <div key={surface.id} className="rounded border border-zinc-800 p-2">
                <div className="font-mono text-zinc-300">{surface.id}</div>
                <div>{surface.scope} · {surface.owner}</div>
                <div>{surface.allowedEventIds.join(', ')}</div>
              </div>
            ))}
          </div>
        </aside>

        <section className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-semibold">Patch Preview</h2>
              <button
                onClick={previewPatch}
                disabled={busy || !selectedSurface}
                className="rounded border border-emerald-500/50 px-3 py-1 text-sm text-emerald-100 hover:bg-emerald-500/15 disabled:opacity-50"
              >
                Preview
              </button>
            </div>
            <textarea
              value={html}
              onChange={e => setHtml(e.target.value)}
              spellCheck={false}
              className="h-72 w-full resize-none rounded border border-zinc-800 bg-zinc-900 p-3 font-mono text-sm text-zinc-100 outline-none focus:border-violet-500"
            />
            {error ? <div className="rounded border border-red-500/50 bg-red-950/40 p-2 text-sm text-red-100">{error}</div> : null}
            <div className="grid gap-2 rounded border border-zinc-800 bg-zinc-900/60 p-3 sm:grid-cols-[1fr_1fr_auto]">
              <select
                value={eventId}
                onChange={e => setEventId(e.target.value)}
                className="rounded border border-zinc-700 bg-zinc-950 px-2 py-2 text-sm"
              >
                {(selected?.allowedEventIds || []).map(id => <option key={id} value={id}>{id}</option>)}
              </select>
              <input
                value={stateKey}
                onChange={e => setStateKey(e.target.value)}
                className="rounded border border-zinc-700 bg-zinc-950 px-2 py-2 text-sm"
              />
              <button
                onClick={submitEvent}
                disabled={busy || !eventId}
                className="rounded border border-sky-500/50 px-3 py-1 text-sm text-sky-100 hover:bg-sky-500/15 disabled:opacity-50"
              >
                Submit
              </button>
              <input
                value={stateValue}
                onChange={e => setStateValue(e.target.value)}
                className="rounded border border-zinc-700 bg-zinc-950 px-2 py-2 text-sm sm:col-span-3"
              />
            </div>
            <div className="grid gap-2 rounded border border-zinc-800 bg-zinc-900/60 p-3">
              <div className="flex gap-2">
                <select
                  value={proposalKind}
                  onChange={e => setProposalKind(e.target.value as ProposalKind)}
                  className="rounded border border-zinc-700 bg-zinc-950 px-2 py-2 text-sm"
                >
                  <option value="prompt">prompt</option>
                  <option value="config">config</option>
                  <option value="css">css</option>
                </select>
                <button
                  onClick={saveProposal}
                  disabled={busy || !selectedSurface}
                  className="rounded border border-fuchsia-500/50 px-3 py-1 text-sm text-fuchsia-100 hover:bg-fuchsia-500/15 disabled:opacity-50"
                >
                  Save proposal
                </button>
              </div>
              <textarea
                value={proposalContent}
                onChange={e => setProposalContent(e.target.value)}
                spellCheck={false}
                className="h-28 w-full resize-none rounded border border-zinc-800 bg-zinc-950 p-2 font-mono text-sm text-zinc-100"
              />
            </div>
          </div>

          <div className="space-y-3">
            <h2 className="text-base font-semibold">Receipted Output</h2>
            <div className="space-y-3">
              {selectedPatches.map(patch => (
                <article key={patch.id} className="rounded border border-zinc-800 bg-zinc-900/60 p-3">
                  <div className="mb-2 flex items-center justify-between gap-2 text-xs">
                    <span className="font-mono text-zinc-400">{patch.id}</span>
                    <span className={patch.blocked ? 'text-red-300' : 'text-emerald-300'}>{patch.status}</span>
                  </div>
                  <iframe
                    title={patch.id}
                    sandbox=""
                    srcDoc={`<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#09090b;color:#f4f4f5;font:14px system-ui;padding:12px} .card,.lf-card,.liveforge-state{border:1px solid #3f3f46;border-radius:8px;padding:12px} pre{white-space:pre-wrap;overflow:auto}</style>${patch.sanitizedHtml}`}
                    className="h-48 w-full rounded border border-zinc-800 bg-zinc-950"
                  />
                  {patch.warnings.length ? (
                    <ul className="mt-2 space-y-1 text-xs text-amber-200">
                      {patch.warnings.map(warning => <li key={warning}>{warning}</li>)}
                    </ul>
                  ) : null}
                </article>
              ))}
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
