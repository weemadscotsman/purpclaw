'use strict';
/**
 * lib/upload.js — stream a file (or a whole project as a .zip) into PurpClaw.
 *
 * The chat box could only attach text files up to 64KB, inlined as JSON. A zip
 * or a real project never fit. This streams the raw request body straight to
 * disk (never buffering it in memory or JSON-parsing it), so uploads are bound
 * by disk, not by heap — with a 1GB ceiling. A .zip is expanded so PurpClaw can
 * read the whole tree with its normal file tools; the upload just puts the
 * bytes where those tools can reach them.
 *
 * Contract:
 *   POST /api/upload   body = raw file bytes
 *                      header x-filename: <original name> (or ?name=)
 *   → { ok, kind:'file'|'project', name, path, bytes, dir?, fileCount?, files? }
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DATA = require('./paths').DATA_ROOT;
const UPLOAD_DIR = path.join(DATA, 'uploads');
const MAX_BYTES = Number(process.env.PURPCLAW_UPLOAD_MAX || 1024 * 1024 * 1024); // 1GB

// Keep a filename to its basename and strip anything that could escape the
// upload dir. A stray path separator in x-filename is the whole attack surface.
function safeName(raw) {
  const base = path.basename(String(raw || '').trim().replace(/\\/g, '/'));
  const clean = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return clean || 'upload.bin';
}

function stamp() {
  // No Date.now() ban here (runtime, not a workflow), but keep it filesystem-safe.
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/** Stream req → dest, enforcing the byte ceiling. Resolves { bytes }. */
function streamToFile(req, dest, declaredLength) {
  return new Promise((resolve, reject) => {
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BYTES) {
      return reject(Object.assign(new Error('file exceeds ' + MAX_BYTES + ' byte limit'), { code: 'TOO_LARGE' }));
    }
    let bytes = 0;
    let aborted = false;
    const out = fs.createWriteStream(dest);
    const fail = (err) => {
      if (aborted) return;
      aborted = true;
      out.destroy();
      fs.rm(dest, { force: true }, () => reject(err));
    };
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) {
        req.destroy();
        fail(Object.assign(new Error('file exceeds ' + MAX_BYTES + ' byte limit'), { code: 'TOO_LARGE' }));
      }
    });
    req.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => { if (!aborted) resolve({ bytes }); });
    req.pipe(out);
  });
}

/**
 * Expand a .zip into a sibling folder so the whole project is readable. Tries
 * Windows/macOS bsdtar first (ships in-box and reads zip), falls back to the
 * `unzip` CLI. Returns { dir, files } or null if this isn't a zip / extraction
 * failed — a failed expand still leaves the raw .zip on disk, so nothing is lost.
 */
function maybeExtract(zipPath) {
  if (!/\.zip$/i.test(zipPath)) return null;
  const dir = zipPath.replace(/\.zip$/i, '') + '-extracted';
  fs.mkdirSync(dir, { recursive: true });

  // Extractor choice is platform-driven, and success is judged by files
  // landing on disk — NOT by exit code. GNU tar on Windows reads a drive
  // letter as an rsh host ("Cannot connect to E:"), and `unzip` exits 1 on a
  // mere backslash-separator warning even when it extracted fine. PowerShell
  // Expand-Archive is the dependable Windows path; unzip/tar cover POSIX.
  const ps = ['powershell', ['-NoProfile', '-Command',
    'Expand-Archive -Path "' + zipPath + '" -DestinationPath "' + dir + '" -Force']];
  const uz = ['unzip', ['-o', '-qq', zipPath, '-d', dir]];
  const tr = ['tar', ['-xf', zipPath, '-C', dir]];
  const attempts = process.platform === 'win32' ? [ps, uz] : [uz, tr];

  for (const [cmd, args] of attempts) {
    spawnSync(cmd, args, { windowsHide: true });
    const files = listFiles(dir, dir).slice(0, 5000);
    if (files.length) return { dir, files, fileCount: files.length };
  }
  // ponytail: no zip-slip hardening — local single-user tool, isolated dir.
  // Add per-entry path checks if uploads ever come from untrusted callers.
  return null;
}

function listFiles(root, base, acc = []) {
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    if (acc.length >= 5000) break;
    const full = path.join(root, e.name);
    if (e.isDirectory()) listFiles(full, base, acc);
    else acc.push(path.relative(base, full).replace(/\\/g, '/'));
  }
  return acc;
}

async function handle(req, res) {
  const send = (status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(obj, null, 2));
  };
  try {
    // CANONICAL INTAKE PATH — every drop becomes an intake capsule with a
    // manifest + coverage receipt. The legacy flat-upload behaviour is kept
    // only as an escape hatch via ?legacy=1.
    const url0 = require('url').parse(req.url, true);
    if (!url0.query.legacy) {
      const chunks = [];
      let bytes = 0;
      const tooBig = () => Object.assign(new Error('drop exceeds intake limit'), { code: 'TOO_LARGE' });
      const ok = await new Promise((resolve, reject) => {
        req.on('data', c => { bytes += c.length; if (bytes > require('./intake').MAX_ARCHIVE_BYTES * 4) { req.destroy(); reject(tooBig()); } else chunks.push(c); });
        req.on('error', reject);
        req.on('end', () => resolve(Buffer.concat(chunks)));
      }).catch(e => { throw e; });
      const name = safeName(req.headers['x-filename'] || url0.query.name || 'drop.bin');
      const manifest = await require('./intake').ingest({
        name,
        buffer: ok,
        source: String(url0.query.source || 'chat-drop'),
        sessionId: url0.query.sessionId || null,
      });
      return send(200, {
        ok: true,
        kind: manifest.archivesExtracted > 0 ? 'capsule-project' : 'capsule-file',
        capsuleId: manifest.capsuleId,
        name: manifest.original.name,
        path: manifest.original.rawPath,
        root: manifest.root,
        manifestPath: path.join(manifest.root, 'manifest.json'),
        fileCount: manifest.files.length,
        files: manifest.files.slice(0, 200).map(f => f.path),
        coverage: manifest.coverage,
        summary: require('./intake').summarize(manifest),
        errors: manifest.errors,
      });
    }

    const url = require('url').parse(req.url, true);
    const name = safeName(req.headers['x-filename'] || url.query.name || 'upload.bin');
    const declared = Number(req.headers['content-length']);
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const dest = path.join(UPLOAD_DIR, stamp() + '-' + name);

    const { bytes } = await streamToFile(req, dest, declared);
    if (bytes === 0) { fs.rm(dest, { force: true }, () => {}); return send(400, { ok: false, error: 'empty upload' }); }

    const extracted = maybeExtract(dest);
    if (extracted) {
      return send(200, {
        ok: true, kind: 'project', name, path: dest, bytes,
        dir: extracted.dir, fileCount: extracted.fileCount, files: extracted.files.slice(0, 200),
        note: extracted.fileCount + ' files extracted; PurpClaw can read them under dir',
      });
    }
    return send(200, { ok: true, kind: 'file', name, path: dest, bytes });
  } catch (err) {
    const code = err && err.code === 'TOO_LARGE' ? 413 : 500;
    return send(code, { ok: false, error: err && err.message ? err.message : String(err) });
  }
}

module.exports = { handle, MAX_BYTES, UPLOAD_DIR, safeName };
