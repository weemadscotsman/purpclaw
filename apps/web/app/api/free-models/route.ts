import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// /api/free-models
//   GET → live free models from OpenRouter + NIM, fresh each call (30-min TTL cache)
//   No hardcoded lists — ever.

export async function GET() {
  try {
    /* eslint-disable @typescript-eslint/no-var-requires */
    const OR = require('../../../../../lib/openrouter-catalog');
    const nimCatalog = require('../../../../../lib/nim-catalog');
    /* eslint-enable @typescript-eslint/no-var-requires */

    const [orResult, nimResult] = await Promise.allSettled([
      OR.getCatalog(),
      nimCatalog.discover(),
    ]);

    const orModels: Array<{
      id: string;
      name: string;
      context_length: number;
      free: boolean;
      toolCalling: boolean;
      reasoning: boolean;
      vision: boolean;
      description: string;
    }> = [];

    if (orResult.status === 'fulfilled' && orResult.value) {
      const cat = orResult.value;
      if (cat.configured !== false) {
        for (const m of cat.models || []) {
          if (m.free === true && !m.router) {
            orModels.push({
              id: m.id,
              name: m.name,
              context_length: m.context_length || 0,
              free: true,
              toolCalling: Boolean(m.toolCalling),
              reasoning: Boolean(m.reasoning),
              vision: Boolean(m.vision),
              description: m.description || '',
            });
          }
        }
      }
    }

    const nimModels: Array<{
      id: string;
      name: string;
      context_length: number;
      free: boolean;
      toolCalling: boolean;
      reasoning: boolean;
      vision: boolean;
      description: string;
    }> = [];

    if (nimResult.status === 'fulfilled' && nimResult.value) {
      const nim = nimResult.value;
      // NIM free means "available to the key holder" — treat as free for routing
      for (const m of nim.models || []) {
        nimModels.push({
          id: m.id,
          name: m.display_name || m.id,
          context_length: m.context_length || 0,
          free: true, // NIM API is credit-backed, not per-call paid
          toolCalling: Boolean(m.tool_calling),
          reasoning: Boolean(m.reasoning),
          vision: Boolean(m.vision),
          description: '',
        });
      }
    }

    // Merge, deduplicate by id, sort: tool-capable first, then by context_length desc
    const byId = new Map();
    for (const m of [...orModels, ...nimModels]) {
      byId.set(m.id, m);
    }
    const merged = [...byId.values()].sort((a, b) => {
      if (a.toolCalling !== b.toolCalling) return a.toolCalling ? -1 : 1;
      return (b.context_length || 0) - (a.context_length || 0);
    });

    const orStale = orResult.status === 'rejected' || (orResult.value && orResult.value.stale);
    const nimStale = nimResult.status === 'rejected' || (nimResult.value && nimResult.value.stale);

    return NextResponse.json({
      ok: true,
      refreshedAt: new Date().toISOString(),
      openRouter: {
        count: orModels.length,
        stale: Boolean(orStale),
        error: orResult.status === 'rejected' ? String((orResult as PromiseRejectedResult).reason?.message || 'failed').slice(0, 120) : null,
      },
      nvidiaNim: {
        count: nimModels.length,
        stale: Boolean(nimStale),
        error: nimResult.status === 'rejected' ? String((nimResult as PromiseRejectedResult).reason?.message || 'failed').slice(0, 120) : null,
      },
      models: merged,
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}
