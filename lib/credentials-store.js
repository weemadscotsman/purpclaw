'use strict';
/**
 * lib/credentials-store.js — PURPCLAW credential store (TOML-based).
 *
 * Stores API keys in ~/.purpclaw/credentials.toml (one [provider] section per key).
 */

const fs   = require('fs');
const path = require('path');
const os   = require('os');

const STORE_DIR = (() => {
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  return path.join(home, '.purpclaw');
})();
const STORE_FILE = path.join(STORE_DIR, 'credentials.toml');

// ── TOML helpers (no dependency) ──────────────────────────────────────────────

function parseToml(raw) {
  const result = {};
  let currentSection = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      currentSection = line.slice(1, -1).trim();
      if (!result[currentSection]) result[currentSection] = {};
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0 || !currentSection) continue;
    let value = line.slice(eqIdx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    const key = line.slice(0, eqIdx).trim();
    result[currentSection][key] = value;
  }
  return result;
}

function serializeToml(obj) {
  const sections = Object.keys(obj).sort();
  const lines = ['# PURPCLAW credentials', ''];
  for (const section of sections) {
    lines.push('[' + section + ']');
    const keys = Object.keys(obj[section]).sort();
    for (const key of keys) {
      const value = obj[section][key];
      const needsQuote = /[\s'\"#=]/.test(value) || value === '';
      lines.push('  ' + key + ' = ' + (needsQuote ? JSON.stringify(value) : value));
    }
    lines.push('');
  }
  return lines.join('\n');
}

function loadStore() {
  try {
    if (!fs.existsSync(STORE_FILE)) return {};
    return parseToml(fs.readFileSync(STORE_FILE, 'utf-8'));
  } catch { return {}; }
}

function saveStore(data) {
  fs.mkdirSync(STORE_DIR, { recursive: true });
  fs.writeFileSync(STORE_FILE, serializeToml(data), 'utf-8');
}

function maskKey(key) {
  if (!key || key.length <= 8) return '****';
  return key.slice(0, 4) + '\u2026' + key.slice(-4);
}

function store(provider, apiKey) {
  if (!provider || typeof provider !== 'string') throw new Error('provider must be a non-empty string');
  if (!apiKey   || typeof apiKey   !== 'string') throw new Error('apiKey must be a non-empty string');
  const data = loadStore();
  data[provider] = { api_key: apiKey };
  saveStore(data);
  return true;
}

function get(provider) {
  const data = loadStore();
  return data[provider]?.api_key ?? null;
}

function list() {
  const data = loadStore();
  return Object.keys(data).sort().map(provider => {
    const raw = data[provider]?.api_key || '';
    return {
      provider,
      masked: maskKey(raw),     // field name matches sibling cmdLogin's expectation
      storedAt: 'just now',    // field name matches sibling cmdLogin's expectation
    };
  });
}

function remove(provider) {
  const data = loadStore();
  if (!data[provider]) return false;
  delete data[provider];
  saveStore(data);
  return true;
}

/**
 * Load env vars from a .env file into process.env (without polluting the real env).
 * Returns the loaded key-value map.
 */
function loadDotenv(dotenvPath) {
  const result = {};
  try {
    if (!fs.existsSync(dotenvPath)) return result;
    const lines = fs.readFileSync(dotenvPath, 'utf-8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const k = line.substring(0, eq).trim();
      let v = line.substring(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) ||
          (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      result[k] = v;
    }
  } catch (_) { /* ignore */ }
  return result;
}

/**
 * Migrate API keys from .env into the credentials store.
 * @param {string} dotenvPath  - path to .env file (default: process.cwd()/.env)
 * Returns array of { provider, imported, envVar }
 */
function migrateFromEnv(dotenvPath) {
  const MAP = [
    ['OPENAI_API_KEY',                   'openai'],
    ['ANTHROPIC_API_KEY',                'anthropic'],
    ['CLAUDE_API_KEY',                   'anthropic'],
    ['GEMINI_API_KEY',                   'gemini'],
    ['GOOGLE_API_KEY',                   'gemini'],
    ['GOOGLE_GENERATIVE_AI_API_KEY',     'gemini'],
    ['KIMI_API_KEY',                     'kimi'],
    ['MOONSHOT_API_KEY',                 'kimi'],
    ['GLM_API_KEY',                      'glm'],
    ['ZAI_API_KEY',                      'glm'],
    ['Z_AI_API_KEY',                     'glm'],
    ['MINIMAX_API_KEY',                  'minimax'],
    ['NVIDIA_API_KEY',                   'nvidia'],
    ['NVIDIA_NIM_API_KEY',               'nvidia'],
    ['OPENROUTER_API_KEY',               'openrouter'],
    ['HUGGINGFACE_API_KEY',              'huggingface'],
    ['HF_TOKEN',                         'huggingface'],
    ['HUGGINGFACE_TOKEN',               'huggingface'],
    ['GROQ_API_KEY',                     'groq'],
    ['DEEPSEEK_API_KEY',                 'deepseek'],
    ['TOGETHER_API_KEY',                 'together'],
    ['MISTRAL_API_KEY',                  'mistral'],
    ['COHERE_API_KEY',                   'cohere'],
    ['CLOUDFLARE_API_TOKEN',            'cloudflare'],
    ['CF_API_TOKEN',                     'cloudflare'],
    ['LLM_API_KEY',                      'openai'],
  ];

  // Load env from .env file (merge with existing process.env, file wins for duplicates)
  const fileEnv = dotenvPath ? loadDotenv(dotenvPath) : {};
  const env = { ...process.env, ...fileEnv };

  const data = loadStore();
  const results = [];
  for (const [envVar, provider] of MAP) {
    const value = env[envVar];
    if (!value) continue;
    if (!data[provider]) {
      data[provider] = { api_key: value };
      results.push({ provider, imported: true, envVar });
    } else {
      results.push({ provider, imported: false, envVar, reason: 'already set' });
    }
  }
  if (results.some(r => r.imported)) saveStore(data);
  return results;
}

if (require.main === module) {
  const cmd = process.argv[2];
  const args = process.argv.slice(3);

  if (cmd === 'list') {
    const entries = list();
    if (!entries.length) {
      console.log('No credentials stored. Run `purpclaw login` to add one.');
    } else {
      console.log('Stored credentials:');
      for (const { provider, masked } of entries) {
        console.log('  ' + provider.padEnd(16) + ' ' + masked);
      }
    }
  } else if (cmd === 'get') {
    if (!args[0]) { console.error('Usage: credentials-store.js get <provider>'); process.exit(1); }
    const key = get(args[0]);
    console.log(key || '(not found)');
  } else if (cmd === 'store') {
    if (!args[0] || !args[1]) { console.error('Usage: credentials-store.js store <provider> <key>'); process.exit(1); }
    store(args[0], args[1]);
    console.log('Stored: ' + args[0]);
  } else if (cmd === 'remove' || cmd === 'rm') {
    if (!args[0]) { console.error('Usage: credentials-store.js remove <provider>'); process.exit(1); }
    const ok = remove(args[0]);
    console.log(ok ? 'Removed: ' + args[0] : 'Not found: ' + args[0]);
  } else if (cmd === 'migrate') {
    const dotenvPath = args[0] || null;
    const results = migrateFromEnv(dotenvPath);
    if (!results.length) {
      console.log('No API key env vars found to migrate.');
    } else {
      const imported = results.filter(r => r.imported);
      const skipped  = results.filter(r => !r.imported);
      if (imported.length) console.log('Imported: ' + imported.map(r => r.provider).join(', '));
      if (skipped.length)  console.log('Skipped (already set): ' + skipped.map(r => r.provider).join(', '));
    }
  } else {
    console.log('credentials-store CLI:');
    console.log('  list                   show stored providers (masked)');
    console.log('  get <provider>         show raw key');
    console.log('  store <provider> <key> save/replace a key');
    console.log('  remove <provider>      delete a provider key');
    console.log('  migrate [.env]         import API keys from env vars');
  }
}

module.exports = { store, get, list, remove, migrateFromEnv, maskKey };
