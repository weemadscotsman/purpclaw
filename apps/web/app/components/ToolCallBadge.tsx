'use client';

import { ToolCallCard } from './affectui/tool-call-card-clean';

// Keep the existing receipt schema. Only expand details on demand.
function truncate(s: any, max = 80) {
  if (s == null) return '';
  const str = typeof s === 'string' ? s : JSON.stringify(s);
  if (!str) return "";
  if (str.length <= max) return str;
  return str.slice(0, max - 1) + '…';
}

function getArgSummary(args: any): string {
  if (!args) return '';
  if (typeof args === 'string') return truncate(args);
  if (typeof args !== 'object') return truncate(String(args));
  // Pick the most identifying field
  const candidates = ['path', 'file', 'filename', 'command', 'cmd', 'query', 'q', 'url', 'selector', 'text', 'content', 'name'];
  for (const k of candidates) {
    if (args[k] != null) return truncate(args[k]);
  }
  // Fallback: first non-empty string
  for (const k of Object.keys(args)) {
    const v = args[k];
    if (typeof v === 'string' && v.length > 0) return truncate(v);
  }
  return '';
}

interface Props {
  tool: string;
  args?: any;
  status: 'running' | 'success' | 'failure' | 'unknown';
  result?: string;
  error?: string;
  durationMs?: number;
}

export default function ToolCallBadge({ tool, args, status, result, error, durationMs }: Props) {
  const details = {args, result, error};
  // Keep source credentials out of summaries, expanded sections and copy buttons.
  const clean = JSON.parse(JSON.stringify(details, (key, value) => {
    if (/password|authorization|cookie|bearer|secret|api[_-]?key|(^|[_-])token$|accessToken|refreshToken/i.test(key))
      return '[redacted]';
    return typeof value === 'string' ? value.replace(/(Bearer\s+|[?&](?:key|token|api_key)=)[^\s&]+/gi, '$1[redacted]') : value;
  }));
  return (
    <div data-tool={tool} data-status={status} className="purp-receipt">
      <ToolCallCard name={tool} summary={getArgSummary(clean.args) || undefined}
        status={status === 'failure' ? 'error' : status}
        args={clean.args} result={clean.result} error={clean.error}
        duration={durationMs} openOnError={false} />
    </div>
  );
}

export function ToolStrip({ calls }: {calls: Props[]}) {
  const failed = calls.filter(t => t.status === 'failure').length;
  const unknown = calls.filter(t => t.status === 'unknown').length;
  const running = calls.filter(t => t.status === 'running').length;
  const cards = calls.map((call, index) => <ToolCallBadge key={index} {...call} />);
  return <div className="purp-tools" data-tool-strip>
    {calls.length <= 3 ? cards : <details>
      <summary>{calls.length} tool calls
        {running > 0 && <span> · {running} running</span>}
        {failed > 0 && <strong> · {failed} failed</strong>}
        {unknown > 0 && <span> · {unknown} unconfirmed</span>}
        {!failed && !running && !unknown && <span> · Complete</span>}
      </summary>
      {cards}
    </details>}
  </div>;
}
