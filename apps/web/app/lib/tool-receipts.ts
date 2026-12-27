// Per-request state. Never use a stale message snapshot to match streamed events.
export interface ToolReceipt {
  id?: string; tool: string; args?: unknown;
  status: 'running' | 'success' | 'failure' | 'unknown';
  result?: string; error?: string; durationMs?: number;
}

type EventData = Record<string, any>;
const key = (d: EventData) => d.callId ?? d.tool_call_id ?? d.toolCallId ?? d.capsuleId ?? undefined;

function outcome(d: EventData): ToolReceipt['status'] {
  const state = String(d.status || '').toLowerCase();
  if (d.ok === false || d.error || ['failed', 'error', 'blocked', 'timed_out', 'failure', 'denied'].includes(state)) return 'failure';
  return d.ok === true || state === 'success' ? 'success' : 'unknown';
}

function apply(previous: ToolReceipt, d: EventData): ToolReceipt {
  const status = outcome(d);
  return { ...previous,
    id: previous.id ?? key(d),
    args: previous.args ?? d.args,
    status: previous.status === 'failure' || status === 'failure' ? 'failure'
      : status === 'unknown' && previous.status !== 'running' ? previous.status : status,
    result: previous.result ?? d.content ?? d.result,
    error: previous.error ?? (typeof d.error === 'string' ? d.error : undefined),
    durationMs: previous.durationMs ?? d.durationMs
  };
}

export function receiptStream() {
  const rows: ToolReceipt[] = [];
  const start = (d: EventData): ToolReceipt => ({id: key(d), tool: d.tool || d.name || 'Tool', args: d.args, status:'running'});
  function match(d: EventData, eligible: (r: ToolReceipt, i: number) => boolean) {
    const id = key(d);
    if (id != null) {
      const byId = rows.findIndex(r => r.id === id);
      if (byId >= 0) return byId;
    }
    const name = d.tool || d.name;
    return rows.findIndex((r,i) => eligible(r,i) && (id == null || r.id == null) && (!name || r.tool === name));
  }
  return {
    push(type: 'tool-call' | 'tool-result', d: EventData) {
      if (type === 'tool-call') {
        if (key(d) == null || !rows.some(r => r.id === key(d))) rows.push(start(d));
      } else {
        const i = match(d, r => r.status === 'running');
        if (i < 0) rows.push(apply(start(d),d));
        else rows[i] = apply(rows[i],d);
      }
      return rows.slice();
    },
    finish(summary?: EventData[]): ToolReceipt[] {
      const seen = new Set<number>();
      for (const item of Array.isArray(summary) ? summary : []) {
        if (!item || typeof item !== 'object') continue;
        const i = match(item, (_,j) => !seen.has(j));
        if (i < 0) seen.add(rows.push(apply(start(item),item)) - 1);
        else { rows[i] = apply(rows[i],item); seen.add(i); }
      }
      return rows.map(row => row.status === 'running' ? {...row,status:'unknown'} : row);
    }
  };
}
