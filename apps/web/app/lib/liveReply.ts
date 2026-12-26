/**
 * LIVE REPLY v1 — schema, validation, extraction and expression semantics.
 * =================================================================
 * Pure TypeScript. No React, no DOM, no network, no `eval`.
 *
 * This module treats every payload as UNTRUSTED model output:
 *
 *  1. `validateLiveReply` fails CLOSED. One violation rejects the whole
 *     document — a partially valid document is never rendered.
 *  2. `extractLiveReply` pulls a payload out of the message prose using the
 *     four agreed rules, in order, and removes it from the visible text.
 *  3. `evalLiveExpr` implements the fixed arithmetic grammar. Unknown
 *     bindings resolve to 0, division by zero resolves to 0, and a
 *     non-finite result renders as the literal string "Unavailable".
 *
 * Nothing here can execute code, reach the network, read a file or open a
 * URL. The single permitted action is a clipboard copy.
 */

// ─── constants ───────────────────────────────────────────────────────────────

export const LIVE_REPLY_VERSION = 1;

/** Hard ceilings — a payload above any of these is rejected outright. */
export const MAX_BLOCKS = 50;
export const MAX_EXPR_DEPTH = 8;
export const MAX_EXPR_ARGS = 8;
export const MAX_TITLE_LEN = 200;
export const MAX_LABEL_LEN = 160;
export const MAX_TEXT_LEN = 4000;

/** Slider ids must be safe to use as a bare binding name. */
export const SLIDER_ID_RE = /^[A-Za-z][A-Za-z0-9_]{0,30}$/;

export const LIVE_REPLY_BLOCK_TYPES = [
  'text',
  'card',
  'calculator',
  'barChart',
  'table',
  'comparison',
  'accordion',
  'progress',
  'button',
] as const;

export type LiveReplyBlockType = (typeof LIVE_REPLY_BLOCK_TYPES)[number];

export const LIVE_REPLY_OPS = ['add', 'sub', 'mul', 'div', 'min', 'max'] as const;
export type LiveReplyOp = (typeof LIVE_REPLY_OPS)[number];

export type LiveReplyExpr = number | string | { op: LiveReplyOp; args: LiveReplyExpr[] };

export type LiveReplyFormat = 'gbp' | 'usd' | 'integer' | 'percent' | 'plain';

// ─── document shapes ─────────────────────────────────────────────────────────

export interface LiveReplyTextBlock {
  type: 'text';
  title?: string;
  text: string;
}

export interface LiveReplyCardBlock {
  type: 'card';
  title?: string;
  subtitle?: string;
  body?: string;
  fields?: { label: string; value: string }[];
}

export interface LiveReplySlider {
  id: string;
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  format?: string;
}

export interface LiveReplyOutput {
  label: string;
  format?: string;
  expr: LiveReplyExpr;
}

export interface LiveReplyCalculatorBlock {
  type: 'calculator';
  title?: string;
  inputs: LiveReplySlider[];
  outputs: LiveReplyOutput[];
}

export interface LiveReplyBarChartBlock {
  type: 'barChart';
  title?: string;
  format?: string;
  items: { label: string; value: number }[];
}

export interface LiveReplyTableBlock {
  type: 'table';
  title?: string;
  headers: string[];
  rows: string[][];
}

export interface LiveReplyComparisonBlock {
  type: 'comparison';
  title?: string;
  leftLabel: string;
  rightLabel: string;
  rows: { label: string; left: string; right: string; winner: 'left' | 'right' | 'none' }[];
}

export interface LiveReplyAccordionBlock {
  type: 'accordion';
  title?: string;
  items: { title: string; body?: string }[];
}

export interface LiveReplyProgressBlock {
  type: 'progress';
  title?: string;
  label?: string;
  /** null / undefined → indeterminate bar. */
  value?: number | null;
  /** Defaults to 100. */
  max: number;
}

export interface LiveReplyButtonBlock {
  type: 'button';
  title?: string;
  label: string;
  action: 'copy';
  text?: string;
}

export type LiveReplyBlock =
  | LiveReplyTextBlock
  | LiveReplyCardBlock
  | LiveReplyCalculatorBlock
  | LiveReplyBarChartBlock
  | LiveReplyTableBlock
  | LiveReplyComparisonBlock
  | LiveReplyAccordionBlock
  | LiveReplyProgressBlock
  | LiveReplyButtonBlock;

export interface LiveReplyDoc {
  version: 1;
  blocks: LiveReplyBlock[];
}

// ─── small helpers ───────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A required string, or null when absent / wrong type / too long. */
function reqStr(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  if (value.length > max) return null;
  return value;
}

/**
 * An optional string.
 *  - undefined → absent (fine)
 *  - null      → absent (fine)
 *  - string    → value (when within `max`)
 *  - anything else → null (invalid → caller rejects)
 */
function optStr(value: unknown, max: number): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return null;
  if (value.length > max) return null;
  return value;
}

/** A finite number, or null. */
function finiteNum(value: unknown): number | null {
  if (typeof value !== 'number') return null;
  if (!Number.isFinite(value)) return null;
  return value;
}

// ─── expression validation ───────────────────────────────────────────────────

/**
 * Validate one expression node.
 *
 * WIRE GRAMMAR (compact — identical to the browser prototype and to the
 * Android implementation):
 *
 *   a BARE STRING arg  -> a reference to a slider declared by this block
 *                          (e.g. "users")
 *   a BARE NUMBER arg  -> a literal (e.g. 12)
 *   an OBJECT arg      -> a nested expression (e.g. { op, args })
 *
 * There is no `{"id":"users"}` or `{"value":12}` form — not on the wire and
 * not in the normalised document this module produces.
 *
 * A bare string that does NOT name a slider declared by this block is an
 * UNDECLARED REFERENCE. The prototype throws on it; we reject the whole
 * payload instead, so the message renders nothing at all. Resolving it to a
 * silent zero would show a confident wrong number, which is worse than no
 * answer. The evaluator's zero fallback (below) is a defensive path that a
 * validated document can never reach.
 *
 * Depth is 1-based and counts EXPRESSION nodes only: the root node is level 1,
 * a node nested inside it is level 2, and anything deeper than
 * `MAX_EXPR_DEPTH` is rejected. Literal leaves (numbers, binding names) are
 * values, not levels, so they are not counted.
 */
function validateExpr(
  expr: unknown,
  sliderIds: ReadonlySet<string>,
  depth: number,
): LiveReplyExpr | null {
  if (typeof expr === 'number') {
    return Number.isFinite(expr) ? expr : null;
  }

  if (typeof expr === 'string') {
    if (!sliderIds.has(expr)) return null; // undeclared reference → reject
    return expr;
  }

  if (!isPlainObject(expr)) return null;

  if (depth > MAX_EXPR_DEPTH) return null;

  const op = expr.op;
  if (typeof op !== 'string' || !(LIVE_REPLY_OPS as readonly string[]).includes(op)) return null;

  const args = expr.args;
  if (!Array.isArray(args)) return null;

  const count = args.length;
  if (op === 'sub' || op === 'div') {
    // EXACTLY two operands. The prototype silently drops a third operand
    // (args[0] op args[1]); we reject instead, so a three-operand subtraction
    // renders NOTHING rather than a confident wrong number.
    if (count !== 2) return null;
  } else if (count < 1 || count > MAX_EXPR_ARGS) {
    return null;
  }

  const next: LiveReplyExpr[] = [];
  for (const arg of args) {
    const validated = validateExpr(arg, sliderIds, depth + 1);
    if (validated === null) return null;
    next.push(validated);
  }

  return { op: op as LiveReplyOp, args: next };
}

// ─── block validation ────────────────────────────────────────────────────────

function validateTextBlock(raw: Record<string, unknown>): LiveReplyTextBlock | null {
  const title = optStr(raw.title, MAX_TITLE_LEN);
  if (title === null) return null;
  const text = reqStr(raw.text, MAX_TEXT_LEN);
  if (text === null) return null;
  return title === undefined ? { type: 'text', text } : { type: 'text', title, text };
}

function validateCardBlock(raw: Record<string, unknown>): LiveReplyCardBlock | null {
  const title = optStr(raw.title, MAX_TITLE_LEN);
  if (title === null) return null;
  const subtitle = optStr(raw.subtitle, MAX_TEXT_LEN);
  if (subtitle === null) return null;
  const body = optStr(raw.body, MAX_TEXT_LEN);
  if (body === null) return null;

  let fields: { label: string; value: string }[] | undefined;
  if (raw.fields !== undefined && raw.fields !== null) {
    if (!Array.isArray(raw.fields)) return null;
    const parsed: { label: string; value: string }[] = [];
    for (const entry of raw.fields) {
      if (!isPlainObject(entry)) return null;
      const label = reqStr(entry.label, MAX_LABEL_LEN);
      if (label === null) return null;
      const value = reqStr(entry.value, MAX_TEXT_LEN);
      if (value === null) return null;
      parsed.push({ label, value });
    }
    fields = parsed;
  }

  // At least one of subtitle / body / fields must be present.
  const hasSubtitle = subtitle !== undefined;
  const hasBody = body !== undefined;
  const hasFields = !!fields && fields.length > 0;
  if (!hasSubtitle && !hasBody && !hasFields) return null;

  const block: LiveReplyCardBlock = { type: 'card' };
  if (title !== undefined) block.title = title;
  if (subtitle !== undefined) block.subtitle = subtitle;
  if (body !== undefined) block.body = body;
  if (fields !== undefined) block.fields = fields;
  return block;
}

function validateCalculatorBlock(raw: Record<string, unknown>): LiveReplyCalculatorBlock | null {
  const title = optStr(raw.title, MAX_TITLE_LEN);
  if (title === null) return null;
  if (!Array.isArray(raw.inputs) || !Array.isArray(raw.outputs)) return null;

  const ids = new Set<string>();
  const inputs: LiveReplySlider[] = [];

  for (const rawInput of raw.inputs) {
    if (!isPlainObject(rawInput)) return null;

    const id = rawInput.id;
    if (typeof id !== 'string' || !SLIDER_ID_RE.test(id)) return null;
    if (ids.has(id)) return null; // duplicate slider id
    ids.add(id);

    const min = finiteNum(rawInput.min);
    const max = finiteNum(rawInput.max);
    const step = finiteNum(rawInput.step);
    if (min === null || max === null || step === null) return null;
    if (!(min < max)) return null;
    if (!(step > 0)) return null;

    // `value` is optional; when absent the slider starts at `min`.
    let value: number;
    if (rawInput.value === undefined || rawInput.value === null) {
      value = min;
    } else {
      const parsed = finiteNum(rawInput.value);
      if (parsed === null) return null;
      if (parsed < min || parsed > max) return null;
      value = parsed;
    }

    const label = reqStr(rawInput.label, MAX_LABEL_LEN);
    if (label === null) return null;
    const format = optStr(rawInput.format, MAX_LABEL_LEN);
    if (format === null) return null;

    const slider: LiveReplySlider = { id, label, min, max, step, value };
    if (format !== undefined) slider.format = format;
    inputs.push(slider);
  }

  const outputs: LiveReplyOutput[] = [];
  for (const rawOutput of raw.outputs) {
    if (!isPlainObject(rawOutput)) return null;
    const label = reqStr(rawOutput.label, MAX_LABEL_LEN);
    if (label === null) return null;
    const format = optStr(rawOutput.format, MAX_LABEL_LEN);
    if (format === null) return null;
    const expr = validateExpr(rawOutput.expr, ids, 1);
    if (expr === null) return null;
    const output: LiveReplyOutput = { label, expr };
    if (format !== undefined) output.format = format;
    outputs.push(output);
  }

  const block: LiveReplyCalculatorBlock = { type: 'calculator', inputs, outputs };
  if (title !== undefined) block.title = title;
  return block;
}

function validateBarChartBlock(raw: Record<string, unknown>): LiveReplyBarChartBlock | null {
  const title = optStr(raw.title, MAX_TITLE_LEN);
  if (title === null) return null;
  const format = optStr(raw.format, MAX_LABEL_LEN);
  if (format === null) return null;
  if (!Array.isArray(raw.items)) return null;

  const items: { label: string; value: number }[] = [];
  for (const rawItem of raw.items) {
    if (!isPlainObject(rawItem)) return null;
    const label = reqStr(rawItem.label, MAX_LABEL_LEN);
    if (label === null) return null;
    const value = finiteNum(rawItem.value);
    if (value === null) return null;
    items.push({ label, value });
  }

  const block: LiveReplyBarChartBlock = { type: 'barChart', items };
  if (title !== undefined) block.title = title;
  if (format !== undefined) block.format = format;
  return block;
}

function validateTableBlock(raw: Record<string, unknown>): LiveReplyTableBlock | null {
  const title = optStr(raw.title, MAX_TITLE_LEN);
  if (title === null) return null;
  if (!Array.isArray(raw.headers)) return null;

  const headers: string[] = [];
  for (const rawHeader of raw.headers) {
    const header = reqStr(rawHeader, MAX_LABEL_LEN);
    if (header === null) return null;
    headers.push(header);
  }

  if (!Array.isArray(raw.rows)) return null;
  const rows: string[][] = [];
  for (const rawRow of raw.rows) {
    if (!Array.isArray(rawRow)) return null;
    // Every row must have exactly `headers.length` cells.
    if (rawRow.length !== headers.length) return null;
    const cells: string[] = [];
    for (const rawCell of rawRow) {
      if (typeof rawCell === 'string') {
        if (rawCell.length > MAX_TEXT_LEN) return null;
        cells.push(rawCell);
      } else if (typeof rawCell === 'number') {
        if (!Number.isFinite(rawCell)) return null;
        cells.push(String(rawCell));
      } else if (typeof rawCell === 'boolean') {
        cells.push(rawCell ? 'true' : 'false');
      } else {
        return null;
      }
    }
    rows.push(cells);
  }

  const block: LiveReplyTableBlock = { type: 'table', headers, rows };
  if (title !== undefined) block.title = title;
  return block;
}

function validateComparisonBlock(raw: Record<string, unknown>): LiveReplyComparisonBlock | null {
  const title = optStr(raw.title, MAX_TITLE_LEN);
  if (title === null) return null;
  const leftLabel = reqStr(raw.leftLabel, MAX_LABEL_LEN);
  if (leftLabel === null) return null;
  const rightLabel = reqStr(raw.rightLabel, MAX_LABEL_LEN);
  if (rightLabel === null) return null;
  if (!Array.isArray(raw.rows)) return null;

  const rows: LiveReplyComparisonBlock['rows'] = [];
  for (const rawRow of raw.rows) {
    if (!isPlainObject(rawRow)) return null;
    const label = reqStr(rawRow.label, MAX_LABEL_LEN);
    if (label === null) return null;
    const left = reqStr(rawRow.left, MAX_LABEL_LEN);
    if (left === null) return null;
    const right = reqStr(rawRow.right, MAX_LABEL_LEN);
    if (right === null) return null;

    let winner: 'left' | 'right' | 'none' = 'none';
    if (rawRow.winner !== undefined && rawRow.winner !== null) {
      if (rawRow.winner !== 'left' && rawRow.winner !== 'right' && rawRow.winner !== 'none') return null;
      winner = rawRow.winner;
    }
    rows.push({ label, left, right, winner });
  }

  const block: LiveReplyComparisonBlock = { type: 'comparison', leftLabel, rightLabel, rows };
  if (title !== undefined) block.title = title;
  return block;
}

function validateAccordionBlock(raw: Record<string, unknown>): LiveReplyAccordionBlock | null {
  const title = optStr(raw.title, MAX_TITLE_LEN);
  if (title === null) return null;
  if (!Array.isArray(raw.items)) return null;

  const items: { title: string; body?: string }[] = [];
  for (const rawItem of raw.items) {
    if (!isPlainObject(rawItem)) return null;
    const itemTitle = reqStr(rawItem.title, MAX_TITLE_LEN);
    if (itemTitle === null) return null;
    const body = optStr(rawItem.body, MAX_TEXT_LEN);
    if (body === null) return null;
    items.push(body === undefined ? { title: itemTitle } : { title: itemTitle, body });
  }

  const block: LiveReplyAccordionBlock = { type: 'accordion', items };
  if (title !== undefined) block.title = title;
  return block;
}

function validateProgressBlock(raw: Record<string, unknown>): LiveReplyProgressBlock | null {
  const title = optStr(raw.title, MAX_TITLE_LEN);
  if (title === null) return null;
  const label = optStr(raw.label, MAX_LABEL_LEN);
  if (label === null) return null;

  const max = raw.max === undefined || raw.max === null ? 100 : finiteNum(raw.max);
  if (max === null || !(max > 0)) return null;

  // `value` may be absent/null → indeterminate.
  let value: number | null = null;
  if (raw.value !== undefined && raw.value !== null) {
    const parsed = finiteNum(raw.value);
    if (parsed === null) return null;
    if (parsed < 0 || parsed > max) return null;
    value = parsed;
  }

  const block: LiveReplyProgressBlock = { type: 'progress', max };
  if (title !== undefined) block.title = title;
  if (label !== undefined) block.label = label;
  if (value !== null) block.value = value;
  return block;
}

function validateButtonBlock(raw: Record<string, unknown>): LiveReplyButtonBlock | null {
  const title = optStr(raw.title, MAX_TITLE_LEN);
  if (title === null) return null;
  const label = reqStr(raw.label, MAX_LABEL_LEN);
  if (label === null) return null;
  // `copy` is the ONLY permitted action. Anything else is rejected.
  if (raw.action !== 'copy') return null;
  const text = optStr(raw.text, MAX_TEXT_LEN);
  if (text === null) return null;

  const block: LiveReplyButtonBlock = { type: 'button', label, action: 'copy' };
  if (title !== undefined) block.title = title;
  if (text !== undefined) block.text = text;
  return block;
}

/**
 * Validate a single block. Returns null for ANY violation — including an
 * unknown block type, which is rejected rather than ignored.
 */
function validateBlock(raw: unknown): LiveReplyBlock | null {
  if (!isPlainObject(raw)) return null;
  switch (raw.type) {
    case 'text':
      return validateTextBlock(raw);
    case 'card':
      return validateCardBlock(raw);
    case 'calculator':
      return validateCalculatorBlock(raw);
    case 'barChart':
      return validateBarChartBlock(raw);
    case 'table':
      return validateTableBlock(raw);
    case 'comparison':
      return validateComparisonBlock(raw);
    case 'accordion':
      return validateAccordionBlock(raw);
    case 'progress':
      return validateProgressBlock(raw);
    case 'button':
      return validateButtonBlock(raw);
    default:
      return null; // unknown block type → reject the whole document
  }
}

export type LiveReplyValidation =
  | { ok: true; doc: LiveReplyDoc }
  | { ok: false; reason: string };

/**
 * Validate a candidate Live Reply v1 document.
 *
 * Fails closed: a single violation rejects the entire document. The returned
 * document is a normalised copy — defaults applied, unknown extra fields
 * dropped — so the renderer only ever sees values it has already checked.
 */
export function validateLiveReply(raw: unknown): LiveReplyValidation {
  if (!isPlainObject(raw)) return { ok: false, reason: 'payload is not an object' };
  if (raw.version !== LIVE_REPLY_VERSION) return { ok: false, reason: 'unsupported version' };
  if (!Array.isArray(raw.blocks)) return { ok: false, reason: 'blocks is not an array' };
  if (raw.blocks.length > MAX_BLOCKS) return { ok: false, reason: 'too many blocks' };

  const blocks: LiveReplyBlock[] = [];
  for (const rawBlock of raw.blocks) {
    const block = validateBlock(rawBlock);
    if (block === null) return { ok: false, reason: 'invalid block' };
    blocks.push(block);
  }

  return { ok: true, doc: { version: LIVE_REPLY_VERSION, blocks } };
}

// ─── extraction ──────────────────────────────────────────────────────────────

export interface LiveReplyExtraction {
  /** The visible prose, with any payload removed. */
  prose: string;
  /** The validated document, or null when the message carries no live content. */
  doc: LiveReplyDoc | null;
}

const TAG_RE = /<livereply\s*>([\s\S]*?)<\/livereply\s*>/i;
const LIVE_FENCE_RE = /```livereply[ \t]*\r?\n([\s\S]*?)```/i;
const JSON_FENCE_RE = /```json[ \t]*\r?\n([\s\S]*?)```/gi;

interface FenceMatch {
  inner: string;
  index: number;
  length: number;
}

function lastJsonFence(content: string): FenceMatch | null {
  JSON_FENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let found: FenceMatch | null = null;
  while ((match = JSON_FENCE_RE.exec(content)) !== null) {
    found = { inner: match[1], index: match.index, length: match[0].length };
    // Zero-length matches would loop forever — the regex cannot produce one,
    // but guard anyway.
    if (JSON_FENCE_RE.lastIndex === match.index) JSON_FENCE_RE.lastIndex += 1;
  }
  return found;
}

function parseCandidate(inner: string): { doc: LiveReplyDoc } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(inner.trim());
  } catch {
    return null;
  }
  const result = validateLiveReply(raw);
  return result.ok ? { doc: result.doc } : null;
}

function stripSpan(content: string, index: number, length: number): string {
  return (content.slice(0, index) + content.slice(index + length)).trim();
}

function hasInteractiveBlock(doc: LiveReplyDoc): boolean {
  return doc.blocks.some((block) => block.type !== 'text');
}

/**
 * Pull a Live Reply payload out of a chat message.
 *
 * Rules, applied in order:
 *   1. a `<livereply> { ... } </livereply>` tag
 *   2. a fenced code block whose info string is `livereply`
 *   3. a fenced ```json block that is the LAST element of the message and
 *      contains at least one interactive block
 *   4. the entire message text is itself a Live Reply document
 *
 * When a payload is found but fails validation, the message is left as plain
 * text (fail closed) — never partially rendered.
 */
export function extractLiveReply(content: string): LiveReplyExtraction {
  if (typeof content !== 'string' || content.length === 0) {
    return { prose: typeof content === 'string' ? content : '', doc: null };
  }

  // Rule 1 — <livereply> … </livereply>
  const tag = TAG_RE.exec(content);
  if (tag) {
    const candidate = parseCandidate(tag[1]);
    if (candidate) return { prose: stripSpan(content, tag.index, tag[0].length), doc: candidate.doc };
    return { prose: content, doc: null };
  }

  // Rule 2 — ```livereply fenced block
  const fence = LIVE_FENCE_RE.exec(content);
  if (fence) {
    const candidate = parseCandidate(fence[1]);
    if (candidate) return { prose: stripSpan(content, fence.index, fence[0].length), doc: candidate.doc };
    return { prose: content, doc: null };
  }

  // Rule 3 — trailing ```json fenced block carrying an interactive block
  const jsonFence = lastJsonFence(content);
  if (jsonFence) {
    // The fence must be the LAST element of the message.
    const after = content.slice(jsonFence.index + jsonFence.length);
    if (after.trim() === '') {
      const candidate = parseCandidate(jsonFence.inner);
      if (candidate && hasInteractiveBlock(candidate.doc)) {
        return { prose: stripSpan(content, jsonFence.index, jsonFence.length), doc: candidate.doc };
      }
    }
  }

  // Rule 4 — the whole message IS the document
  const trimmed = content.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const candidate = parseCandidate(trimmed);
    if (candidate) return { prose: '', doc: candidate.doc };
  }

  return { prose: content, doc: null };
}

// ─── expression evaluation ───────────────────────────────────────────────────

/**
 * Evaluate one expression node against the current slider bindings.
 *
 * Semantics match the browser prototype and the Android implementation:
 *
 *  - a bare number evaluates to itself
 *  - a bare string resolves from the bindings
 *  - `add` over zero args  -> 0   (reduce seed)
 *  - `mul` over zero args  -> 1   (reduce seed)
 *  - `min`/`max` over zero args -> 0
 *    (the prototype would yield Infinity / -Infinity here; we clamp to 0)
 *  - `div` by zero resolves to 0 — never Infinity, never NaN
 *  - `sub`/`div` are validated to carry exactly two operands, so no operand
 *    is ever silently dropped
 *
 * A string that is not in `bindings` resolves to 0. That is a defensive
 * fallback only: validation rejects undeclared references outright, so a
 * validated document can never reach this path.
 */
export function evalLiveExpr(expr: LiveReplyExpr, bindings: Record<string, number>): number {
  if (typeof expr === 'number') return Number.isFinite(expr) ? expr : 0;

  if (typeof expr === 'string') {
    const value = bindings[expr];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  }

  const args = expr.args.map((arg) => evalLiveExpr(arg, bindings));

  switch (expr.op) {
    case 'add':
      return args.reduce((sum, n) => sum + n, 0);
    case 'sub':
      return args[0] - args[1];
    case 'mul':
      return args.reduce((product, n) => product * n, 1);
    case 'div':
      return args[1] === 0 ? 0 : args[0] / args[1];
    case 'min':
      return args.length === 0 ? 0 : Math.min(...args);
    case 'max':
      return args.length === 0 ? 0 : Math.max(...args);
    default:
      return 0;
  }
}

// ─── number formatting ───────────────────────────────────────────────────────

const GBP_FORMAT = new Intl.NumberFormat('en-GB', {
  style: 'currency',
  currency: 'GBP',
  maximumFractionDigits: 0,
});
const USD_FORMAT = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
});
const INTEGER_FORMAT = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 });

/** Plain number: no grouping, no trailing `.0`, never scientific notation. */
function formatPlainNumber(value: number): string {
  if (!Number.isFinite(value)) return 'Unavailable';
  return value.toLocaleString('en-GB', { useGrouping: false, maximumFractionDigits: 20 });
}

/**
 * Render a number in one of the supported formats.
 * An unknown format degrades to `plain`; a non-finite value renders as the
 * literal string "Unavailable".
 */
export function formatLiveNumber(value: number, format?: string): string {
  if (!Number.isFinite(value)) return 'Unavailable';
  switch (format) {
    case 'gbp':
      return GBP_FORMAT.format(value);
    case 'usd':
      return USD_FORMAT.format(value);
    case 'integer':
      return INTEGER_FORMAT.format(value);
    case 'percent':
      return `${formatPlainNumber(value)}%`;
    case 'plain':
    default:
      return formatPlainNumber(value);
  }
}
