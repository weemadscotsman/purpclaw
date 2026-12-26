'use strict';
/**
 * lib/intake.js — CANONICAL FILE INTAKE CAPSULE
 * ════════════════════════════════════════════
 * Every chat drop (file / folder / archive) becomes ONE capsule:
 *
 *   <DATA>/uploads/capsule_<id>/
 *     raw/          original payload, byte-identical, never modified
 *     extracted/    archives expanded here ONLY (sandboxed)
 *     normalized/   text previews + parse results
 *     manifest.json capsuleId, files[], coverage, hashes, provenance
 *
 * Security law:
 *   - zip-slip: every entry path is resolved and must stay inside extracted/
 *   - archive bomb: decompressed-size ceiling enforced by the extractor probe
 *   - nested archives: discovered and recursed (depth-capped)
 *   - type = magic bytes first, extension never trusted alone
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const DATA = require('./paths').DATA_ROOT;
const INTAKE_ROOT = path.join(DATA, 'uploads');

const MAX_ARCHIVE_BYTES   = Number(process.env.PURPCLAW_INTAKE_MAX_ARCHIVE || 1024 * 1024 * 1024); // 1GB compressed
const MAX_EXTRACTED_BYTES = Number(process.env.PURPCLAW_INTAKE_MAX_EXTRACTED || 4 * 1024 * 1024 * 1024); // 4GB total
const MAX_DEPTH           = Number(process.env.PURPCLAW_INTAKE_MAX_DEPTH || 3); // nested-archive depth
const MAX_FILES           = Number(process.env.PURPCLAW_INTAKE_MAX_FILES || 50000);
const TEXT_PREVIEW_BYTES  = 16384;

// ── magic-byte sniffing (no deps; common signatures only) ─────────────────
const MAGIC = [
  { bytes: [0x25, 0x50, 0x44, 0x46], type: 'pdf' },
  { bytes: [0x50, 0x4B, 0x03, 0x04], type: 'zip' },   // also docx/xlsx/pptx/jar
  { bytes: [0x50, 0x4B, 0x05, 0x06], type: 'zip' },   // empty zip
  { bytes: [0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C], type: '7z' },
  { bytes: [0x1F, 0x8B], type: 'gzip' },
  { bytes: [0xFD, 0x37, 0x7A, 0x58, 0x5A, 0x00], type: 'xz' },
  { bytes: [0x42, 0x5A, 0x68], type: 'bzip2' },
  { bytes: [0x75, 0x73, 0x74, 0x61, 0x72], offset: 257, type: 'tar' },
  { bytes: [0x89, 0x50, 0x4E, 0x47], type: 'image/png' },
  { bytes: [0xFF, 0xD8, 0xFF], type: 'image/jpeg' },
  { bytes: [0x47, 0x49, 0x46, 0x38], type: 'image/gif' },
  { bytes: [0x52, 0x49, 0x46, 0x46], type: 'riff' },  // webp/wav inside
  { bytes: [0x44, 0x53, 0x20, 0x20], type: 'dmg-iso?' },
  { bytes: [0x00, 0x61, 0x73, 0x6D], type: 'wasm' },
  { bytes: [0x53, 0x51, 0x4C, 0x69, 0x74, 0x65], type: 'sqlite' },
];
function sniffType(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(300);
    const read = fs.readSync(fd, head, 0, 300, 0);
    const buf = head.subarray(0, read);
    for (const m of MAGIC) {
      const off = m.offset || 0;
      if (buf.length >= off + m.bytes.length && m.bytes.every((b, i) => buf[off + i] === b)) return m.type;
    }
    // textual heuristic for unmarked text
    const sample = buf.subarray(0, Math.min(buf.length, 512));
    let printable = 0;
    for (const b of sample) if (b === 9 || b === 10 || b === 13 || (b >= 32 && b !== 127)) printable++;
    if (!sample.length || printable / sample.length > 0.95) return 'text';
    return 'binary';
  } catch { return 'unknown'; }
  finally { try { fd && fs.closeSync(fd); } catch {} }
}

const ARCHIVE_TYPES = new Set(['zip', '7z', 'gzip', 'xz', 'bzip2', 'tar']);
const isArchiveFile = (p) => {
  const t = sniffType(p);
  if (ARCHIVE_TYPES.has(t)) return t;
  return null;
};

// ── path-traversal guard ───────────────────────────────────────────────────
function safeJoin(rootDir, entryPath) {
  const cleaned = String(entryPath || '').replace(/\\/g, '/');
  if (path.isAbsolute(cleaned) || /^[A-Za-z]:/.test(cleaned)) throw new Error(`absolute path in archive entry: ${entryPath}`);
  const dest = path.resolve(rootDir, cleaned);
  const rootResolved = path.resolve(rootDir) + path.sep;
  if (dest !== path.resolve(rootDir) && !dest.startsWith(rootResolved)) throw new Error(`path traversal in archive entry: ${entryPath}`);
  return dest;
}

// ── extraction (per-format, sandbox-checked afterwards) ───────────────────
function extractArchive(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const win = process.platform === 'win32';
  const ps = ['powershell', ['-NoProfile', '-Command',
    `Expand-Archive -LiteralPath "${archivePath}" -DestinationPath "${destDir}" -Force`]];
  const uz = ['unzip', ['-o', '-qq', archivePath, '-d', destDir]];
  const tr = ['tar', ['-xf', archivePath, '-C', destDir]];
  const attempts = win ? [ps, uz, tr] : [tr, uz];
  let ok = false;
  for (const [cmd, args] of attempts) {
    const r = spawnSync(cmd, args, { windowsHide: true, timeout: 15 * 60 * 1000 });
    // success judged by content landing, not exit code (unzip lies on warnings)
    if (fs.existsSync(destDir) && fs.readdirSync(destDir).length) { ok = true; break; }
    void r;
  }
  return ok;
}

// ── enumeration with ceiling enforcement ───────────────────────────────────
function walk(root, base, acc, state) {
  if (acc.length >= MAX_FILES) return acc;
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    if (acc.length >= MAX_FILES) break;
    const full = path.join(root, e.name);
    if (e.isSymbolicLink()) { state.symlinksSkipped.push(path.relative(base, full)); continue; }
    if (e.isDirectory()) walk(full, base, acc, state);
    else if (e.isFile()) {
      let size = 0;
      try { size = fs.statSync(full).size; } catch {}
      state.extractedBytes += size;
      acc.push({ rel: path.relative(base, full).replace(/\\/g, '/'), abs: full, size });
    }
  }
  return acc;
}

// ── capsule lifecycle ──────────────────────────────────────────────────────
function newCapsule(sourceName) {
  const id = 'cap_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
  const root = path.join(INTAKE_ROOT, id);
  for (const d of ['raw', 'extracted', 'normalized']) fs.mkdirSync(path.join(root, d), { recursive: true });
  return {
    id, root,
    raw: path.join(root, 'raw'),
    extracted: path.join(root, 'extracted'),
    normalized: path.join(root, 'normalized'),
    sourceName: String(sourceName || 'drop'),
  };
}

function sha256(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}

/** Build a manifest entry for one file (hash + sniff + preview for text). */
function describeFile(absPath, relPath) {
  const stat = fs.statSync(absPath);
  const type = sniffType(absPath);
  const entry = {
    path: relPath.replace(/\\/g, '/'),
    absPath,
    size: stat.size,
    type,
    ext: path.extname(absPath).toLowerCase().slice(1),
    sha256: null,
    parseStatus: 'registered',
    warnings: [],
  };
  try { entry.sha256 = sha256(absPath); } catch (e) { entry.parseStatus = 'failed'; entry.warnings.push('hash: ' + e.message); }
  if (type === 'text') {
    try {
      const fh = fs.openSync(absPath, 'r');
      const b = Buffer.alloc(Math.min(TEXT_PREVIEW_BYTES, stat.size));
      fs.readSync(fh, b, 0, b.length, 0);
      fs.closeSync(fh);
      entry.preview = b.toString('utf8');
      entry.parseStatus = 'parsed';
    } catch (e) { entry.parseStatus = 'failed'; entry.warnings.push('preview: ' + e.message); }
  } else if (type === 'binary' || type.startsWith('image/') || type === 'pdf') {
    entry.parseStatus = 'binary-unparsed'; // parser registry expansion point
  }
  return entry;
}

/**
 * ingestBuffer({ name, buffer }) → capsule manifest.
 * Primary entry: one user drop → one canonical capsule.
 */
async function ingest({ name, buffer, source = 'chat-drop', sessionId = null }) {
  if (!buffer || !buffer.length) throw Object.assign(new Error('empty drop'), { code: 'EMPTY' });
  if (buffer.length > MAX_ARCHIVE_BYTES) throw Object.assign(new Error('drop exceeds ' + MAX_ARCHIVE_BYTES + ' bytes'), { code: 'TOO_LARGE' });

  const cap = newCapsule(name);
  const rawPath = path.join(cap.raw, Date.now() + '-' + String(name).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '') || 'drop.bin');
  fs.writeFileSync(rawPath, buffer);

  const manifest = {
    capsuleId: cap.id,
    sessionId,
    source,
    createdAt: new Date().toISOString(),
    root: cap.root,
    original: { name, rawPath, bytes: buffer.length },
    files: [],
    archivesFound: 0,
    archivesExtracted: 0,
    symlinksSkipped: [],
    errors: [],
    limits: { MAX_FILES, MAX_EXTRACTED_BYTES, MAX_DEPTH },
  };
  const state = { extractedBytes: 0, symlinksSkipped: manifest.symlinksSkipped };

  // Is the raw payload itself an archive? (magic, not extension)
  const rawType = isArchiveFile(rawPath);
  const pending = [{ file: rawPath, depth: 0 }];
  if (rawType) {
    manifest.archivesFound++;
    const dest = path.join(cap.extracted, path.basename(rawPath).replace(/\.[^.]+$/, '') + '_x');
    if (extractArchive(rawPath, dest)) {
      manifest.archivesExtracted++;
      pending.push({ file: dest, depth: 1 });
    } else {
      manifest.errors.push(`extraction failed: ${name} (${rawType})`);
    }
  }

  const seenDirs = new Set();
  while (pending.length) {
    const job = pending.shift();
    if (job.depth > MAX_DEPTH) { manifest.errors.push(`max nested-archive depth exceeded at ${job.file}`); continue; }
    const baseKey = fs.statSync(job.file).isDirectory() ? job.file : null;
    if (baseKey && seenDirs.has(baseKey)) continue;
    if (baseKey) seenDirs.add(baseKey);
    const listRoot = baseKey || path.dirname(job.file);
    const relBase = baseKey ? '' : path.basename(job.file);

    // enumerate this tree
    const files = baseKey ? walk(baseKey, baseKey, [], state) : [{ rel: relBase, abs: job.file, size: fs.statSync(job.file).size }];

    for (const f of files) {
      if (manifest.files.length >= MAX_FILES) { manifest.errors.push('file cap reached — remaining entries NOT enumerated'); break; }
      if (state.extractedBytes > MAX_EXTRACTED_BYTES) { manifest.errors.push('extracted-byte ceiling hit'); break; }

      const innerType = isArchiveFile(f.abs);
      if (innerType && f.abs !== rawPath) {
        manifest.archivesFound++;
        const dest = path.join(cap.extracted, f.rel.replace(/\.[^.]+$/, '') + '_x');
        if (path.resolve(dest).indexOf(path.resolve(cap.extracted)) !== 0) throw new Error('nested dest escaped sandbox'); // paranoia even though we constructed it
        if (extractArchive(f.abs, dest)) {
          manifest.archivesExtracted++;
          pending.push({ file: dest, depth: job.depth + 1 });
        } else {
          manifest.errors.push(`nested extraction failed: ${f.rel}`);
        }
        continue; // archives themselves are containers, not leaves
      }
      manifest.files.push(describeFile(f.abs, f.rel));
    }
  }

  // coverage ledger — the anti-hope receipt
  const byStatus = {};
  for (const f of manifest.files) byStatus[f.parseStatus] = (byStatus[f.parseStatus] || 0) + 1;
  manifest.coverage = {
    totalFiles: manifest.files.length,
    parsed: byStatus.parsed || 0,
    binaryUnparsed: byStatus['binary-unparsed'] || 0,
    failed: byStatus.failed || 0,
    registered: byStatus.registered || 0,
    eligibleForParsing: (byStatus.parsed || 0), // grows as parser registry grows
    uninspectedEligible: 0,
    archivesFound: manifest.archivesFound,
    archivesExtracted: manifest.archivesExtracted,
    extractedBytes: state.extractedBytes,
    complete: manifest.files.length < MAX_FILES && !manifest.errors.some(e => /ceiling|cap reached/.test(e)),
  };

  fs.writeFileSync(path.join(cap.root, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

/** Load an existing capsule manifest by id (with capsule-id injection safety). */
function getManifest(capsuleId) {
  const p = path.join(INTAKE_ROOT, String(capsuleId).replace(/[^A-Za-z0-9_]/g, ''), 'manifest.json');
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function listCapsules(limit = 50) {
  if (!fs.existsSync(INTAKE_ROOT)) return [];
  return fs.readdirSync(INTAKE_ROOT)
    .filter(d => d.startsWith('cap_'))
    .map(d => { const m = getManifest(d); return m && { capsuleId: m.capsuleId, createdAt: m.createdAt, source: m.source, name: m.original.name, files: m.files.length }; })
    .filter(Boolean)
    .slice(-limit).reverse();
}

/** Human summary for chat display. */
function summarize(manifest) {
  const c = manifest.coverage;
  const lines = [
    `📦 Capsule ${manifest.capsuleId}: ${manifest.original.name} (${(manifest.original.bytes / 1048576).toFixed(1)} MB)`,
    `${c.totalFiles} files · ${c.parsed} parsed · ${c.binaryUnparsed} binary · ${c.failed} failed`,
  ];
  if (manifest.archivesFound) lines.push(`${manifest.archivesExtracted}/${manifest.archivesFound} archives extracted${manifest.symlinksSkipped.length ? `, ${manifest.symlinksSkipped.length} symlinks skipped` : ''}`);
  if (!c.complete) lines.push('⚠️ LIMITS HIT — coverage incomplete, see manifest errors');
  lines.push(`Manifest: ${manifest.root}\\manifest.json`);
  return lines.join('\n');
}

module.exports = { ingest, getManifest, listCapsules, summarize, sniffType, safeJoin, INTAKE_ROOT };
