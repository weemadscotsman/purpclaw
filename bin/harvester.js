#!/usr/bin/env node
'use strict';
/**
 * bin/harvester.js — Data Harvester CLI entry point.
 *
 * Usage:
 *   node bin/harvester.js scan <path> [--depth=N]
 *   node bin/harvester.js status
 *   node bin/harvester.js search <query>
 *   node bin/harvester.js ledger [--lines=N]
 *
 * Also wired as:  purpclaw harvester scan <path> [--depth=N]
 */
const fs   = require('fs');
const path = require('path');

const PURP_DIR = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(PURP_DIR, '.purpclaw', 'harvester-manifest.json');
const LEDGER_FILE   = path.join(PURP_DIR, 'agent_work', 'harvest-ledger.jsonl');
const INDEX_FILE    = path.join(PURP_DIR, 'agent_work', 'harvest-index.json');

// ── Inline pipeline runners (no subprocess needed) ──────────────────────────

async function runPipeline(targetPath, opts = {}) {
  const { depth = 15 } = opts;

  // ─ Stage 1: crawl ──────────────────────────────────────────────────────
  const { scanDirectory, classifyFile } = require(path.join(PURP_DIR, 'lib', 'harvest', 'crawler'));
  const manifest   = loadManifest();
  const seen      = manifest.scanned;
  const startTime = Date.now();

  process.stderr.write(`[harvester] stage 1/4: crawling ${targetPath} ...\n`);
  const { files, errors: crawlErrors } = scanDirectory(targetPath);

  let newFiles = 0;
  const batch  = [];
  for (const f of files) {
    const prev = seen[f.path];
    if (prev && prev === f.hash) continue; // unchanged
    seen[f.path] = f.hash;
    f.category   = classifyFile(f);
    batch.push(f);
    newFiles++;
  }

  // Save manifest
  manifest.runs.push({ at: new Date().toISOString(), path: targetPath, new: newFiles, skip: files.length - newFiles });
  saveManifest(manifest);

  process.stderr.write(`[harvester]   found ${files.length} files, ${newFiles} new\n`);

  // ─ Stage 2: extract ─────────────────────────────────────────────────────
  process.stderr.write(`[harvester] stage 2/4: extracting content from ${batch.length} files ...\n`);
  const { processBatch } = require(path.join(PURP_DIR, 'scripts', 'harvester', 'extract'));
  const { results, errors: extractErrors } = await processBatch(batch);
  const okResults = results.filter(r => r.ok);
  process.stderr.write(`[harvester]   extracted ${okResults.length}/${batch.length} files\n`);

  // ─ Stage 3: index ────────────────────────────────────────────────────────
  process.stderr.write(`[harvester] stage 3/4: indexing ${okResults.length} records ...\n`);
  const { indexBatch } = require(path.join(PURP_DIR, 'scripts', 'harvester', 'index'));
  const { indexed, failed } = await indexBatch(okResults, { useVector: false }); // FAISS sidecar may be unavailable
  process.stderr.write(`[harvester]   indexed=${indexed} failed=${failed.length}\n`);

  // ─ Stage 4: done ────────────────────────────────────────────────────────
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  process.stderr.write(`[harvester] done in ${elapsed}s\n`);

  return {
    scanned:   files.length,
    newFiles,
    extracted: okResults.length,
    indexed,
    failedIndexing: failed.length,
    crawlErrors:  crawlErrors.length,
    extractErrors: extractErrors.length,
    elapsed,
  };
}

function getStatus() {
  let manifest = { scanned: {}, runs: [] };
  try { if (fs.existsSync(MANIFEST_PATH)) manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')); } catch {}

  let index = { files: [], categories: {}, totalSize: 0, updatedAt: null };
  try { if (fs.existsSync(INDEX_FILE)) index = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')); } catch {}

  let ledgerLines = 0;
  try { if (fs.existsSync(LEDGER_FILE)) ledgerLines = fs.readFileSync(LEDGER_FILE, 'utf8').split('\n').filter(Boolean).length; } catch {}

  return {
    manifestPaths:   Object.keys(manifest.scanned || {}).length,
    totalRuns:      (manifest.runs || []).length,
    lastRun:        manifest.runs?.slice(-1)[0] || null,
    indexedFiles:   index.files?.length || 0,
    categories:     index.categories || {},
    totalSize:      index.totalSize || 0,
    indexUpdatedAt: index.updatedAt || null,
    ledgerEntries:  ledgerLines,
  };
}

function loadManifest() {
  try { if (fs.existsSync(MANIFEST_PATH)) return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')); } catch {}
  return { scanned: {}, runs: [] };
}

function saveManifest(m) {
  const dir = path.dirname(MANIFEST_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(m, null, 2));
}

// ── CLI dispatch ─────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const sub  = (args[0] || '').toLowerCase();

if (sub === 'scan') {
  const targetPath = args[1];
  if (!targetPath) {
    console.error('Usage: harvester scan <path> [--depth=N]');
    process.exit(1);
  }
  const depthIdx = args.indexOf('--depth=');
  const depth    = depthIdx >= 0 ? parseInt(args[depthIdx].split('=')[1], 10) : 15;

  console.log(`[harvester] scanning ${targetPath}`);
  runPipeline(targetPath, { depth }).then(r => {
    console.log(JSON.stringify({ ok: true, ...r }, null, 2));
  }).catch(e => {
    console.error('[harvester ERROR]', e.message);
    process.exit(1);
  });

} else if (sub === 'status') {
  const s = getStatus();
  console.log(JSON.stringify({ ok: true, ...s }, null, 2));

} else if (sub === 'search') {
  const query = args.slice(1).join(' ');
  if (!query) {
    console.error('Usage: harvester search <query>');
    process.exit(1);
  }
  const { searchIndex } = require(path.join(PURP_DIR, 'lib', 'harvest', 'indexer'));
  const r = searchIndex(query);
  console.log(JSON.stringify({ ok: true, ...r }, null, 2));

} else if (sub === 'ledger') {
  const linesIdx = args.indexOf('--lines=');
  const maxLines = linesIdx >= 0 ? parseInt(args[linesIdx].split('=')[1], 10) : 20;
  if (!fs.existsSync(LEDGER_FILE)) {
    console.log(JSON.stringify({ ok: true, entries: [], total: 0 }));
    process.exit(0);
  }
  const all = fs.readFileSync(LEDGER_FILE, 'utf8').split('\n').filter(Boolean);
  const entries = all.slice(-maxLines).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  console.log(JSON.stringify({ ok: true, entries, total: all.length, showing: entries.length }));

} else {
  console.log(`Data Harvester CLI — PURPCLAW
Usage:
  harvester scan <path>        Crawl, extract, and index files
  harvester status             Show index + manifest stats
  harvester search <query>     Search harvested files by path/category
  harvester ledger [--lines=N]  Show recent ledger entries
`);
  process.exit(0);
}
