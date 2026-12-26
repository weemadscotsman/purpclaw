'use strict';
/**
 * blast-radius-core — importable core of agent_work/blast_radius_helper.js
 *
 * Enumerates files impacted by changes to `targetPatterns` (regex or glob-ish
 * strings) using the omnicode SQLite index (~/.omnicode/<hash>.db) via the
 * built-in node:sqlite module (same engine as the PurpClaw core).
 * Returns dependents (importers + callers), capped at 20.
 *
 * The CLI helper (agent_work/blast_radius_helper.js) delegates here.
 */

const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { DatabaseSync } = require('node:sqlite');

const MAX_DEPENDENTS = 20;

function resolveDbPath(repoPath) {
  if (!repoPath) return null;
  let resolved = path.resolve(repoPath);
  if (/^[a-z]:/i.test(resolved)) {
    resolved = resolved[0].toUpperCase() + resolved.slice(1);
  }
  const hash = crypto.createHash('sha256').update(resolved).digest('hex').substring(0, 12);
  return path.join(os.homedir(), '.omnicode', hash + '.db');
}

function compilePatterns(targetPatterns) {
  return (targetPatterns || []).map(p => {
    const match = p.match(/^\/(.*)\/([a-z]*)$/i);
    if (match) {
      try {
        return new RegExp(match[1], match[2]);
      } catch (e) { /* fall through to literal */ }
    }
    const escaped = p.replace(/[.+^^${}();||[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(escaped, 'i');
  });
}

/**
 * @param {string} repoPath absolute repo root
 * @param {string[]} targetPatterns regex "/.../flags" or wildcard strings
 * @returns {string[]} relative paths of dependent files (max 20)
 */
function getBlastRadius(repoPath, targetPatterns) {
  if (!repoPath || !targetPatterns || targetPatterns.length === 0) return [];
  let resolved = path.resolve(repoPath);
  if (/^[a-z]:/i.test(resolved)) {
    resolved = resolved[0].toUpperCase() + resolved.slice(1);
  }
  const dbPath = resolveDbPath(repoPath);
  if (!dbPath || !fs.existsSync(dbPath)) return [];

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const files = db.prepare('SELECT id, path FROM files').all();

    const regexes = compilePatterns(targetPatterns);
    const matchedFiles = files.filter(f => {
      const relPath = path.relative(resolved, f.path).replace(/\\/g, '/');
      const name = path.basename(f.path);
      return regexes.some(rx => rx.test(relPath) || rx.test(name));
    });
    if (matchedFiles.length === 0) return [];

    const matchedFileIds = matchedFiles.map(f => f.id);
    const matchedPaths = new Set(matchedFiles.map(f => f.path));

    const placeholders = matchedFileIds.map(() => '?').join(',');
    const importQuery = 'SELECT DISTINCT f.path FROM files f JOIN imports i ON f.id = i.from_file_id WHERE i.to_file_id IN (' + placeholders + ')';
    const importedBy = db.prepare(importQuery).all(...matchedFileIds).map(r => r.path);

    const callQuery = 'SELECT DISTINCT f_caller.path FROM files f_caller JOIN symbols s_caller ON f_caller.id = s_caller.file_id JOIN edges e ON s_caller.id = e.from_symbol JOIN symbols s_target ON e.to_symbol = s_target.id WHERE s_target.file_id IN (' + placeholders + ')';
    const calledBy = db.prepare(callQuery).all(...matchedFileIds).map(r => r.path);

    const dependents = new Set();
    for (const p of [...importedBy, ...calledBy]) {
      if (!matchedPaths.has(p)) dependents.add(p);
    }

    return Array.from(dependents)
      .map(p => path.relative(resolved, p).replace(/\\/g, '/'))
      .slice(0, MAX_DEPENDENTS);
  } finally {
    db.close();
  }
}

module.exports = { getBlastRadius, resolveDbPath, compilePatterns, MAX_DEPENDENTS };
