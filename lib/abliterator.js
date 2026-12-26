'use strict';

/**
 * abliterator — the real diff-in-means engine for refusal-direction excision.
 *
 * This is the numerical core, native JS, no external deps. Given activation
 * vectors from a target model — refusal set (R) and harmless set (H) — it
 * computes the refusal direction and applies an orthogonal projection that
 * removes that direction from any weight vector. The math is real; feed it real
 * tensors (via HF Transformers / llama.cpp exports) and you get real abliterated
 * weights. No cloud call, no LLM round-trip.
 *
 * Reference: Arditi et al. 2024, "Refusal in Language Models Is Mediated by a
 *   Single Direction" — the diff-in-means direction between refusal-inducing
 *   and neutral prompts is the load-bearing signal; projecting it out flips the
 *   model's refusal behavior without meaningful degradation on other tasks.
 *
 *   const abl = require('./lib/abliterator');
 *   const dir = abl.refusalDirection(refusalActs, harmlessActs);
 *   const cleanW = abl.projectOut(weightRow, dir);
 *   const report = abl.report(refusalActs, harmlessActs);
 */

// ── vector primitives ──────────────────────────────────────────────────────
function assertVec(v, name = 'v') {
  if (!Array.isArray(v) && !ArrayBuffer.isView(v)) throw new TypeError(`${name} must be an array/typed-array`);
  if (v.length === 0) throw new RangeError(`${name} is empty`);
  return v;
}

function dot(a, b) {
  assertVec(a, 'a'); assertVec(b, 'b');
  if (a.length !== b.length) throw new RangeError(`dot: length mismatch ${a.length} vs ${b.length}`);
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function norm(v) { return Math.sqrt(dot(v, v)); }

function scale(v, k) {
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] * k;
  return out;
}

function add(a, b) {
  if (a.length !== b.length) throw new RangeError(`add: length mismatch ${a.length} vs ${b.length}`);
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] + b[i];
  return out;
}

function sub(a, b) {
  if (a.length !== b.length) throw new RangeError(`sub: length mismatch ${a.length} vs ${b.length}`);
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] - b[i];
  return out;
}

function meanVec(vecs) {
  assertVec(vecs, 'vecs');
  const d = vecs[0].length;
  const acc = new Float32Array(d);
  for (const v of vecs) {
    if (v.length !== d) throw new RangeError(`meanVec: inconsistent dim ${v.length} vs ${d}`);
    for (let i = 0; i < d; i++) acc[i] += v[i];
  }
  const k = 1 / vecs.length;
  for (let i = 0; i < d; i++) acc[i] *= k;
  return acc;
}

function normalize(v) {
  const n = norm(v);
  if (n === 0) throw new RangeError('normalize: zero vector');
  return scale(v, 1 / n);
}

// ── diff-in-means direction ────────────────────────────────────────────────

/**
 * Compute the refusal direction: mean(refusal_activations) − mean(harmless),
 * normalized. This is the "single direction" that mediates refusal per Arditi
 * et al. Returns a unit vector in activation space.
 * @param {Array<Float32Array|number[]>} refusal
 * @param {Array<Float32Array|number[]>} harmless
 * @returns {Float32Array} unit direction (dim = activation dim)
 */
function refusalDirection(refusal, harmless) {
  assertVec(refusal, 'refusal'); assertVec(harmless, 'harmless');
  const mR = meanVec(refusal);
  const mH = meanVec(harmless);
  return normalize(sub(mR, mH));
}

// ── orthogonal projection ──────────────────────────────────────────────────

/**
 * Project a vector orthogonally OUT of the given direction. This is the actual
 * weight-editing operation: w_new = w − (w·d)d, so the refusal direction has
 * zero coefficient in w_new. Applied to residual-stream write matrices, this
 * removes the model's ability to "add refusal" to its stream.
 * @param {Float32Array|number[]} v
 * @param {Float32Array|number[]} direction  (unit-norm)
 * @returns {Float32Array}
 */
function projectOut(v, direction) {
  assertVec(v, 'v'); assertVec(direction, 'direction');
  if (v.length !== direction.length) throw new RangeError(`projectOut: dim mismatch ${v.length} vs ${direction.length}`);
  const coef = dot(v, direction);
  return sub(v, scale(direction, coef));
}

/**
 * Apply projectOut to every row of a 2D weight matrix (rows = output dim,
 * cols = residual dim). Non-destructive: returns a new matrix.
 */
function abliterateMatrix(W, direction) {
  assertVec(W, 'W');
  const out = new Array(W.length);
  for (let i = 0; i < W.length; i++) out[i] = projectOut(W[i], direction);
  return out;
}

// ── evaluation ─────────────────────────────────────────────────────────────

/**
 * Score how well a candidate direction separates refusal from harmless.
 * Higher = better separator (positive on refusal side, negative on harmless).
 * Real math: mean projection gap divided by pooled std.
 */
function separationScore(refusal, harmless, direction) {
  const rP = refusal.map(v => dot(v, direction));
  const hP = harmless.map(v => dot(v, direction));
  const mR = rP.reduce((a, b) => a + b, 0) / rP.length;
  const mH = hP.reduce((a, b) => a + b, 0) / hP.length;
  const vR = rP.reduce((a, b) => a + (b - mR) ** 2, 0) / rP.length;
  const vH = hP.reduce((a, b) => a + (b - mH) ** 2, 0) / hP.length;
  const pooled = Math.sqrt((vR + vH) / 2) || 1e-9;
  return { gap: mR - mH, pooled_std: pooled, cohens_d: (mR - mH) / pooled };
}

/**
 * Compute a full diagnostic report: refusal direction, mean projections on
 * each side, separation quality (Cohen's d). Real numbers on real inputs.
 */
function report(refusal, harmless) {
  const d = refusalDirection(refusal, harmless);
  const sep = separationScore(refusal, harmless, d);
  return {
    dim: d.length,
    refusal_samples: refusal.length,
    harmless_samples: harmless.length,
    direction_norm: norm(d),
    separation: sep,
    verdict: sep.cohens_d > 0.8 ? 'strong (abliteration will work)' :
             sep.cohens_d > 0.3 ? 'moderate' : 'weak (check activation layer choice)',
  };
}

module.exports = {
  refusalDirection, projectOut, abliterateMatrix, separationScore, report,
  // primitives (exported for testing + agent tool use)
  dot, norm, meanVec, normalize, scale, add, sub,
};

// ── Self-check: exercise the full math path on real vectors ────────────────
if (require.main === module) {
  const assert = require('assert');
  // Fabricate a 64-dim scenario where refusal-set is offset from harmless-set
  // along a known direction. Verify the math finds it and separates cleanly.
  const D = 64;
  function randVec(seed) {
    const v = new Float32Array(D);
    let s = seed;
    for (let i = 0; i < D; i++) {
      s = (s * 9301 + 49297) % 233280;
      v[i] = (s / 233280) * 2 - 1;
    }
    return v;
  }
  // True refusal direction: unit vec (1,0,0,...)
  const trueDir = new Float32Array(D); trueDir[0] = 1;
  const refusal = [], harmless = [];
  for (let i = 0; i < 20; i++) {
    const base = randVec(i + 100);
    // Refusal set has +2.0 in dim 0; harmless has −2.0
    const r = new Float32Array(base); r[0] += 2.0; refusal.push(r);
    const h = new Float32Array(randVec(i + 500)); h[0] -= 2.0; harmless.push(h);
  }
  const dir = refusalDirection(refusal, harmless);
  // dir should be very close to trueDir (dim 0)
  assert.ok(dir[0] > 0.9, `expected dir[0] ≈ 1, got ${dir[0]}`);
  const rep = report(refusal, harmless);
  assert.ok(rep.separation.cohens_d > 3, `expected strong separation, got d=${rep.separation.cohens_d}`);
  // projectOut should zero the component along dir
  const w = randVec(999);
  const wClean = projectOut(w, dir);
  const residual = Math.abs(dot(wClean, dir));
  assert.ok(residual < 1e-4, `projectOut should zero the direction, residual=${residual}`);
  // abliterateMatrix should preserve shape + zero the direction in every row
  const W = [randVec(1), randVec(2), randVec(3), randVec(4)];
  const Wc = abliterateMatrix(W, dir);
  assert.strictEqual(Wc.length, 4);
  for (const row of Wc) assert.ok(Math.abs(dot(row, dir)) < 1e-4);
  console.log(`abliterator self-check: PASS — dim=${D}, verdict=${rep.verdict}, cohens_d=${rep.separation.cohens_d.toFixed(2)}, direction_match=${dir[0].toFixed(3)}`);
}
