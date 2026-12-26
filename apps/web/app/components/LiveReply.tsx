'use client';

/**
 * LIVE REPLY v1 — React renderer.
 * =================================================================
 * Renders a validated Live Reply v1 document inside a chat bubble.
 *
 * Security posture:
 *  - every value arrives from untrusted model output and is rendered as TEXT.
 *    There is no `dangerouslySetInnerHTML`, no `eval`, no `new Function`.
 *  - the renderer performs NO network request and launches NO url.
 *  - the only action is a clipboard copy.
 *  - slider movement recalculates locally. It never re-queries the model.
 *
 * Validation lives in `../lib/liveReply` and fails closed: if a payload does
 * not pass, nothing from it is rendered and the message stays plain text.
 */

import { useCallback, useMemo, useState } from 'react';
import {
  evalLiveExpr,
  extractLiveReply,
  formatLiveNumber,
  type LiveReplyBarChartBlock,
  type LiveReplyBlock,
  type LiveReplyButtonBlock,
  type LiveReplyCalculatorBlock,
  type LiveReplyComparisonBlock,
  type LiveReplyDoc,
  type LiveReplyProgressBlock,
} from '../lib/liveReply';

/** Matches the assistant bubble prose styling used by the cockpit today. */
const DEFAULT_PROSE_CLASS =
  'text-[13px] text-white/82 leading-relaxed whitespace-pre-wrap font-sans';

// ─── calculator ──────────────────────────────────────────────────────────────

function CalculatorBlock({ block }: { block: LiveReplyCalculatorBlock }) {
  // Slider state lives here, so it is per-calculator and fully local.
  const [values, setValues] = useState<Record<string, number>>(() => {
    const initial: Record<string, number> = {};
    for (const slider of block.inputs) initial[slider.id] = slider.value;
    return initial;
  });

  const onSlide = useCallback((id: string, raw: string) => {
    const next = Number(raw);
    if (!Number.isFinite(next)) return;
    setValues((prev) => ({ ...prev, [id]: next }));
  }, []);

  return (
    <div className="lr-calc">
      {block.inputs.map((slider) => (
        <div className="lr-slider-row" key={slider.id}>
          <label className="lr-slider-label" htmlFor={`lr-slider-${slider.id}`}>
            <span>{slider.label}</span>
            <output className="lr-slider-value" htmlFor={`lr-slider-${slider.id}`}>
              {formatLiveNumber(values[slider.id] ?? slider.value, slider.format)}
            </output>
          </label>
          <input
            id={`lr-slider-${slider.id}`}
            className="lr-slider"
            type="range"
            min={slider.min}
            max={slider.max}
            step={slider.step}
            value={values[slider.id] ?? slider.value}
            aria-label={slider.label}
            onChange={(event) => onSlide(slider.id, event.target.value)}
          />
        </div>
      ))}

      {block.outputs.length > 0 && (
        <div className="lr-grid">
          {block.outputs.map((output, index) => {
            const value = evalLiveExpr(output.expr, values);
            return (
              <div className="lr-tile" key={index}>
                <small className="lr-tile-label">{output.label}</small>
                <div className="lr-tile-value">{formatLiveNumber(value, output.format)}</div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── copy button ─────────────────────────────────────────────────────────────

function CopyButton({ block }: { block: LiveReplyButtonBlock }) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');

  const onCopy = useCallback(async () => {
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(block.text ?? '');
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
  }, [block.text]);

  const label = status === 'copied' ? 'Copied' : status === 'failed' ? 'Copy unavailable' : block.label;

  return (
    <button type="button" className="lr-button" onClick={onCopy} data-status={status}>
      {label}
    </button>
  );
}

// ─── individual block views ──────────────────────────────────────────────────

function BlockView({ block }: { block: LiveReplyBlock }) {
  switch (block.type) {
    case 'text':
      return (
        <section className="lr-card">
          {block.title && <h3 className="lr-title">{block.title}</h3>}
          <p className="lr-text">{block.text}</p>
        </section>
      );

    case 'card':
      return (
        <section className="lr-card">
          {block.title && <h3 className="lr-title">{block.title}</h3>}
          {block.subtitle && <div className="lr-subtitle">{block.subtitle}</div>}
          {block.body && <p className="lr-text">{block.body}</p>}
          {block.fields && block.fields.length > 0 && (
            <dl className="lr-fields">
              {block.fields.map((field, index) => (
                <div className="lr-field" key={index}>
                  <dt className="lr-field-label">{field.label}</dt>
                  <dd className="lr-field-value">{field.value}</dd>
                </div>
              ))}
            </dl>
          )}
        </section>
      );

    case 'calculator':
      return (
        <section className="lr-card">
          {block.title && <h3 className="lr-title">{block.title}</h3>}
          {/* Keyed on the declared slider values so a changed document
              remounts with fresh state, while dragging never remounts. */}
          <CalculatorBlock
            key={block.inputs.map((s) => `${s.id}:${s.value}`).join('|')}
            block={block}
          />
        </section>
      );

    case 'barChart': {
      const values = block.items.map((item) => (Number.isFinite(item.value) ? item.value : 0));
      const max = Math.max(1, ...values.map((value) => Math.max(0, value)));
      return (
        <section className="lr-card">
          {block.title && <h3 className="lr-title">{block.title}</h3>}
          <div className="lr-bars">
            {block.items.map((item, index) => (
              <div className="lr-bar-row" key={index}>
                <div className="lr-bar-head">
                  <span className="lr-bar-label">{item.label}</span>
                  <span className="lr-bar-value">{formatLiveNumber(item.value, block.format)}</span>
                </div>
                <div className="lr-bar-track">
                  <div
                    className="lr-bar-fill"
                    style={{ width: `${Math.min(100, Math.max(0, (values[index] / max) * 100))}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </section>
      );
    }

    case 'table':
      return (
        <section className="lr-card">
          {block.title && <h3 className="lr-title">{block.title}</h3>}
          <div className="lr-table-wrap">
            <table className="lr-table">
              <thead>
                <tr>
                  {block.headers.map((header, index) => (
                    <th key={index}>{header}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.map((cell, cellIndex) => (
                      <td key={cellIndex}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      );

    case 'comparison':
      return (
        <section className="lr-card">
          {block.title && <h3 className="lr-title">{block.title}</h3>}
          <div className="lr-compare">
            <div className="lr-compare-row lr-compare-head">
              <div className="lr-compare-label" />
              <div className="lr-compare-cell lr-compare-col">{block.leftLabel}</div>
              <div className="lr-compare-cell lr-compare-col">{block.rightLabel}</div>
            </div>
            {block.rows.map((row, index) => (
              <div className="lr-compare-row" key={index}>
                <div className="lr-compare-label">{row.label}</div>
                <div className={`lr-compare-cell${row.winner === 'left' ? ' lr-win' : ''}`}>{row.left}</div>
                <div className={`lr-compare-cell${row.winner === 'right' ? ' lr-win' : ''}`}>{row.right}</div>
              </div>
            ))}
          </div>
        </section>
      );

    case 'accordion':
      return (
        <section className="lr-card">
          {block.title && <h3 className="lr-title">{block.title}</h3>}
          {block.items.map((item, index) => (
            <details className="lr-details" key={index}>
              <summary className="lr-summary">{item.title}</summary>
              {item.body && <p className="lr-text">{item.body}</p>}
            </details>
          ))}
        </section>
      );

    case 'progress': {
      const max = block.max > 0 ? block.max : 100;
      const current = block.value ?? null;
      const pct = current === null ? 0 : Math.min(100, Math.max(0, (current / max) * 100));
      return (
        <section className="lr-card">
          {block.title && <h3 className="lr-title">{block.title}</h3>}
          <div className="lr-progress-head">
            <span className="lr-progress-label">{block.label ?? 'Progress'}</span>
            <span className="lr-progress-value">
              {current === null ? '—' : `${formatLiveNumber(pct, 'percent')}`}
            </span>
          </div>
          <div
            className="lr-progress-track"
            role="progressbar"
            aria-label={block.label ?? block.title ?? 'Progress'}
            aria-valuemin={0}
            aria-valuemax={max}
            aria-valuenow={current ?? undefined}
          >
            {current === null ? (
              <div className="lr-progress-indeterminate" />
            ) : (
              <div className="lr-progress-fill" style={{ width: `${pct}%` }} />
            )}
          </div>
        </section>
      );
    }

    case 'button':
      return (
        <section className="lr-card">
          {block.title && <h3 className="lr-title">{block.title}</h3>}
          <CopyButton block={block} />
        </section>
      );

    default:
      // Unreachable: validation rejects unknown block types outright.
      return null;
  }
}

// ─── public surface ──────────────────────────────────────────────────────────

/** Render a validated Live Reply document. */
export function LiveReply({ doc }: { doc: LiveReplyDoc }) {
  return (
    <div className="lr-root" data-live-reply="1">
      {doc.blocks.map((block, index) => (
        <BlockView key={index} block={block} />
      ))}
    </div>
  );
}

/**
 * Render an assistant message body.
 *
 * When the message carries a valid Live Reply payload the payload is removed
 * from the prose and the interactive blocks render below it. When it does
 * not, the message renders exactly as it does today — same element, same
 * classes, same text — so ordinary messages are completely unaffected.
 */
export function LiveReplyContent({
  content,
  proseClassName = DEFAULT_PROSE_CLASS,
}: {
  content: string;
  proseClassName?: string;
}) {
  const extracted = useMemo(() => extractLiveReply(content), [content]);

  if (!extracted.doc) {
    return <pre className={proseClassName}>{content}</pre>;
  }

  return (
    <>
      {extracted.prose.trim().length > 0 && <pre className={proseClassName}>{extracted.prose}</pre>}
      <LiveReply doc={extracted.doc} />
    </>
  );
}
