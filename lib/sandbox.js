'use strict';

const { execSync } = require('child_process');
const os = require('os');

const IS_WIN = os.platform() === 'win32';

/**
 * Returns an object describing Docker availability.
 * @returns {Promise<{available: boolean, error?: string, version?: string}>}
 */
async function dockerAvailable() {
  try {
    if (IS_WIN) {
      execSync('docker info >nul 2>&1', { stdio: 'ignore' });
    } else {
      execSync('docker info', { stdio: 'ignore' });
    }
    // Grab version info
    let version = '';
    try {
      const out = execSync('docker version --format "{{.Server.Version}}"', { encoding: 'utf-8' }).trim();
      version = out;
    } catch {}
    return { available: true, version };
  } catch (e) {
    return { available: false, error: e.message };
  }
}

/**
 * List all PURPCLAW-managed sandbox containers.
 * @returns {Promise<Array<{ID: string, Names: string, Image: string, Status: string, CreatedAt: string}>>}
 */
async function listSandboxes() {
  const cmd = 'docker ps -a --filter "label=purpclaw=sandbox" --format "{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.CreatedAt}}"';
  try {
    const out = execSync(cmd, { encoding: 'utf-8' }).trim();
    if (!out) return [];
    return out.split('\n').map(line => {
      const [ID, Names, Image, Status, CreatedAt] = line.split('\t');
      return { ID: ID.trim(), Names: Names.trim(), Image: Image.trim(), Status: Status.trim(), CreatedAt: CreatedAt.trim() };
    });
  } catch {
    return [];
  }
}

/**
 * Create a new sandbox container.
 * @param {string|null} name — container name (auto-generated if null)
 * @param {object} opts
 * @param {string} [opts.image='alpine']
 * @returns {Promise<{id: string, name: string, image: string}>}
 */
async function createSandbox(name, opts = {}) {
  const image = opts.image || 'alpine';
  const label = 'purpclaw=sandbox';
  const containerName = name || ('purpclaw-sandbox-' + Date.now());
  const cmd = `docker run -d --label ${label} --name "${containerName}" ${image} sleep infinity`;
  const out = execSync(cmd, { encoding: 'utf-8' }).trim();
  return { id: out, name: containerName, image };
}

/**
 * Run a shell command inside an existing sandbox container.
 * @param {string} sandboxId
 * @param {string} command
 * @returns {Promise<{stdout: string, stderr: string, exitCode: number}>}
 */
async function runInSandbox(sandboxId, command) {
  const escaped = command.replace(/"/g, '\\"');
  try {
    const stdout = execSync(`docker exec "${sandboxId}" sh -c "${escaped}"`, { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 });
    return { stdout, stderr: '', exitCode: 0 };
  } catch (e) {
    const stdout = e.stdout ? String(e.stdout) : '';
    const stderr = e.stderr ? String(e.stderr) : String(e.message);
    const exitCode = e.status ? e.status : 1;
    return { stdout, stderr, exitCode };
  }
}

/**
 * Force-destroy a sandbox container.
 * @param {string} sandboxId
 */
async function destroySandbox(sandboxId) {
  execSync(`docker rm -f "${sandboxId}"`, { stdio: 'ignore' });
}

module.exports = { dockerAvailable, listSandboxes, createSandbox, runInSandbox, destroySandbox };
