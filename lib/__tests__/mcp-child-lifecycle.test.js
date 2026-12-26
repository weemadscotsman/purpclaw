'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const source = fs.readFileSync(path.join(ROOT, 'lib', 'mcp.js'), 'utf8');
const loadBody = source.slice(source.indexOf('async function loadServers'), source.indexOf('function listServers'));

assert(loadBody.includes('new StdioClientTransport'), 'MCP must use the SDK transport process');
assert(loadBody.includes('trackChild(transport._process'), 'SDK transport child is not adopted by the canonical child registry');
assert(!loadBody.includes('trackedSpawn('), 'MCP still starts a duplicate process before its SDK transport');

const shutdownBody = source.slice(source.indexOf('async function shutdown'), source.indexOf('module.exports'));
assert(shutdownBody.includes('server.client.close()'), 'MCP client does not close gracefully');
assert(shutdownBody.includes('server.transport.close()'), 'MCP transport process does not close gracefully');

console.log('MCP child lifecycle: OK (one SDK process, adopted, graceful teardown)');
