'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');

const poolDir = path.join(os.tmpdir(), 'purpclaw-test-diag-' + process.pid);
if (!fs.existsSync(poolDir)) fs.mkdirSync(poolDir, { recursive: true });

process.env.PURPCLAW_HOME_DIR = poolDir;

const curKey = 'E:/god folder/02_ACTIVE_PROJECTS/PURPCLAW/lib/curator.js';
for (const k of Object.keys(require.cache)) {
  if (k.includes('PURPCLAW') || k.includes('curator')) delete require.cache[k];
}

const curator = require(curKey);
console.log('homedir is:', curator.loadState ? 'loaded' : '?');
console.log('getState("test-skill"):', curator.getState('test-skill'));
console.log('PROJ_ROOT:', curator.PROJECT_ROOT);

delete process.env.PURPCLAW_HOME_DIR;
try { fs.rmSync(poolDir, { recursive: true, force: true }); } catch(e) {}
console.log('done');
