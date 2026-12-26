'use strict';
// Minimal debug harness — inline MockPool
const fs   = require('fs');
const os   = require('os');
const path = require('path');

const PROJ = 'E:/god folder/02_ACTIVE_PROJECTS/PURPCLAW';
const CURATOR_PATH = PROJ + '/lib/curator.js';

class MockPool {
  constructor() { this.files = {}; this.dirs = new Set(); }

  existsSync(p)     { return this.dirs.has(p) || p in this.files; }
  readFileSync(p)   { if (!(p in this.files)) { const e = new Error('ENOENT'); e.code='ENOENT'; throw e; } return this.files[p]; }
  writeFileSync(p, d) { this.files[p] = d; }
  renameSync(s, d)  { if (s in this.files) { this.files[d] = this.files[s]; delete this.files[s]; } if (this.dirs.has(s)) { this.dirs.add(d); this.dirs.delete(s); } }
  mkdirSync(p)      { this.dirs.add(p); }
  rmdirSync(p)      { this.dirs.delete(p); }
  unlinkSync(p)     { delete this.files[p]; }
  readdirSync(p)    {
    const pre = p.endsWith(path.sep) ? p : p + path.sep;
    const s = new Set();
    for (const f of Object.keys(this.files)) { if (f.startsWith(pre)) { const r = f.slice(pre.length); if (r && !r.includes(path.sep)) s.add(r); } }
    for (const d of this.dirs) { if (d.startsWith(pre) && d !== p) { const r = d.slice(pre.length); if (r && !r.includes(path.sep)) s.add(r); } }
    return [...s];
  }
  statSync(p)       { if (this.dirs.has(p)) return { isDirectory: () => true, isFile: () => false }; if (p in this.files) return { isDirectory: () => false, isFile: () => true }; const e = new Error('ENOENT'); e.code='ENOENT'; throw e; }
  openSync()        { return 99; }
  closeSync()       {}
  copyFileSync(s, d){ this.files[d] = s in this.files ? this.files[s] : ''; }

  install() {
    const pool = this;
    const cache = require.cache;
    const orig = cache[require.resolve('fs')];
    const fake = {
      existsSync:    (p) => pool.existsSync(p),
      readFileSync:  (p, e) => pool.readFileSync(p, e),
      writeFileSync: (p, d) => pool.writeFileSync(p, d),
      renameSync:    (s, d) => pool.renameSync(s, d),
      mkdirSync:     (p, o) => pool.mkdirSync(p),
      rmdirSync:     (p)    => pool.rmdirSync(p),
      unlinkSync:    (p)     => pool.unlinkSync(p),
      readdirSync:   (p)     => pool.readdirSync(p),
      statSync:      (p)     => pool.statSync(p),
      openSync:      (p, m)  => pool.openSync(p, m),
      closeSync:     (fd)    => pool.closeSync(fd),
      copyFileSync:  (s, d)  => pool.copyFileSync(s, d),
    };
    cache[require.resolve('fs')] = { id: 'fs', filename: 'fs', loaded: true, exports: fake };
    return () => { cache[require.resolve('fs')] = orig; };
  }

  mkdir(p)  { this.dirs.add(p); }
  writeFile(p, d) { this.files[p] = d; }
  exists(p) { return this.dirs.has(p) || p in this.files; }
}

function skillsBase() { return path.join(os.homedir(), '.purpclaw', 'skills'); }

function loadCurator(pool) {
  const undo = pool.install();
  delete require.cache[CURATOR_PATH];
  for (const k of Object.keys(require.cache)) { if (k.includes('purpclaw') || k.includes('curator')) delete require.cache[k]; }
  let c;
  try { c = require(CURATOR_PATH); }
  finally { undo(); }
  return c;
}

function makeSkillDir(pool, name) {
  const dir = path.join(skillsBase(), name);
  pool.mkdir(dir);
  pool.writeFile(path.join(dir, 'SKILL.md'), '---\nname: ' + name + '\n---\n# ' + name + '\n');
  return dir;
}

// ── DEBUG TESTS ──────────────────────────────────────────────────────────────

console.log('\n=== DEBUG: plan protected builtin ===');

const pool1 = new MockPool();
pool1.mkdir(PROJ + '/docs');
pool1.writeFile(PROJ + '/docs/COMPANION_EVENT_MAP.md', '#');
pool1.mkdir(skillsBase());
pool1.mkdir(skillsBase() + '/.archive');
pool1.mkdir(skillsBase() + '/.hub');
makeSkillDir(pool1, 'plan');

const c1 = loadCurator(pool1);
console.log('plan getState (should be pending_review):', c1.getState('plan'));
console.log('isProtectedBuiltin("plan"):', c1.isProtectedBuiltin('plan'));

const rApprove = c1.approve('plan');
console.log('approve("plan") result:', JSON.stringify(rApprove));
console.log('plan getState after approve:', c1.getState('plan'));

const rQ = c1.quarantine('plan');
console.log('quarantine("plan") result:', JSON.stringify(rQ));
console.log('plan getState after quarantine:', c1.getState('plan'));

console.log('\n=== DEBUG: reject -> approve via review() ===');

const pool2 = new MockPool();
pool2.mkdir(PROJ + '/docs');
pool2.writeFile(PROJ + '/docs/COMPANION_EVENT_MAP.md', '#');
pool2.mkdir(skillsBase());
pool2.mkdir(skillsBase() + '/.archive');
pool2.mkdir(skillsBase() + '/.hub');
makeSkillDir(pool2, 'state-test');

const c2 = loadCurator(pool2);
console.log('initial state:', c2.getState('state-test'));

c2.approve('state-test');
console.log('after approve:', c2.getState('state-test'));

c2.reject('state-test');
console.log('after reject:', c2.getState('state-test'));

const rReview = c2.review('state-test', 'approve');
console.log('review(approve) result:', JSON.stringify(rReview));
console.log('state after review:', c2.getState('state-test'));

console.log('\n=== DEBUG: STATE_TRANSITIONS check ===');
const c3 = loadCurator(pool2); // reuse pool2
console.log('STATES:', JSON.stringify(c3.STATES));
console.log('PENDING_REVIEW transitions:', c3.STATES.PENDING_REVIEW, '->', '[APPROVED, QUARANTINED, REJECTED]');
console.log('APPROVED transitions:', c3.STATES.APPROVED, '->', '[QUARANTINED, ARCHIVED, REJECTED]');
console.log('REJECTED transitions:', c3.STATES.REJECTED, '->', '[PENDING_REVIEW]');

console.log('\ndone');
