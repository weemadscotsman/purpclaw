const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const projects = require('../projects');
const hashFile = file => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'purp-seed-'));
  fs.mkdirSync(path.join(root, '.purpclaw'));
  fs.writeFileSync(path.join(root, '.purpclaw/project.json'), JSON.stringify({
    id: 'same-display-name', name: 'Tetris', root, projectSeedId: 'seed-exact',
    defaultAgents: ['original-agent'], customOperatorSetting: true
  }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('seed and originating chat survive manifest reload and another related chat', t => {
  const root = fixture(t);
  const first = projects.recordProvenance(root, { origin: {
    chatId: 'chat-a', turnId: 'turn-a', request: 'Build this app'
  }, workSessionIds: ['work-a'], runGraphIds: ['graph-a'] });
  assert.equal(first.ok, true);
  const second = projects.recordProvenance(root, { chatIds: ['chat-b'], turnIds: ['turn-b'] });
  assert.equal(second.ok, true);
  const reloaded = projects.manifest(root);
  assert.equal(reloaded.projectSeedId, 'seed-exact');
  assert.equal(reloaded.root, root);
  assert.equal(reloaded.provenance.origin.chatId, 'chat-a');
  assert.deepEqual(reloaded.provenance.chatIds, ['chat-a', 'chat-b']);
  assert.deepEqual(reloaded.provenance.workSessionIds, ['work-a']);
  assert.equal(reloaded.customOperatorSetting, true);
});

test('foreign seed and changed originating request cannot overwrite ownership', t => {
  const root = fixture(t);
  assert.equal(projects.recordProvenance(root, { projectSeedId: 'foreign' }).ok, false);
  const origin = { chatId: 'a', turnId: 'a', request: 'original' };
  assert.equal(projects.recordProvenance(root, { origin }).ok, true);
  assert.equal(projects.recordProvenance(root, { origin: { ...origin, request: 'replacement' } }).ok, false);
});

test('failed revision cannot replace current verified revision, next verified revision supersedes it', t => {
  const root = fixture(t);
  const file = path.join(root, 'game.html');
  fs.writeFileSync(file, '<html>actual file</html>');
  const artifact = { projectSeedId: 'seed-exact', path: file, sha256: hashFile(file),
    workSessionId: 'work', turnId: 'turn', revisionId: 'B', receiptId: 'receipt-b',
    evidenceHash: 'evidence-b', verificationState: 'VERIFIED' };
  assert.equal(projects.recordProvenance(root, { workSessionIds: ['work'], turnIds: ['turn'],
    receiptIds: ['receipt-b'], artifactPaths: [file], currentArtifact: artifact, state: 'VERIFIED' }).ok, true);
  assert.equal(projects.recordProvenance(root, { currentArtifact: { ...artifact,
    revisionId: 'A', verificationState: 'FAILED' } }).ok, false);
  assert.equal(projects.manifest(root).provenance.currentArtifact.revisionId, 'B');
  assert.equal(projects.recordProvenance(root, { receiptIds: ['receipt-c'],
    currentArtifact: { ...artifact, revisionId: 'C', receiptId: 'receipt-c' } }).ok, true);
  const reloaded = projects.manifest(root);
  assert.equal(reloaded.provenance.currentArtifact.revisionId, 'C');
  assert.equal(reloaded.provenance.supersededArtifacts[0].revisionId, 'B');
  assert.equal(reloaded.provenance.supersededArtifacts[0].state, 'SUPERSEDED');
});

test('missing exact file and unbound receipt cannot become current artifact', t => {
  const root = fixture(t);
  assert.equal(projects.recordProvenance(root, { currentArtifact: {
    projectSeedId: 'seed-exact', path: path.join(root, 'missing.html'),
    workSessionId: 'work', turnId: 'turn', revisionId: 'A', receiptId: 'r',
    evidenceHash: 'e', verificationState: 'VERIFIED'
  } }).ok, false);
  assert.equal(projects.manifest(root).provenance, undefined);
});

function indexedRoots(t, roots) {
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function(file, ...args) {
    if (String(file) === projects.INDEX) return JSON.stringify({ roots });
    return read.call(this, file, ...args);
  });
}

test('seed recovery uses exact registered workspace and reports missing retained files', t => {
  const root = fixture(t);
  indexedRoots(t, [root]);
  assert.equal(projects.recordProvenance(root, { sourcePaths: [path.join(root, 'missing.kt')] }).ok, true);
  const recovered = projects.resolveSeed('seed-exact');
  assert.equal(recovered.ok, false);
  assert.equal(recovered.error, 'PROJECT_RECORDED_FILES_MISSING');
  assert.equal(recovered.project.root, root);
  assert.deepEqual(recovered.missingPaths, [path.join(root, 'missing.kt')]);
});

test('duplicate seed ownership is ambiguous rather than first-folder recovery', t => {
  const first = fixture(t);
  const second = fixture(t);
  indexedRoots(t, [first, second]);
  const recovered = projects.resolveSeed('seed-exact');
  assert.equal(recovered.ok, false);
  assert.equal(recovered.error, 'PROJECT_SEED_AMBIGUOUS');
});

test('project names and browser URLs cannot substitute for a seed', t => {
  const root = fixture(t);
  indexedRoots(t, [root]);
  assert.equal(projects.resolveSeed('Tetris').error, 'PROJECT_SEED_NOT_FOUND');
  assert.equal(projects.resolveSeed('file:///old/tetris.html').error, 'PROJECT_SEED_NOT_FOUND');
  assert.equal(projects.resolveSeed('').error, 'PROJECT_SEED_REQUIRED');
});


test('registration assigns a legacy manifest one stable seed and preserves all operator metadata', t => {
  const root = fixture(t);
  const file = path.join(root, '.purpclaw/project.json');
  const legacy = JSON.parse(fs.readFileSync(file));
  delete legacy.projectSeedId;
  legacy.provenance = { origin: { chatId: 'original', turnId: 'turn', request: 'request' } };
  fs.writeFileSync(file, JSON.stringify(legacy));
  indexedRoots(t, [root]);
  const first = projects.register(root);
  assert.equal(first.ok, true);
  assert.ok(first.project.projectSeedId);
  const second = projects.register(root, { name: 'Changed display name' });
  assert.equal(second.project.projectSeedId, first.project.projectSeedId);
  assert.equal(second.project.provenance.origin.chatId, 'original');
  assert.deepEqual(second.project.defaultAgents, ['original-agent']);
  assert.equal(second.project.customOperatorSetting, true);
});


test('copied workspace manifest cannot silently rewrite its retained exact root', t => {
  const root = fixture(t);
  const file = path.join(root, '.purpclaw/project.json');
  const stored = JSON.parse(fs.readFileSync(file));
  stored.root = root + '-original';
  fs.writeFileSync(file, JSON.stringify(stored));
  indexedRoots(t, [root]);
  assert.equal(projects.resolveSeed('seed-exact').error, 'PROJECT_WORKSPACE_IDENTITY_MISMATCH');
  assert.equal(projects.register(root).error, 'PROJECT_WORKSPACE_IDENTITY_MISMATCH');
  assert.equal(JSON.parse(fs.readFileSync(file)).root, stored.root);
});

test('relative project paths are rejected instead of reconstructed from names', t => {
  const root = fixture(t);
  assert.equal(projects.recordProvenance(root, { sourcePaths: ['Tetris/game.html'] }).error,
    'PROJECT_REFERENCE_PATH_NOT_ABSOLUTE:sourcePaths');
});

test('corrupt provenance is reported and retained rather than replaced with an empty record', t => {
  const root = fixture(t);
  const file = path.join(root, '.purpclaw/project.json');
  const stored = JSON.parse(fs.readFileSync(file));
  stored.provenance = 'corrupt';
  fs.writeFileSync(file, JSON.stringify(stored));
  assert.equal(projects.recordProvenance(root, { chatIds: ['a'] }).error, 'PROJECT_PROVENANCE_UNREADABLE');
  assert.equal(JSON.parse(fs.readFileSync(file)).provenance, 'corrupt');
});


test('changed artifact bytes cannot masquerade as the retained verified revision', t => {
  const root = fixture(t);
  indexedRoots(t, [root]);
  const file = path.join(root, 'game.html');
  fs.writeFileSync(file, 'verified B');
  const artifact = { projectSeedId: 'seed-exact', path: file, sha256: hashFile(file),
    workSessionId: 'work', turnId: 'turn', revisionId: 'B', receiptId: 'receipt-b',
    evidenceHash: 'evidence-b', verificationState: 'VERIFIED' };
  assert.equal(projects.recordProvenance(root, { workSessionIds: ['work'], turnIds: ['turn'],
    artifactPaths: [file], receiptIds: ['receipt-b'], currentArtifact: artifact }).ok, true);
  fs.writeFileSync(file, 'unverified C');
  assert.equal(projects.resolveSeed('seed-exact').error, 'PROJECT_CURRENT_ARTIFACT_REVISION_MISMATCH');
  assert.equal(projects.recordProvenance(root, { currentArtifact: artifact }).error,
    'PROJECT_ARTIFACT_CONTENT_MISMATCH');
  assert.equal(projects.manifest(root).provenance.currentArtifact.revisionId, 'B');
});


test('invalid legacy manifest is not overwritten by seed registration', t => {
  const root = fixture(t);
  const file = path.join(root, '.purpclaw/project.json');
  fs.writeFileSync(file, 'null');
  assert.equal(projects.manifest(root).provenanceStatus, 'MANIFEST_UNREADABLE');
  assert.equal(projects.register(root).ok, false);
  assert.equal(projects.recordProvenance(root, { chatIds: ['a'] }).error, 'PROJECT_MANIFEST_INVALID_OBJECT');
  assert.equal(fs.readFileSync(file, 'utf8'), 'null');
});


test('turn admission preserves origin across related chats and returns exact tool ownership', t => {
  const root = fixture(t);
  const first = projects.bindTurn({ projectRoot: root, chatId: 'chat-a', turnId: 'turn-a', request: 'Make Tetris' });
  assert.equal(first.ok, true);
  assert.deepEqual(first.ownership, { projectSeedId: 'seed-exact', projectRoot: root, chatId: 'chat-a', turnId: 'turn-a' });
  const second = projects.bindTurn({ projectSeedId: 'seed-exact', projectRoot: root, chatId: 'chat-b', turnId: 'turn-b', request: 'Continue Tetris' });
  assert.equal(second.ok, true);
  assert.equal(projects.manifest(root).provenance.origin.request, 'Make Tetris');
  assert.deepEqual(projects.manifest(root).provenance.chatIds, ['chat-a', 'chat-b']);
});

test('turn admission refuses foreign seed and an unregistered workspace', t => {
  const root = fixture(t);
  assert.equal(projects.bindTurn({ projectRoot: root, projectSeedId: 'foreign', chatId: 'a', turnId: 'a', request: 'x' }).ok, false);
  assert.equal(projects.bindTurn({ projectRoot: path.join(root, 'unregistered'), chatId: 'a', turnId: 'a', request: 'x' }).ok, false);
  assert.equal(projects.manifest(root).provenance, undefined);
});
