'use strict';

/**
 * lib/commands/plugin.js
 * purpclaw plugin — Codex-style plugin management
 *
 * Codex parity: codex plugin list/disable/enable/info
 * Plugin system: lib/plugin-manager.js (PluginManager class)
 * Plugins live in: <PurpClaw DATA_ROOT>/plugins/<name>/plugin.json
 */

const path = require('path');
const fs   = require('fs');
const PLUGIN_DIR = path.join(require('../paths').DATA_ROOT, 'plugins');

// ANSI colours (matches bin/purpclaw.js palette)
const C = {
  reset  : '\x1b[0m',
  bold   : '\x1b[1m',
  dim    : '\x1b[2m',
  cyan   : '\x1b[36m',
  green  : '\x1b[32m',
  yellow : '\x1b[33m',
  red    : '\x1b[31m',
  blue   : '\x1b[34m',
  gray   : '\x1b[90m',
};
const isTTY = process.stdout.isTTY;
const col   = (c, s) => isTTY ? `${c}${s}${C.reset}` : s;

async function run(args, ctx = {}) {
  const PM = (() => {
    try { return require(path.join(__dirname, '..', 'plugin-manager')); } catch { return null; }
  })();

  if (!PM) {
    console.log('error: plugin system not available');
    return 1;
  }

  const sub = (args[0] || 'list').toLowerCase();
  const json = args.includes('--json');
  const name = args[1];

  if (sub === 'list' || sub === 'ls') {
    const plugins = PM.load();
    if (json) {
      console.log(JSON.stringify({ plugins }, null, 2));
      return;
    }
    if (!plugins.length) {
      console.log(`No plugins installed.\nInstall plugins to: ${PLUGIN_DIR}${path.sep}<name>${path.sep}plugin.json`);
      return;
    }
    console.log(`\nPURPCLAW PLUGINS  (${plugins.length} found)\n`);
    for (const p of plugins) {
      const status = p.enabled ? 'ON ' : 'OFF';
      const loadStr = p.loaded === 'pending'
        ? 'loading'
        : p.loaded ? 'loaded' : 'not loaded';
      const isoStr = p.isolated ? ' [isolated]' : '';
      const errStr = p.error ? `  ERROR: ${p.error}` : '';
      console.log(`  [${status}] ${p.name}  v${p.version}  (${loadStr})${isoStr}${errStr}`);
      if (p.description) console.log(`         ${p.description}`);
    }
    console.log('');
    return;
  }

  if (sub === 'enable') {
    if (!name) { console.log('usage: purpclaw plugin enable <name> [--json]'); return 1; }
    try {
      const result = PM.enable(name);
      if (!result || result.ok === false) {
        const error = result?.error || `plugin not found: ${name}`;
        console.log(json ? JSON.stringify({ ok: false, error }) : `error: ${error}`);
        return 1;
      }
      const p = PM.list().find(x => x.id === result.id);
      console.log(json
        ? JSON.stringify({ ok: true, id: result.id, name: p?.name || name, enabled: true, loaded: p?.loaded || false, status: p?.status })
        : `✓ plugin '${p?.name || name}' enabled${p?.loaded ? ' and loaded' : ''}`);
      if (result.isolated) {
        console.log(col(C.yellow, '  ⚠ isolated plugin — restart required for this change to take effect'));
      } else {
        console.log(col(C.gray, '  (hot-reloaded — no restart needed)'));
      }
    } catch (e) {
      console.log(json ? JSON.stringify({ ok: false, error: e.message }) : `error: ${e.message}`);
      return 1;
    }
  }

  if (sub === 'disable') {
    if (!name) { console.log('usage: purpclaw plugin disable <name> [--json]'); return 1; }
    try {
      const result = PM.disable(name);
      if (!result || result.ok === false) {
        const error = result?.error || `plugin not found: ${name}`;
        console.log(json ? JSON.stringify({ ok: false, error }) : `error: ${error}`);
        return 1;
      }
      console.log(json
        ? JSON.stringify({ ok: true, id: result.id, name, enabled: false, loaded: false, status: result.status })
        : `✓ plugin '${name}' disabled and unloaded`);
      if (result.isolated) {
        console.log(col(C.yellow, '  ⚠ isolated plugin — restart required for this change to take effect'));
      } else {
        console.log(col(C.gray, '  (hot-reloaded — no restart needed)'));
      }
    } catch (e) {
      console.log(json ? JSON.stringify({ ok: false, error: e.message }) : `error: ${e.message}`);
      return 1;
    }
  }

  if (sub === 'grant' || sub === 'revoke') {
    if (!name) { console.log(`usage: purpclaw plugin ${sub} <name> <permission...|all> [--json]`); return 1; }
    const requested = args.slice(2).filter(arg => arg !== '--json');
    if (!requested.length) {
      console.log(json
        ? JSON.stringify({ ok: false, error: 'at least one explicit permission or all is required' })
        : `error: specify at least one permission or 'all'`);
      return 1;
    }
    const permissions = requested.includes('all') ? 'all' : requested;
    const result = sub === 'grant' ? PM.grant(name, permissions) : PM.revoke(name, permissions);
    if (!result || result.ok === false) {
      const error = result?.error || `${sub} failed`;
      console.log(json ? JSON.stringify({ ok: false, error }) : `error: ${error}`);
      return 1;
    }
    console.log(json
      ? JSON.stringify(result)
      : `✓ plugin '${name}' ${sub === 'grant' ? 'granted' : 'revoked'}: ${requested.join(', ')} · ${result.status}`);
    return;
  }

  if (sub === 'info') {
    if (!name) { console.log('usage: purpclaw plugin info <name> [--json]'); return 1; }
    const plugins = PM.load();
    const p = plugins.find(x => x.id === name || x.name === name);
    if (!p) {
      console.log(json ? JSON.stringify({ ok: false, error: `plugin not found: ${name}` }) : `error: plugin not found: ${name}`);
      return 1;
    }
    const info = {
      name        : p.name,
      version     : p.version,
      description : p.description,
      enabled     : p.enabled,
      loaded      : p.loaded === 'pending' ? 'loading' : p.loaded,
      isolated    : p.isolated || false,
      error       : p.error || null,
      root        : p.root,
      manifest    : p.manifest || null,
      requestedPermissions: p.requestedPermissions || [],
      grantedPermissions: p.grantedPermissions || [],
      missingPermissions: p.missingPermissions || [],
    };
    if (json) {
      console.log(JSON.stringify(info, null, 2));
    } else {
      console.log(`\n${p.name}  v${p.version}`);
      console.log('─'.repeat(40));
      console.log(`  Description: ${p.description || '(none)'}`);
      console.log(`  Enabled:    ${p.enabled}`);
      console.log(`  Loaded:     ${p.loaded}`);
      console.log(`  Root:       ${p.root}`);
      if (p.error) console.log(`  Error:      ${p.error}`);
      if (p.manifest) {
        const m = p.manifest;
        console.log(`  Main:       ${m.main || 'index.js'}`);
        console.log(`  Tools:      ${(m.tools || []).join(', ') || '(none)'}`);
        console.log(`  Hooks:      ${(m.hooks || []).join(', ') || '(none)'}`);
        console.log(`  Commands:   ${(m.commands || []).join(', ') || '(none)'}`);
        if (m.requiresEnv?.length) console.log(`  Env vars:   ${m.requiresEnv.join(', ')}`);
      }
      console.log('');
    }
    return;
  }

  if (sub === 'commands' || sub === 'cmds') {
    if (!PM.commandCatalog) {
      console.log(json ? JSON.stringify({ ok: false, error: 'command catalog not available' }) : 'error: command catalog not available');
      return 1;
    }
    const cmds = PM.commandCatalog();
    if (json) {
      console.log(JSON.stringify({ commands: cmds }, null, 2));
    } else {
      if (!cmds.length) { console.log('No plugin commands registered.'); return; }
      console.log(`\nPLUGIN COMMANDS  (${cmds.length})\n`);
      for (const c of cmds) console.log(`  ${c.name}  (${c.plugin})\n    ${c.description}`);
      console.log('');
    }
    return;
  }

  // ── plugin add (Codex parity) ────────────────────────────────────────────────
  // `purpclaw plugin add <name> [--from <path|git-url|github-url>]`
  // Copies plugin files to .purpclaw/plugins/<name>/ then enables it.
  if (sub === 'add') {
    const PM = (() => {
      try { return require(path.join(__dirname, '..', 'plugin-manager')); } catch { return null; }
    })();
    if (!PM) { console.log('error: plugin system not available'); return 1; }

    let pluginArg = args[1];
    let source    = null;

    const fromIdx = args.indexOf('--from');
    if (fromIdx !== -1 && args[fromIdx + 1]) source = args[fromIdx + 1];

    if (!pluginArg || pluginArg.startsWith('--')) {
      console.log('usage: purpclaw plugin add <name> [--from <path|git-url|github-url>]');
      return 1;
    }

    const pluginName = pluginArg;
    const targetDir  = path.join(PLUGIN_DIR, pluginName);
    const json = args.includes('--json');

    // ── Source resolution ───────────────────────────────────────────────────
    if (source) {
      // Local path — copy directly
      if (fs.existsSync(source)) {
        try {
          fs.mkdirSync(targetDir, { recursive: true });
          copyDirRecursive(source, targetDir);
        } catch (e) {
          const msg = `failed to copy plugin from '${source}': ${e.message}`;
          if (json) console.log(JSON.stringify({ ok: false, name: pluginName, error: msg }));
          else console.log(col(C.red, '  ✗') + ' ' + msg);
          return 1;
        }
      // Git URL or GitHub shorthand — delegate to install helper
      } else {
        const installed = await installPluginFromSource(pluginName, source, targetDir);
        if (!installed.ok) {
          if (json) console.log(JSON.stringify({ ok: false, name: pluginName, error: installed.error }));
          else console.log(col(C.red, '  ✗') + ' ' + installed.error);
          return 1;
        }
      }
    } else {
      // No --from: create scaffold plugin dir with minimal manifest
      try {
        fs.mkdirSync(targetDir, { recursive: true });
        if (!fs.existsSync(path.join(targetDir, 'plugin.json'))) {
          fs.writeFileSync(path.join(targetDir, 'plugin.json'), JSON.stringify({
            id          : pluginName,
            name        : pluginName,
            version     : '0.0.1',
            main        : 'index.js',
            // Scaffold plugins declare their inline runtime permission up-front
            // so the freshly-installed plugin enables without a separate
            // `plugin grant` step. Operators can revoke later if they want
            // a stricter default.
            permissions : ['runtime.inline'],
          }, null, 2));
        }
        // Write a minimal entry stub so the plugin actually loads. Without
        // this, PM.enable succeeds permission-wise but fails to require()
        // the main module. The stub registers a no-op so the plugin stays
        // out of the way; the operator can flesh it out from here.
        const mainPath = path.join(targetDir, 'index.js');
        if (!fs.existsSync(mainPath)) {
          fs.writeFileSync(mainPath, [
            "'use strict';",
            "// Scaffold plugin entry. Replace with your own register(ctx).",
            "// This minimal stub registers no hooks so the plugin loads clean",
            "// without affecting the host runtime.",
            "module.exports = {",
            "  name: " + JSON.stringify(pluginName) + ",",
            "  register(/* ctx */) { /* no-op scaffold */ },",
            "};",
            "",
          ].join('\n'));
        }
      } catch (e) {
        const msg = `failed to create plugin dir: ${e.message}`;
        if (json) console.log(JSON.stringify({ ok: false, name: pluginName, error: msg }));
        else console.log(col(C.red, '  ✗') + ' ' + msg);
        return 1;
      }
    }

    // ── Validate the installed plugin ────────────────────────────────────────
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(targetDir, 'plugin.json'), 'utf8'));
    } catch (e) {
      const msg = `plugin.json missing or unreadable in '${targetDir}'`;
      if (json) console.log(JSON.stringify({ ok: false, name: pluginName, error: msg }));
      else console.log(col(C.red, '  ✗') + ' ' + msg);
      return 1;
    }

    // ── Enable it ───────────────────────────────────────────────────────────
    // Force reload so discover() picks up the new plugin
    PM.loaded = false;
    PM.plugins.clear();

    // For scaffold plugins (no --from), auto-grant the default inline-runtime
    // permission so the freshly-created plugin enables out of the box. The
    // manifest still declares its permission list — this just pre-approves
    // the default for scaffolds. Operators can revoke later via
    // `plugin revoke <name> runtime.inline`.
    if (!source) {
      try { PM.grant(pluginName, 'runtime.inline'); } catch {}
    }

    const enableResult = PM.enable(pluginName);
    if (!enableResult || enableResult.ok === false) {
      const err = enableResult?.error || 'enable failed';
      const msg = `installed but could not enable: ${err}`;
      // Pull the actual missing permissions so the operator can grant them
      // in one step instead of guessing.
      let missing = [];
      try {
        const listed = PM.list().find(p => p.id === pluginName || p.name === pluginName);
        if (listed && Array.isArray(listed.missingPermissions)) missing = listed.missingPermissions;
      } catch {}
      const payload = { ok: false, name: pluginName, error: msg };
      if (missing.length) payload.missing_permissions = missing;
      if (json) {
        console.log(JSON.stringify(payload));
      } else {
        console.log(col(C.yellow, '  ⚠') + ' ' + msg);
        if (missing.length) {
          console.log(col(C.gray, '       fix:') + ` purpclaw plugin grant ${pluginName} ${missing.join(' ')}`);
        }
      }
      return 1;
    }

    const installed_msg = source ? `installed from '${source}'` : `created (scaffold)`;
    if (json) {
      console.log(JSON.stringify({ ok: true, name: pluginName, installed_from: source, enabled: true }));
    } else {
      console.log(col(C.green, '  ✓') + ` plugin '${pluginName}' ${installed_msg} and enabled`);
      console.log(col(C.gray, '       hint: plugins are hot-reloaded — no restart needed'));
      if (!source) {
        console.log(col(C.gray, '       (auto-granted runtime.inline — revoke with `plugin revoke ' + pluginName + ' runtime.inline`)'));
      }
    }
    return;
  }

  // ── plugin remove (Codex parity) ─────────────────────────────────────────────
  // `purpclaw plugin remove <name> [--purge]`
  // Disables, optionally deletes files from .purpclaw/plugins/<name>/
  if (sub === 'remove' || sub === 'rm') {
    const PM = (() => {
      try { return require(path.join(__dirname, '..', 'plugin-manager')); } catch { return null; }
    })();
    if (!PM) { console.log('error: plugin system not available'); return 1; }

    let pluginArg = args[1];
    const purge    = args.includes('--purge');
    if (!pluginArg || pluginArg.startsWith('--')) {
      console.log('usage: purpclaw plugin remove <name> [--purge]');
      return 1;
    }

    const pluginName = pluginArg;
    const targetDir  = path.join(PLUGIN_DIR, pluginName);
    const json = args.includes('--json');

    // Disable first (removes from registry/hooks/tools)
    try {
      PM.disable(pluginName);
    } catch (e) { /* ignore — may not be loaded */ }

    // With --purge, also strip the registry entries (enabled[]/disabled[]/grants{})
    // so the plugin is fully forgotten. Without this, --purge only deleted files
    // and left stale entries behind — false-advertising the flag's behaviour.
    if (purge) {
      try {
        if (typeof PM.config === 'function' && typeof PM.saveConfig === 'function') {
          const cfg = PM.config();
          cfg.enabled  = (cfg.enabled  || []).filter(n => n !== pluginName);
          cfg.disabled = (cfg.disabled || []).filter(n => n !== pluginName);
          if (cfg.grants && Object.prototype.hasOwnProperty.call(cfg.grants, pluginName)) {
            delete cfg.grants[pluginName];
          }
          PM.saveConfig(cfg);
        }
      } catch (e) { /* registry scrub failed — files are still gone */ }
    }

    // Delete files if --purge or if the dir exists under the canonical path
    let purged = false;
    if (purge || fs.existsSync(targetDir)) {
      try {
        const resolved = path.resolve(targetDir);
        const canonicalRoot = path.resolve(PLUGIN_DIR);
        if (resolved.startsWith(canonicalRoot + path.sep)) {
          fs.rmSync(resolved, { recursive: true, force: true });
          purged = true;
        } else {
          const msg = 'refusing to delete path outside canonical plugin dir';
          if (json) console.log(JSON.stringify({ ok: false, name: pluginName, error: msg }));
          else console.log(col(C.red, '  ✗') + ' ' + msg);
          return 1;
        }
      } catch (e) {
        const msg = `failed to remove plugin files: ${e.message}`;
        if (json) console.log(JSON.stringify({ ok: false, name: pluginName, error: msg }));
        else console.log(col(C.red, '  ✗') + ' ' + msg);
        return 1;
      }
    }

    if (json) {
      console.log(JSON.stringify({ ok: true, name: pluginName, disabled: true, purged }));
    } else {
      const parts = [`plugin '${pluginName}' disabled`];
      if (purged) parts.push('files removed');
      console.log(col(C.green, '  ✓') + ' ' + parts.join(', '));
      if (!purge && fs.existsSync(targetDir)) {
        console.log(col(C.gray, '       (files kept — use --purge to remove them)'));
      }
    }
    return;
  }

  // ── plugin marketplace (Codex parity) ───────────────────────────────────────
  if (sub === 'marketplace') {
    // Codex: codex plugin marketplace add/list/upgrade/remove
    const mpCmd = require('./marketplace');
    // Handle --help before delegating
    if (args.includes('--help') || args.includes('-h')) {
      return mpCmd.run(['--help'], ctx);
    }
    // Map Codex's 'upgrade' to our 'update'
    const mpArgs = args.slice(1).map(a => a === 'upgrade' ? 'update' : a);
    return mpCmd.run(mpArgs, ctx);
  }

  // Help
  console.log(`purpclaw plugin — Codex-style plugin management
purpclaw plugin list                    list all plugins (discovered + loaded)
purpclaw plugin info <name>            show plugin details
purpclaw plugin enable <name>         enable a plugin
purpclaw plugin disable <name>         disable a plugin
purpclaw plugin grant <name> <perm>    grant a requested permission
purpclaw plugin revoke <name> <perm>   revoke a granted permission
purpclaw plugin commands               list plugin-registered commands
purpclaw plugin add <name> [--from <path|git-url|owner/repo>]
                                   install a plugin; --from copies a local dir,
                                   a git/GitHub URL, or owner/repo shorthand
purpclaw plugin remove <name> [--purge]  disable and optionally delete files
purpclaw plugin marketplace add <src>  add a marketplace source
purpclaw plugin marketplace list        list marketplace sources
purpclaw plugin marketplace upgrade     upgrade a marketplace
purpclaw plugin marketplace remove <n> remove a marketplace
purpclaw --json                       JSON output (append to any subcommand)
`);
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Recursively copy a directory (excludes node_modules and dotfiles).
 */
function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    if (entry.name.startsWith('.')) continue;
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

/**
 * Install a plugin from a git URL or GitHub owner/repo shorthand.
 * Returns { ok, error? }.
 */
async function installPluginFromSource(pluginName, source, targetDir) {
  const { https } = require('https');
  const GH_API = 'api.github.com';
  const GH_RAW = 'raw.githubusercontent.com';

  let repo, ref = 'main', subpath = '';

  // github.com/owner/repo[/tree/ref/subpath]
  const m = String(source).match(/github\.com\/([^/]+\/[^/]+)(?:\/tree\/([^/]+))?(?:\/(.+))?/);
  if (m) {
    repo    = m[1];
    if (m[2]) ref = m[2];
    if (m[3]) subpath = m[3];
  } else if (/^[\w-]+\/[\w-]+$/.test(source)) {
    // owner/repo shorthand
    repo    = source;
    subpath = '';
  } else {
    return { ok: false, error: `Cannot parse source '${source}' as a git URL or github owner/repo` };
  }

  try {
    fs.mkdirSync(targetDir, { recursive: true });
  } catch (e) {
    return { ok: false, error: `Cannot create plugin dir: ${e.message}` };
  }

  // Fetch repo contents to find plugin.json
  const pluginJsonPath = subpath ? `${subpath}/plugin.json` : 'plugin.json';
  const url = `https://${GH_RAW}/${repo}/${ref}/${pluginJsonPath}`;

  try {
    const content = await httpsGetUrl(url);
    const manifest = JSON.parse(content);
    // Extract plugin root (strip /plugin.json from path)
    const pluginRoot = subpath || '.';
    // Download all files recursively — for now just grab the manifest's location
    // and do a single-file fetch; full recursive fetch needs tree API
    // Write plugin.json
    fs.writeFileSync(path.join(targetDir, 'plugin.json'), content);
    // Try to fetch the main entry
    const mainFile = manifest.main || 'index.js';
    const mainUrl  = `https://${GH_RAW}/${repo}/${ref}/${pluginRoot}/${mainFile}`;
    try {
      const mainContent = await httpsGetUrl(mainUrl);
      fs.writeFileSync(path.join(targetDir, mainFile), mainContent);
    } catch { /* main file optional */ }
    return { ok: true };
  } catch (e) {
    // Clean up partial dir
    try { fs.rmSync(targetDir, { recursive: true }); } catch {}
    return { ok: false, error: `Failed to fetch plugin from '${source}': ${e.message}` };
  }
}

function httpsGetUrl(targetUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const req = https.request({ hostname: u.hostname, path: u.pathname, method: 'GET', headers: { 'Accept': 'application/json', 'User-Agent': 'PURPCLAW/1.0' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        httpsGetUrl(res.headers.location).then(resolve).catch(reject);
        return;
      }
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        if (res.statusCode >= 400) return reject(new Error(`HTTP ${res.statusCode}`));
        resolve(data);
      });
    });
    req.on('error', reject);
    req.end();
  });
}

module.exports = { run };
