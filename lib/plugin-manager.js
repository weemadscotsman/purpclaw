'use strict';
/**
 * lib/plugin-manager.js — PURPCLAW plugin system.
 *
 * Codex parity: Codex runs plugins in separate processes.
 * This supports both:
 *   - Inline: same Node.js process (backward compatible)
 *   - Isolated: owned child process via lib/plugin-isolator.js
 *
 * Plugin manifest fields:
 *   { "name": "...", "main": "index.js", "isolate": true }
 *
 * Isolated plugins get a separate heap and permission-model filesystem boundary.
 * Tool metadata is proxied into the canonical registry; execution stays in the child.
 *
 * Isolated plugins currently contribute tools only. Inline plugins may also
 * contribute hooks, commands, providers, and skills.
 */

const fs   = require('fs');
const path = require('path');
const PATHS = require('./paths');
const PLUGIN_PERMISSIONS = require('./plugin-permissions');

const ROOT       = path.resolve(__dirname, '..');
const USER_DIR   = path.join(PATHS.DATA_ROOT, 'plugins');
const PROJECT_DIR = path.join(PATHS.DATA_ROOT, 'project-plugins');
const CONFIG     = path.join(PATHS.DATA_ROOT, 'plugins.json');

// ── Canonical UI contribution vocabulary ─────────────────────────────────────
// Plugins declare UI once; surfaces decide where it renders. Anything outside
// this vocabulary is rejected at validation time (no arbitrary DOM injection).
const UI_CONTRIBUTION_TYPES = [
  'NONE', 'WIDGET', 'PAGE', 'SIDEBAR_ITEM',
  'SETTINGS_PANEL', 'COMPOSER_ACTION', 'CONTEXT_MENU', 'OVERLAY',
];
const PLUGIN_STATUSES = [
  'INSTALLED', 'ENABLED', 'DISABLED', 'DEGRADED',
  'UNAVAILABLE', 'NOT_CONFIGURED', 'ERROR',
];

function validateManifest(manifest, entryName) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object') {
    return { ok:false, errors:['manifest is not an object'] };
  }
  const id = manifest.id || manifest.name || entryName;
  if (!id) errors.push('missing id/name');
  if (manifest.type && manifest.type !== 'plugin') errors.push(`unknown type: ${manifest.type}`);
  if (manifest.permissions != null && !Array.isArray(manifest.permissions)) {
    errors.push('permissions must be an array');
  } else {
    for (const permission of PLUGIN_PERMISSIONS.unknown(PLUGIN_PERMISSIONS.declared(manifest))) {
      errors.push(`unknown permission: ${permission}`);
    }
  }
  // ui contributions must use the canonical vocabulary
  const contribs = (manifest.ui && Array.isArray(manifest.ui.contributions))
    ? manifest.ui.contributions : [];
  for (const c of contribs) {
    if (!c || !UI_CONTRIBUTION_TYPES.includes(c.type)) {
      errors.push(`invalid ui contribution type: ${c && c.type}`);
    } else if (c.type !== 'NONE' && !c.id) {
      errors.push(`ui contribution ${c.type} missing id`);
    }
  }
  return { ok: errors.length === 0, errors, id };
}

let _isolator;
function getIsolator() {
  if (!_isolator) {
    try { _isolator = require('./plugin-isolator').isolator; } catch { _isolator = null; }
  }
  return _isolator;
}

class PluginManager {
  constructor(options = {}) {
    this.userDir     = options.userDir || USER_DIR;
    this.projectDir  = options.projectDir || PROJECT_DIR;
    this.configFile  = options.configFile || CONFIG;
    this.plugins    = new Map();   // canonical manifest id → plugin record
    this.hooks      = new Map();   // event → [{plugin, handler, priority, matcher}]
    this.commands    = new Map();   // name → {plugin, handler, description}
    this.cliCommands  = new Map();  // name → {plugin, handler, description}
    this.skills       = new Map();  // name → {plugin, name, description, instructions, metadata}
    this.loaded     = false;
  }

  // ── Config ──────────────────────────────────────────────────────────────────

  config() {
    try {
      const value = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
      return {
        ...value,
        enabled: Array.isArray(value.enabled) ? value.enabled : [],
        disabled: Array.isArray(value.disabled) ? value.disabled : [],
        grants: value.grants && typeof value.grants === 'object' ? value.grants : {},
      };
    } catch { return { enabled: [], disabled: [], grants: {} }; }
  }

  saveConfig(c) {
    fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
    const temporary = `${this.configFile}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(c, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(temporary, this.configFile);
    } finally {
      try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); } catch {}
    }
    return c;
  }

  _recordFor(identifier) {
    const key = String(identifier || '');
    if (this.plugins.has(key)) return this.plugins.get(key);
    return [...this.plugins.values()].find(p =>
      p.name === key || p.entryName === key || (p.aliases || []).includes(key)
    ) || null;
  }

  permissionState(plugin, config = this.config()) {
    const granted = config.grants && Array.isArray(config.grants[plugin.id])
      ? config.grants[plugin.id] : [];
    return PLUGIN_PERMISSIONS.state(plugin.manifest || {}, granted);
  }

  grant(identifier, permissions) {
    if (!this.loaded) this.loadAllSync();
    const rec = this._recordFor(identifier);
    if (!rec) return { ok: false, error: `plugin not found: ${identifier}` };
    if (rec.error && String(rec.error).startsWith('PLUGIN_INVALID:')) {
      return { ok: false, id: rec.id, error: rec.error };
    }
    const required = PLUGIN_PERMISSIONS.required(rec.manifest || {});
    const requested = permissions === 'all' || permissions == null
      ? required
      : [...new Set((Array.isArray(permissions) ? permissions : [permissions]).map(String))];
    const unknown = PLUGIN_PERMISSIONS.unknown(requested);
    if (unknown.length) return { ok: false, id: rec.id, error: `unknown permission(s): ${unknown.join(', ')}` };
    const unrequested = requested.filter(permission => !required.includes(permission));
    if (unrequested.length) {
      return { ok: false, id: rec.id, error: `plugin did not request permission(s): ${unrequested.join(', ')}` };
    }
    const c = this.config();
    c.grants[rec.id] = [...new Set([...(c.grants[rec.id] || []), ...requested])];
    this.saveConfig(c);
    const permission = this.permissionState(rec, c);
    rec.permissionMissing = permission.missing;
    if (permission.ok && rec.requestedEnabled && !rec.enabled) {
      rec.enabled = true;
      rec.error = null;
      this._activate(rec);
    }
    return { ok: true, id: rec.id, permission, status: this.listStatus(rec) };
  }

  revoke(identifier, permissions) {
    if (!this.loaded) this.loadAllSync();
    const rec = this._recordFor(identifier);
    if (!rec) return { ok: false, error: `plugin not found: ${identifier}` };
    const c = this.config();
    const current = Array.isArray(c.grants[rec.id]) ? c.grants[rec.id] : [];
    const removing = permissions === 'all' || permissions == null
      ? current
      : [...new Set((Array.isArray(permissions) ? permissions : [permissions]).map(String))];
    c.grants[rec.id] = current.filter(permission => !removing.includes(permission));
    this.saveConfig(c);
    const permission = this.permissionState(rec, c);
    if (!permission.ok && rec.enabled) this._deactivate(rec);
    rec.enabled = rec.enabled && permission.ok;
    rec.permissionMissing = permission.missing;
    return { ok: true, id: rec.id, permission, status: this.listStatus(rec) };
  }

  enable(identifier) {
    if (!this.loaded) this.loadAllSync();
    const rec = this._recordFor(identifier);
    if (!rec) return { ok: false, error: `plugin not found: ${identifier}` };
    if (rec.error && String(rec.error).startsWith('PLUGIN_INVALID:')) {
      return { ok: false, id: rec.id, error: rec.error };
    }
    const c = this.config();
    const permission = this.permissionState(rec, c);
    if (!permission.ok) {
      rec.permissionMissing = permission.missing;
      return {
        ok: false,
        id: rec.id,
        code: 'PLUGIN_PERMISSION_REQUIRED',
        error: `operator grant required: ${permission.missing.join(', ')}`,
        permission,
      };
    }
    c.enabled  = [...new Set([...(c.enabled || []).filter(x => !(rec.aliases || []).includes(x)), rec.id])];
    c.disabled = (c.disabled || []).filter(x => x !== rec.id && !(rec.aliases || []).includes(x));
    this.saveConfig(c);
    rec.enabled = true;
    rec.requestedEnabled = true;
    rec.permissionMissing = [];
    rec.error = null;
    this._activate(rec);
    return { ok: !rec.error, id: rec.id, status: this.listStatus(rec), loaded: rec.loaded, isolated: !!rec.isolated, error: rec.error || null };
  }

  disable(identifier) {
    if (!this.loaded) this.loadAllSync();
    const rec = this._recordFor(identifier);
    if (!rec) return { ok: false, error: `plugin not found: ${identifier}` };
    const c = this.config();
    c.enabled  = (c.enabled || []).filter(x => x !== rec.id && !(rec.aliases || []).includes(x));
    c.disabled = [...new Set([...(c.disabled || []).filter(x => !(rec.aliases || []).includes(x)), rec.id])];
    this.saveConfig(c);
    this._deactivate(rec);
    rec.enabled = false;
    rec.requestedEnabled = false;
    return { ok: true, id: rec.id, status: this.listStatus(rec), loaded: false, isolated: !!rec.isolated };
  }

  // ── Discovery ───────────────────────────────────────────────────────────────

  discover() {
    const found = new Map();
    const dirs = [this.userDir];
    if (process.env.PURPCLAW_ENABLE_PROJECT_PLUGINS === '1') dirs.push(this.projectDir);
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const root       = path.join(dir, entry.name);
        const manifestFile = path.join(root, 'plugin.json');
        let manifest, validation;
        try {
          manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
          validation = validateManifest(manifest, entry.name);
          if (!validation.ok) {
            // Invalid manifest: register as ERROR so the Manager can show
            // diagnostics instead of silently ignoring the plugin.
            found.set(validation.id || entry.name, {
              id      : validation.id || entry.name,
              name    : validation.id || entry.name,
              entryName: entry.name,
              aliases : [...new Set([validation.id, entry.name].filter(Boolean))],
              source  : dir === this.projectDir ? 'project' : 'user',
              root,
              manifest,
              enabled : false,
              loaded  : false,
              error   : `PLUGIN_INVALID: ${validation.errors.join('; ')}`,
            });
            continue;
          }
        } catch (err) {
          // Unreadable/unparseable manifest — same treatment.
          found.set(entry.name, {
            id      : entry.name,
            name    : entry.name,
            entryName: entry.name,
            aliases : [entry.name],
            source  : dir === this.projectDir ? 'project' : 'user',
            root,
            manifest: null,
            enabled : false,
            loaded  : false,
            error   : `PLUGIN_INVALID: manifest unreadable (${err.message})`,
          });
          continue;
        }
        const id = validation.id;
        found.set(id, {
          id,
          name    : manifest.displayName || manifest.name || id,
          entryName: entry.name,
          aliases : [...new Set([id, manifest.name, entry.name].filter(Boolean))],
          source  : dir === this.projectDir ? 'project' : 'user',
          root,
          manifest,
          enabled : false,
          loaded  : false,
          error   : null,
        });
      }
    }
    return [...found.values()];
  }

  // ── Context factory ─────────────────────────────────────────────────────────

  context(plugin) {
    const self = this;
    const tools = require('./tools');
    const providers = require('./provider-registry');

    const base = {
      registerTool(tool) {
        if (!tool || !tool.name) return;
        if (plugin.isolated) return; // tools live in the worker
        plugin.toolPrevious = plugin.toolPrevious || new Map();
        if (!plugin.toolPrevious.has(tool.name)) plugin.toolPrevious.set(tool.name, tools.get(tool.name));
        plugin.toolNames = plugin.toolNames || new Set();
        plugin.toolNames.add(tool.name);
        tools.register({ ...tool, name: tool.name });
      },

      registerHook(event, handler, options = {}) {
        if (!self.hooks.has(event)) self.hooks.set(event, []);
        self.hooks.get(event).push({
          plugin   : plugin.id,
          handler,
          priority : Number(options.priority) || 0,
          matcher  : options.matcher,
        });
      },

      registerCommand(name, handler, description = '') {
        self.commands.set(name, { plugin: plugin.id, handler, description });
      },

      registerCliCommand(name, handler, description = '') {
        self.cliCommands.set(name, { plugin: plugin.id, handler, description });
      },

      registerProvider(id, profile) {
        plugin.providerPrevious = plugin.providerPrevious || new Map();
        if (!plugin.providerPrevious.has(id)) plugin.providerPrevious.set(id, providers.getProvider(id));
        plugin.providerIds = plugin.providerIds || new Set();
        plugin.providerIds.add(id);
        providers.registerPlugin(id, profile);
      },

      // ── P1-6: Plugin contributes a skill ────────────────────────────────────
      // A plugin can now register a skill the same way it registers a tool or hook.
      // The skill is registered with the plugin name as its namespace prefix
      // (e.g. "my-plugin:code-review" if name="code-review" and plugin.name="my-plugin").
      // Skills are discovered by skill-registry.js via pluginRegistry() below,
      // so they appear in purpclaw skills list alongside disk-based skills.
      registerSkill(skillDef) {
        if (!skillDef || !skillDef.name) return;
        const yaml = (() => { try { return require('js-yaml'); } catch { return null; } })();
        // Build inline skill record
        const meta = (yaml && skillDef.content)
          ? (() => {
              const match = String(skillDef.content).match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
              if (!match) return {};
              try { return yaml.load(match[1]) || {}; } catch { return {}; }
            })()
          : { description: skillDef.description || '' };
        const namespaced = skillDef.name.includes(':')
          ? skillDef.name
          : `${plugin.id}:${skillDef.name}`;
        const record = {
          plugin     : plugin.id,
          name       : namespaced,
          skillName  : skillDef.name,   // un-namespaced name
          description: meta.description || skillDef.description || '',
          version    : meta.version || skillDef.version || null,
          content    : skillDef.content || `<!-- Skill "${skillDef.name}" from plugin "${plugin.id}" -->\n${skillDef.description || ''}`,
          metadata   : { ...meta, source: 'plugin', plugin: plugin.id, inline: true },
          path       : plugin.root,       // plugin directory as skill "path"
          main       : null,             // no file — content is inline
          resources  : [],
          inline     : true,
        };
        self.skills.set(namespaced, record);
        // Also register under un-namespaced if no conflict
        if (!self.skills.has(skillDef.name)) {
          self.skills.set(skillDef.name, record);
        }
      },

      dispatchTool(name, args, ctx) {
        // Route to worker if isolated, else inline
        if (plugin.isolated) {
          const iso = getIsolator();
          if (iso && iso.isRunning(plugin.id)) {
            return iso.invoke(plugin.id, name, args);
          }
          return Promise.resolve({ ok: false, error: `plugin worker not running: ${plugin.id}` });
        }
        const TR = require('./tool-runtime').ToolRuntime;
        const tr = new TR();
        return tr.invoke(name, args, ctx);
      },

      dataPath(...parts) {
        return path.join(plugin.root, ...parts);
      },
    };

    return base;
  }

  // ── Load ────────────────────────────────────────────────────────────────────

  load() {
    if (this.loaded) return this.list();
    return this.loadAllSync();
  }

  loadAllSync() {
    const cfg     = this.config();
    const enabled = new Set(cfg.enabled  || []);
    const disabled = new Set(cfg.disabled || []);

    for (const plugin of this.discover()) {
      plugin.requestedEnabled = plugin.aliases.some(alias => enabled.has(alias)) && !plugin.aliases.some(alias => disabled.has(alias));
      const permission = this.permissionState(plugin, cfg);
      plugin.permissionMissing = permission.missing;
      plugin.enabled = plugin.requestedEnabled && permission.ok;
      this.plugins.set(plugin.id, plugin);
      if (!plugin.enabled) continue;

      this._activate(plugin);
    }

    this.loaded = true;
    return this.list();
  }

  _activate(plugin) {
      if (!plugin.enabled) return;
      if (plugin.loaded === true || plugin.loaded === 'pending') return;
      // Check env requirements
      for (const env of plugin.manifest.requiresEnv || []) {
        const key = typeof env === 'string' ? env : env.name;
        if (!process.env[key]) {
          plugin.error = `missing env: ${key}`;
          plugin.enabled = false;
          break;
        }
      }
      if (!plugin.enabled) return;

      // Check isolation flag
      plugin.isolated = plugin.manifest.isolate === true;

      if (plugin.isolated) {
        // Async load via worker — try, fall back to inline
        const iso = getIsolator();
        if (iso) {
          const permission = this.permissionState(plugin);
          iso.spawn(plugin.id, plugin.root, plugin.manifest, permission.granted).then((result) => {
            if (!plugin.enabled) return;
            if (result.ok) {
              this._registerIsolatedTools(plugin, result.result && result.result.tools);
              plugin.loaded = true;
            } else {
              iso.terminate(plugin.id);
              plugin.error = result.error;
              plugin.loaded = false;
            }
          }).catch((err) => {
            if (!plugin.enabled) return;
            plugin.error = err.message;
            plugin.loaded = false;
          });
          // Mark as "loading" — will be ready async
          plugin.loaded = 'pending';
          return;
        }
        // Isolator not available, fall back to inline
        plugin.isolated = false;
      }

      this._loadInline(plugin);
  }

  _registerIsolatedTools(plugin, definitions = []) {
    const tools = require('./tools');
    const iso = getIsolator();
    for (const definition of Array.isArray(definitions) ? definitions : []) {
      if (!definition || !definition.name) continue;
      plugin.toolPrevious = plugin.toolPrevious || new Map();
      if (!plugin.toolPrevious.has(definition.name)) {
        plugin.toolPrevious.set(definition.name, tools.get(definition.name));
      }
      plugin.toolNames = plugin.toolNames || new Set();
      plugin.toolNames.add(definition.name);
      tools.register({
        name: definition.name,
        description: definition.description || '',
        inputSchema: definition.inputSchema || { type: 'object', properties: {} },
        execute: async args => {
          const response = await iso.invoke(plugin.id, definition.name, args);
          return response.ok ? response.result : response;
        },
      });
    }
  }

  _deactivate(plugin) {
    const iso = getIsolator();
    if (iso) iso.terminate(plugin.id);
    this.hooks.forEach((entries, event) => {
      const remaining = entries.filter(entry => entry.plugin !== plugin.id);
      if (remaining.length) this.hooks.set(event, remaining); else this.hooks.delete(event);
    });
    for (const [name, entry] of this.commands) if (entry.plugin === plugin.id) this.commands.delete(name);
    for (const [name, entry] of this.cliCommands) if (entry.plugin === plugin.id) this.cliCommands.delete(name);
    for (const [name, entry] of this.skills) if (entry.plugin === plugin.id) this.skills.delete(name);
    const tools = require('./tools');
    for (const name of plugin.toolNames || []) {
      const previous = plugin.toolPrevious && plugin.toolPrevious.get(name);
      if (previous) tools.register(previous); else tools.unregister(name);
    }
    const providers = require('./provider-registry');
    for (const id of plugin.providerIds || []) {
      providers.unregisterPlugin(id);
      const previous = plugin.providerPrevious && plugin.providerPrevious.get(id);
      if (previous) providers.registerProvider(id, previous, { source: previous.source, local: previous.local });
    }
    plugin.toolNames = new Set();
    plugin.toolPrevious = new Map();
    plugin.providerIds = new Set();
    plugin.providerPrevious = new Map();
    plugin.loaded = false;
    plugin.isolated = plugin.manifest && plugin.manifest.isolate === true;
  }

  _loadInline(plugin) {
    try {
      const mod = require(path.join(plugin.root, plugin.manifest.main || 'index.js'));
      if (typeof mod.register !== 'function') {
        throw new Error('plugin must export register(ctx)');
      }
      mod.register(this.context(plugin));
      plugin.loaded = true;
      plugin.error  = null;
    } catch (err) {
      // A register(ctx) implementation can fail after contributing some
      // entries. Roll those partial registrations back before exposing ERROR.
      this._deactivate(plugin);
      plugin.error  = err.message;
    }
  }

  // ── List ───────────────────────────────────────────────────────────────────
  //
  // Truthful status derivation (never claim ENABLED without proof of load):
  //   ERROR        — load threw or env requirement missing
  //   DISABLED     — config-disabled
  //   DEGRADED     — isolated plugin whose worker failed/pending
  //   ENABLED      — enabled AND loaded inline
  //   INSTALLED    — discovered but not yet activated (lazy)
  listStatus(p) {
    if (p.error) return 'ERROR';
    if (p.requestedEnabled && p.permissionMissing && p.permissionMissing.length) return 'NOT_CONFIGURED';
    if (!p.enabled) return 'DISABLED';
    if (p.loaded === 'pending') return 'DEGRADED';
    if (p.isolated && !p.loaded) return 'DEGRADED';
    if (p.loaded === true) return 'ENABLED';
    return 'INSTALLED';
  }

  list() {
    return [...this.plugins.values()].map(p => {
      const m = p.manifest || {};
      // Invalid manifests must not leak their bogus contributions downstream.
      const contribs = (p.error || !(m.ui && Array.isArray(m.ui.contributions)))
        ? [] : m.ui.contributions;
      const permission = this.permissionState(p);
      return {
        name        : p.name,
        id          : p.id || m.id || p.name,
        version     : m.version || '0',
        description : m.description || '',
        type        : m.type || 'plugin',
        status      : this.listStatus(p),
        enabled     : p.enabled,
        loaded      : p.loaded,
        isolated    : p.isolated || false,
        error       : p.error || null,
        root        : p.root || null,
        capabilities: Array.isArray(m.capabilities) ? m.capabilities : [],
        permissions : Array.isArray(m.permissions) ? m.permissions : [],
        requestedPermissions: permission.requested,
        grantedPermissions: permission.granted,
        missingPermissions: permission.missing,
        permissionConfigured: permission.ok,
        ui          : { contributions: contribs },
        source      : p.source || 'user',
        manifest    : m,
      };
    });
  }

  // ── Hooks ─────────────────────────────────────────────────────────────────

  handlers(event) {
    const found = [...(this.hooks.get(event) || [])];
    for (const [key, list] of this.hooks) {
      if (key.endsWith('*') && event.startsWith(key.slice(0, -1))) {
        found.push(...list);
      }
    }
    return found.sort((a, b) => b.priority - a.priority);
  }

  matches(matcher, context) {
    if (!matcher) return true;
    if (typeof matcher === 'function') return matcher(context);
    const str = String(context.name || context.tool || context.platform || '');
    if (typeof matcher === 'string') return new RegExp(matcher).test(str);
    return Object.entries(matcher).every(([key, value]) =>
      new RegExp(value).test(String(context[key] ?? ''))
    );
  }

  async emitMutable(event, payload = {}) {
    let context  = { ...payload };
    const results = [];
    for (const hook of this.handlers(event)) {
      if (!this.matches(hook.matcher, context)) continue;
      try {
        const result = await hook.handler(context, event);
        results.push(result);
        if (result?.patch && typeof result.patch === 'object') {
          context = { ...context, ...result.patch };
        }
        if (result?.action === 'block') {
          return { context, results, blocked: true, reason: result.reason || `blocked by ${hook.plugin}` };
        }
      } catch (err) {
        results.push({ plugin: hook.plugin, error: err.message });
      }
    }
    return { context, results, blocked: false };
  }

  async emit(event, payload = {}) {
    return (await this.emitMutable(event, payload)).results;
  }

  // ── Commands ────────────────────────────────────────────────────────────────

  commandCatalog() {
    return [...this.commands].map(([name, c]) => ({
      name,
      description : c.description,
      plugin      : c.plugin,
    }));
  }

  async runCommand(name, args, ctx) {
    const c = this.commands.get(name);
    if (!c) throw new Error(`plugin command not found: ${name}`);
    return c.handler(args, ctx);
  }

  // ── Teardown ───────────────────────────────────────────────────────────────

  unloadAll() {
    const iso = getIsolator();
    for (const plugin of this.plugins.values()) this._deactivate(plugin);
    if (iso) iso.terminateAll();
    this.plugins.clear();
    this.hooks.clear();
    this.commands.clear();
    this.cliCommands.clear();
    this.skills.clear();
    this.loaded = false;
  }

  // ── P1-6: Expose plugin skills to skill-registry.js ────────────────────────
  // Returns all registered plugin skills in the same shape as disk-based skills.
  // Called by lib/skill-registry.js to merge plugin skills into discovery results.
  pluginRegistry() {
    return [...this.skills.values()].map(s => ({
      name       : s.name,
      description: s.description,
      version    : s.version,
      path       : s.path,
      main       : s.main,       // null for inline
      metadata   : s.metadata,
      inline     : s.inline || false,
      source     : 'plugin',
      plugin     : s.plugin,
    }));
  }
}

const manager = new PluginManager();
module.exports = manager;
module.exports.PluginManager = PluginManager;
module.exports.PERMISSIONS = PLUGIN_PERMISSIONS.PERMISSIONS;
module.exports.validateManifest = validateManifest;
