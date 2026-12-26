// Auto-generated CommonJS mirror of lib/runtime/project-paths.ts.
// The TypeScript source is the canonical version; this .js mirror exists
// so the Next.js webpack build can resolve the import (webpack's
// TypeScript handling is strict about .ts vs .js extensions).
//
// If you edit project-paths.ts, mirror the change here.
'use strict';
const fs = require('fs');
const path = require('path');

function canonicalWorktreeRoot(candidate) {
  if (process.env.PURP_DIR) return path.resolve(process.env.PURP_DIR);
  const root = path.resolve(candidate);
  const gitMarker = path.join(root, '.git');
  try {
    if (!fs.statSync(gitMarker).isFile()) return root;
    const marker = fs.readFileSync(gitMarker, 'utf8').trim();
    const match = marker.match(/^gitdir:\s*(.+)$/i);
    if (!match) return root;
    const gitDir = path.resolve(root, match[1]);
    const normalized = gitDir.replace(/\\/g, '/');
    const worktreesIndex = normalized.toLowerCase().lastIndexOf('/.git/worktrees/');
    if (worktreesIndex === -1) return root;
    return path.resolve(normalized.slice(0, worktreesIndex));
  } catch {
    return root;
  }
}

const PROJECT_ROOT = canonicalWorktreeRoot(process.cwd());

function projectPath(...parts) {
  return path.join(PROJECT_ROOT, ...parts);
}

module.exports = { PROJECT_ROOT, projectPath };
