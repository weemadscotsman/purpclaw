'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const api = fs.readFileSync(path.join(ROOT, 'unified_api.js'), 'utf8');
const cockpit = fs.readFileSync(path.join(ROOT, 'public', 'cockpit.html'), 'utf8');

assert(api.includes('function publicBackend('), 'backend credential projection is missing');
assert(api.includes('function publicSettings('), 'settings credential projection is missing');
assert(api.includes("sendJson(res, 200, publicSettings(state.settings))"), 'GET /api/settings returns raw settings');
assert(api.includes('backends: backends.map(publicBackend)'), 'GET /api/backends returns raw backend credentials');
assert(api.includes('backend: publicBackend(backend)'), 'backend switch response returns raw credentials');
assert(!cockpit.includes('b.apiKey'), 'cockpit still expects an API-key value from the server');
assert(cockpit.includes('b.hasApiKey===true'), 'cockpit does not use the safe configured/not-configured flag');

console.log('settings secret redaction: OK (browser receives presence flags, never credential values)');
