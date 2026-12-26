'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const Module = require('node:module');
const { once } = require('node:events');

test('rehydrates long jobs and reconciles remote status and poll errors', async (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'purp-worker-pool-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const libDir = path.join(fixture, 'lib');
  const agentWorkDir = path.join(fixture, 'agent_work');
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(agentWorkDir, { recursive: true });
  fs.copyFileSync(path.resolve(process.cwd(), 'lib/worker-auth.js'), path.join(libDir, 'worker-auth.js'));

  const jobIds = ['live', 'done', 'cancelled', 'missing', 'offline', 'no-worker'];
  const jobs = Object.fromEntries(jobIds.map(id => [id, {
    workerId: id === 'no-worker' ? 'gone' : 'worker-1',
    workerName: 'fixture',
    workerType: 'http',
    status: 'running',
    startedAt: new Date(Date.now() - 45 * 60 * 1000).toISOString(),
  }]));
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    const id = decodeURIComponent(req.url.slice('/task/'.length));
    if (id === 'offline') { res.writeHead(503); res.end('unavailable'); return; }
    if (id === 'missing') { res.writeHead(404); res.end('{}'); return; }
    const body = id === 'done' ? { status: 'completed', result: 0 }
      : id === 'cancelled' ? { status: 'cancelled' }
      : { status: 'running', progress: 'still working', heartbeatAt: new Date().toISOString() };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  fs.writeFileSync(path.join(agentWorkDir, 'workers.json'), JSON.stringify([
    { id: 'worker-1', name: 'fixture', type: 'http', url: `http://127.0.0.1:${server.address().port}`, enabled: true },
  ]));
  fs.writeFileSync(path.join(agentWorkDir, 'worker-jobs.json'), JSON.stringify(jobs));

  // Compile the actual source with a temporary __dirname so persistence resolves
  // inside this fixture instead of the user's real agent_work directory.
  const source = fs.readFileSync(path.resolve(process.cwd(), 'lib/worker-pool.js'), 'utf8');
  const modulePath = path.join(libDir, 'worker-pool.js');
  const poolModule = new Module(modulePath, module);
  poolModule.filename = modulePath;
  poolModule.paths = Module._nodeModulePaths(libDir);
  const oldImmediate = global.setImmediate;
  const oldInterval = global.setInterval;
  global.setImmediate = () => 0;
  global.setInterval = () => ({ unref() {} });
  try { poolModule._compile(source, modulePath); }
  finally { global.setImmediate = oldImmediate; global.setInterval = oldInterval; }

  const pool = new poolModule.exports.WorkerPool();
  assert.equal(Object.values(pool._activeJobs).filter(job => job.status === 'running').length, jobIds.length);
  await pool._reconcile();

  const saved = JSON.parse(fs.readFileSync(path.join(agentWorkDir, 'worker-jobs.json'), 'utf8'));
  assert.equal(saved.live.status, 'running');
  assert.equal(saved.live.remoteProgress, 'still working');
  assert.ok(saved.live.workerHeartbeatAt);
  assert.equal(saved.done.status, 'completed');
  assert.equal(saved.done.result, 0);
  assert.equal(saved.cancelled.status, 'cancelled');
  assert.equal(saved.missing.status, 'failed');
  assert.equal(saved.offline.status, 'running');
  assert.equal(saved.offline.remoteStatusCheckError, 'http-503');
  assert.equal(saved['no-worker'].status, 'running');
  assert.equal(saved['no-worker'].remoteStatusCheckError, 'worker-not-found-in-registry');
});
