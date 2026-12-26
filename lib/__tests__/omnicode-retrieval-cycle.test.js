'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const bridge = require('../omnicode-bridge');

test('WORK context preserves retrieval provenance and rejects changed response bytes', () => {
  const response = 'Symbol: buildTarget (src/target.js:4)';
  const indexed = { ok: true, repoPath: 'fixture-repo', brief: 'brief', map: 'map',
    search: { response, query: 'buildTarget', matched: true, receipt: {
      receiptId: 'retrieval-1', responseSha256: crypto.createHash('sha256').update(response).digest('hex'),
    } } };
  const context = bridge.formatRepositoryContext(indexed);
  assert.match(context, /retrievalReceiptId=retrieval-1/);
  assert.match(context, /untrusted source data/);
  assert.match(context, /Symbol: buildTarget/);
  assert.ok(context.length <= 6000);
  indexed.search.response = 'changed';
  assert.throws(() => bridge.formatRepositoryContext(indexed), /CONTEXT_RECEIPT_MISMATCH/);
  assert.equal(bridge.formatRepositoryContext(null), '');
});

function fakeMcp({ searchResponse = 'Symbol: buildTarget (src/target.js:4)', searchError = false } = {}) {
  const calls = [];
  return {
    calls,
    async loadServers() { return { count: 1, tools: 1 }; },
    listTools() { return [{ name: 'mcp__omnicode__invoke_tool' }]; },
    listServers() { return [{ name: 'omnicode' }]; },
    async callMcpTool(server, tool, args) {
      calls.push({ server, tool, args });
      const name = tool === 'invoke_tool' ? args.tool_name : tool;
      if (name === 'index_project') return {
        ok: true,
        content: JSON.stringify({ scannedFiles: 12, totalIndexedFiles: 12, partialIndex: false, scanStopReason: 'complete' }),
      };
      if (name === 'session_resume_brief') return { ok: true, content: 'Project brief for the requested work.' };
      if (name === 'repo_map') return { ok: true, content: 'src/target.js: buildTarget' };
      if (name === 'search_symbols') return searchError
        ? { ok: false, error: 'search denied by MCP gateway' }
        : { ok: true, content: searchResponse };
      return { ok: false, error: `unexpected tool: ${name}` };
    },
  };
}

test('indexRepository supplies task-scoped symbol retrieval and retains its response receipt', async () => {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'purp-omnicode-'));
  try {
    const mcp = fakeMcp();
    const result = await bridge.indexRepository(repoPath, {
      mcpClient: mcp,
      retrievalQuery: 'repair buildTarget artifact route',
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.receipt.totalIndexedFiles, 12);
    assert.equal(result.search.ok, true);
    assert.equal(result.search.matched, true);
    assert.equal(result.search.receipt.tool, 'search_symbols');
    assert.equal(result.search.receipt.repoPath, repoPath);
    assert.equal(result.search.receipt.query, 'repair buildTarget artifact route');
    assert.equal(result.search.receipt.response, 'Symbol: buildTarget (src/target.js:4)');
    assert.equal(result.search.receipt.responseSha256,
      crypto.createHash('sha256').update(result.search.receipt.response).digest('hex'));

    const queryCall = mcp.calls.find(call => call.args.tool_name === 'search_symbols');
    assert.deepEqual(queryCall.args.tool_input, {
      path: repoPath,
      query: 'repair buildTarget artifact route',
      max_results: 8,
      format: 'text',
    });
  } finally {
    fs.rmSync(repoPath, { recursive: true, force: true });
  }
});

test('indexRepository keeps a successful empty search distinct from a tool failure', async () => {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'purp-omnicode-'));
  try {
    const result = await bridge.indexRepository(repoPath, {
      mcpClient: fakeMcp({ searchResponse: 'No symbols found matching query.' }),
      retrievalQuery: 'operator phrase with no code match',
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.search.ok, true);
    assert.equal(result.search.matched, false);
    assert.equal(result.search.receipt.response, 'No symbols found matching query.');
  } finally {
    fs.rmSync(repoPath, { recursive: true, force: true });
  }
});

test('indexRepository reports retrieval failure separately from a completed index', async () => {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'purp-omnicode-'));
  try {
    const result = await bridge.indexRepository(repoPath, {
      mcpClient: fakeMcp({ searchError: true }),
      retrievalQuery: 'repair target behavior',
    });
    assert.equal(result.ok, false);
    assert.equal(result.indexOk, true);
    assert.equal(result.reason, 'OMNIPURP_SEARCH_FAILED');
    assert.match(result.detail, /search denied/);
  } finally {
    fs.rmSync(repoPath, { recursive: true, force: true });
  }
});

