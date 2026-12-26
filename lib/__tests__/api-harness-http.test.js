'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { handleKernelRequest } = require('../api-harness-http');

function fixture() {
  const calls = [];
  const kernel = {
    listJobs(limit) { calls.push(['list', limit]); return [{ id: 'job-1', state: 'interrupted' }]; },
    getJob(id) { return id === 'job-1' ? { id, state: 'interrupted' } : null; },
    createJob(input) { calls.push(['create', input]); return { id: 'job-2', state: 'queued' }; },
    resumeJob(id, input) { calls.push(['resume', id, input]); return { ok: true, jobId: id, state: 'recovering' }; },
    stopJob(id) { calls.push(['stop', id]); return { ok: true, jobId: id, state: 'stopping' }; },
    startJob(id) { calls.push(['start', id]); return { ok: true, accepted: true, job: { id, state: 'running' } }; },
  };
  return { calls, kernel, request: (method, path, input) => handleKernelRequest({ method, pathname: path, input, kernel }) };
}

test('job creation delegates unchanged input to the one kernel', async () => {
  const f = fixture();
  const input = { goal: 'existing goal', route: 'harness-engine', provider: 'pinned-provider' };
  const result = await f.request('POST', '/api/kernel/jobs', input);
  assert.equal(result.status, 202);
  assert.equal(result.body.jobId, 'job-2');
  assert.deepEqual(f.calls, [['create', input]]);
});

test('resume and existing CLI retry alias retain the same job identity', async () => {
  const f = fixture();
  assert.equal((await f.request('POST', '/api/kernel/jobs/job-1/resume', {})).body.jobId, 'job-1');
  assert.equal((await f.request('POST', '/api/kernel/jobs/retry', { id: 'job-1' })).body.jobId, 'job-1');
  assert.deepEqual(f.calls.map(call => call.slice(0, 2)), [['resume', 'job-1'], ['resume', 'job-1']]);
});

test('missing and blocked jobs fail without creating replacement work', async () => {
  const f = fixture();
  assert.equal((await f.request('POST', '/api/kernel/jobs/missing/resume', {})).status, 404);
  f.kernel.resumeJob = () => ({ ok: false, error: 'mutation_reconciliation_required' });
  const blocked = await f.request('POST', '/api/kernel/jobs/job-1/resume', {});
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.ok, false);
  assert.equal(f.calls.length, 0);
});

test('list, get and stop project existing kernel state', async () => {
  const f = fixture();
  assert.equal((await f.request('GET', '/api/kernel/jobs')).body.jobs[0].id, 'job-1');
  assert.equal((await f.request('GET', '/api/kernel/jobs/job-1')).body.job.state, 'interrupted');
  assert.equal((await f.request('POST', '/api/kernel/jobs/job-1/stop', {})).body.state, 'stopping');
});

test('explicit start targets the existing deferred job identity', async () => {
  const f = fixture();
  const result = await f.request('POST', '/api/kernel/jobs/job-1/start', {});
  assert.equal(result.status, 202);
  assert.equal(result.body.job.id, 'job-1');
  assert.deepEqual(f.calls, [['start', 'job-1']]);
});

test('invalid input, unsupported routes and missing acknowledgements cannot report success', async () => {
  const f = fixture();
  assert.equal((await f.request('POST', '/api/kernel/jobs/retry', null)).status, 400);
  f.kernel.createJob = () => { throw new Error('unsupported_execution_route:training'); };
  assert.equal((await f.request('POST', '/api/kernel/jobs', { goal: 'x', route: 'training' })).status, 422);
  f.kernel.createJob = () => ({ id: 'job-2', state: 'failed', error: 'unsupported_execution_route' });
  const rejected = await f.request('POST', '/api/kernel/jobs', { goal: 'x', route: 'training' });
  assert.equal(rejected.status, 422);
  assert.equal(rejected.body.ok, false);
  f.kernel.resumeJob = () => undefined;
  assert.equal((await f.request('POST', '/api/kernel/jobs/job-1/resume', {})).body.ok, false);
});
