'use strict';
/**
 * Workflow registry — reviewed JSON definitions (H12: no visual editor).
 * Add files to this dir; they are validated at load.
 */
const fs = require('fs');
const path = require('path');
const { validateWorkflow } = require('../orchestrator/workflow-graph/schema');

const DIR = path.join(__dirname, '..', '..', 'workflows', 'definitions');

function _loadAll() {
  try {
    return fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => {
      try {
        const wf = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
        validateWorkflow(wf);
        return wf;
      } catch (e) {
        console.warn(`[workflows] skipping ${f}: ${e.message}`);
        return null;
      }
    }).filter(Boolean);
  } catch { return []; }
}

function get(id) {
  return _loadAll().find((wf) => wf.id === id) || null;
}
function list() {
  return _loadAll().map((wf) => ({ id: wf.id, name: wf.name, nodes: wf.nodes.length }));
}

module.exports = { get, list };
