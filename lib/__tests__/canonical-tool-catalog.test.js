'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const tools = require('../tools');
const views = require('../views');

const catalog = tools.list();
const toolView = views.tools(tools);
const capabilityExecute = catalog.find(tool => tool.name === 'capability_execute');
assert(capabilityExecute, 'model/canonical registry is missing capability_execute');
assert(catalog.some(tool => tool.name === 'capability_list'));
assert(capabilityExecute.inputSchema.properties.capability_id.enum.includes('browser.play_first_result'));
assert.equal(toolView.summary.registered, catalog.length, 'Web/docs/status projection drifted from model registry');
assert(toolView.tools.every(tool => tool.access && tool.access['read-only']), 'permission projection missing');

const input = [
  JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
].join('\n') + '\n';
const child = spawnSync(process.execPath, [path.join(__dirname, '..', 'mcp-server.js')], {
  cwd: path.join(__dirname, '..', '..'),
  input,
  encoding: 'utf8',
  timeout: 30_000,
  env: { ...process.env, PURPCLAW_EVENTBUS: 'off' },
});
assert.equal(child.status, 0, child.stderr || child.stdout);
const messages = child.stdout.split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
const response = messages.find(message => message.id === 2);
assert(response && response.result && Array.isArray(response.result.tools), 'MCP tools/list response missing');
const mcpNames = response.result.tools.map(tool => tool.name);
assert(mcpNames.includes('capability_execute'));
assert(mcpNames.includes('read'));
assert.equal(new Set(mcpNames).size, mcpNames.length, 'MCP published duplicate tool definitions');

console.log(`canonical tool catalog: OK (${catalog.length} tools feed model/Web/CLI/TUI/MCP/permissions/status)`);
