'use strict';

// HTTP projection of the existing kernel; execution remains kernel-owned.
async function handleKernelRequest({ method, pathname, input = {}, limit = 40, kernel }) {
  if (!pathname.startsWith('/api/kernel/jobs')) return null;
  const respond = (status, body) => ({ status, body });
  const fail = (status, code, message) => respond(status,
    { ok: false, state: 'failed', errorCode: code, error: message });
  try {
    if (method === 'POST' && (!input || typeof input !== 'object' || Array.isArray(input))) {
      return fail(400, 'invalid_job_request', 'Job input must be an object.');
    }
    if (pathname === '/api/kernel/jobs') {
      if (method === 'GET') return respond(200,
        { ok: true, state: 'answered', jobs: kernel.listJobs(limit) });
      if (method === 'POST') {
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          return fail(400, 'invalid_job_request', 'Job input must be an object.');
        }
        const job = await kernel.createJob(input);
        if (!job?.id) throw new Error('Kernel returned no job acknowledgement.');
        if (job.state === 'failed') {
          return respond(job.error === 'unsupported_execution_route' ? 422 : 409,
            { ok: false, state: job.state, errorCode: job.error || 'job_creation_failed',
              error: job.finalReport || job.error || 'Job was not dispatched.', jobId: job.id, job });
        }
        return respond(202, { ok: true, accepted: true, state: job.state, jobId: job.id, job });
      }
      return fail(405, 'method_not_allowed', 'Use GET or POST.');
    }
    const retryAlias = pathname === '/api/kernel/jobs/retry';
    const match = pathname.match(/^\/api\/kernel\/jobs\/([^/]+)(?:\/(start|stop|resume))?$/);
    if (!match) return null;
    const id = retryAlias ? String(input.id || input.jobId || '') : decodeURIComponent(match[1]);
    if (!id || !/^[A-Za-z0-9_.-]+$/.test(id)) {
      return fail(400, 'invalid_job_id', 'A valid existing job ID is required.');
    }
    const action = retryAlias ? 'resume' : match[2];
    if ((!action && method !== 'GET') || (action && method !== 'POST')) {
      return fail(405, 'method_not_allowed', action ? 'Use POST.' : 'Use GET.');
    }
    if (!kernel.getJob(id)) return fail(404, 'job_not_found', 'Job not found.');
    if (!action) return respond(200, { ok: true, state: 'answered', job: kernel.getJob(id) });
    const result = action === 'start'
      ? await kernel.startJob(id)
      : action === 'stop' ? await kernel.stopJob(id) : await kernel.resumeJob(id, input);
    if (!result || typeof result !== 'object') throw new Error('Kernel returned no job acknowledgement.');
    if (result?.ok === false) {
      return fail(409, result.errorCode || result.error || 'job_recovery_blocked',
        result.message || result.error || 'The existing job cannot proceed yet.');
    }
    return respond(202, { ok: true, ...result });
  } catch (error) {
    const message = error.message || String(error);
    if (/client_request_id_conflict/.test(message)) return fail(409, 'client_request_id_conflict', message);
    if (/invalid_client_request_id/.test(message)) return fail(400, 'invalid_client_request_id', message);
    if (/requires goal|invalid.*request/i.test(message)) return fail(400, 'invalid_job_request', message);
    if (/unsupported_execution_route/.test(message)) return fail(422, 'unsupported_execution_route', message);
    return fail(503, 'kernel_unavailable', message);
  }
}

module.exports = { handleKernelRequest };
