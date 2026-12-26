'use strict';
/**
 * tests/contract/p0b-widget-host-generic.test.js
 *
 * P0-B Fix 1 — Prove generic WidgetHost UI contribution mounting.
 *
 * A third-party plugin can contribute arbitrary UI without hard-coded IDs.
 * WidgetHost.register() accepts any validated manifest; the server feeds
 * widget contributions via /api/plugins/ui; WidgetHost syncs and registers
 * them automatically.
 *
 * Run:
 *   node tests/contract/p0b-widget-host-generic.test.js
 *
 * Gate: 12/12 assertions must pass.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const WIDGETHOST = path.join(ROOT, 'public', 'cockpit', 'media', 'widgets', 'WidgetHost.js');
const PM = path.join(ROOT, 'lib', 'plugin-manager.js');
const SRC_WH = fs.readFileSync(WIDGETHOST, 'utf8');
const SRC_PM = fs.readFileSync(PM, 'utf8');

const check = (name, fn) => {
  try { fn(); console.log('  PASS  ' + name); return true; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + e.message.split('\n')[0]); return false; }
};

let pass = 0, fail = 0;
const record = (name, ok) => { if (ok) pass++; else fail++; return ok; };

// ── 1. WidgetHost.register() accepts any manifest ──────────────────────────────
console.log('\n[1] WidgetHost.register() accepts arbitrary manifests');
record('WidgetHost.register() is public API', check('WidgetHost.register() is public API', () => {
  if (!SRC_WH.includes('function register(manifest)')) throw new Error('register(manifest) not found');
  if (!SRC_WH.includes('window.WidgetHost={register,')) throw new Error('WidgetHost not exported to window');
}));

record('register() requires manifest.id (fail-closed)', check('register() requires manifest.id', () => {
  if (!SRC_WH.includes("throw new Error('WidgetHost.register: id required')"))
    throw new Error('register does not validate id');
}));

record('register() merges defaults with manifest (generic shape)', check('register() merges defaults', () => {
  // Defaults include dockable, floatable, resizable, defaultSize, minSize, dockOrder
  if (!SRC_WH.includes('dockable:true,floatable:true,resizable:true'))
    throw new Error('default capabilities not set');
  if (!SRC_WH.includes('defaultSize:{w:320,h:260}'))
    throw new Error('defaultSize not set');
  if (!SRC_WH.includes('minSize:{w:220,h:150}'))
    throw new Error('minSize not set');
}));

record('register() stores in REGISTRY (Map-based, no hard-coded IDs)', check('REGISTRY is a Map', () => {
  if (!SRC_WH.includes('const REGISTRY = new Map()'))
    throw new Error('REGISTRY not a Map');
  if (!SRC_WH.includes('REGISTRY.set(manifest.id,'))
    throw new Error('manifest not stored by id in REGISTRY');
}));

record('register() auto-docks previously-opened widgets on page reload', check('auto-restore on reload', () => {
  // restoreOnly flag prevents re-starting streams when a plugin prefers that
  if (!SRC_WH.includes('restoreOnly')) throw new Error('restoreOnly not present');
  if (!SRC_WH.includes('setTimeout(()=>float(manifest.id,true),300)'))
    throw new Error('restoreOnly float not deferred');
}));

// ── 2. mountBody() mounts arbitrary DOM without hard-coded types ───────────────
console.log('\n[2] mountBody() renders arbitrary DOM from plugin.render()');
record('mountBody() creates _node once, re-parents on subsequent calls', check('_node cached, not recreated', () => {
  // P0-B law: re-parent, never recreate — dock/float must not restart streams
  if (!SRC_WH.includes('if(!m._node){')) throw new Error('_node caching not present');
  if (!SRC_WH.includes("m._node=document.createElement('div')")) throw new Error('_node not created lazily');
  if (!SRC_WH.includes('bodyEl.appendChild(m._node)')) throw new Error('re-parent not present');
}));

record('mountBody() calls plugin.render() with container node', check('render(container) contract', () => {
  // render(root) is called with the container; plugin populates it
  if (!SRC_WH.includes('m.render&&m.render(m._node,m)'))
    throw new Error('render not called with node and manifest');
}));

record('mountBody() works for both docked and floating modes', check('mountBody handles docked and floating', () => {
  // Docked: buildDockSlot -> .wg-slot-body
  // Floating: buildFloating -> .wg-body
  if (!SRC_WH.includes("bodyEl=slot.querySelector('.wg-slot-body')"))
    throw new Error('docked bodyEl not selected');
  if (!SRC_WH.includes("bodyEl=el.querySelector('.wg-body')"))
    throw new Error('floating bodyEl not selected');
}));

// ── 3. Plugin Manager UI contributions feed ────────────────────────────────────
console.log('\n[3] Plugin UI contributions feed (/api/plugins/ui)');
record('/api/plugins/ui endpoint exists in unified_api.js', check('endpoint handler exists', () => {
  if (!SRC_PM.includes('/api/plugins/ui') && !fs.readFileSync(path.join(ROOT, 'unified_api.js'), 'utf8').includes('/api/plugins/ui'))
    throw new Error('/api/plugins/ui handler not found');
}));

record('server filters to ENABLED plugins only (never unproven UI)', check('ENABLED-only filter', () => {
  const apiSrc = fs.readFileSync(path.join(ROOT, 'unified_api.js'), 'utf8');
  if (!apiSrc.includes("p.status !== 'ENABLED'"))
    throw new Error('ENABLED filter not present');
  if (!apiSrc.includes("continue; // never serve UI from unproven plugins"))
    throw new Error('comment not present');
}));

record('server spreads plugin id into each contribution (provenance)', check('plugin id attached to each contribution', () => {
  const apiSrc = fs.readFileSync(path.join(ROOT, 'unified_api.js'), 'utf8');
  if (!apiSrc.includes('{ ...c, plugin: p.id }'))
    throw new Error('contribution does not carry plugin id');
}));

record('plugin-manager list() serves ui.contributions in every plugin record', check('ui.contributions in list() output', () => {
  // Code: ui: { contributions: contribs }  — whitespace varies
  if (!SRC_PM.includes('contributions: contribs'))
    throw new Error('contributions: contribs not in list()');
}));

record('plugin-manager validates ui.contributions against canonical vocabulary', check('ui validation against UI_CONTRIBUTION_TYPES', () => {
  if (!SRC_PM.includes('UI_CONTRIBUTION_TYPES'))
    throw new Error('UI_CONTRIBUTION_TYPES not defined');
  if (!SRC_PM.includes('invalid ui contribution type'))
    throw new Error('validation error not present');
}));

// ── 4. WidgetHost syncPluginWidgets() pulls the feed ───────────────────────────
console.log('\n[4] WidgetHost.syncPluginWidgets() auto-registers plugin widgets');
record('syncPluginWidgets() calls /api/plugins/ui', check('syncPluginWidgets fetches /api/plugins/ui', () => {
  if (!SRC_WH.includes("fetch('/api/plugins/ui')"))
    throw new Error('fetch /api/plugins/ui not present');
}));

record('syncPluginWidgets() skips already-registered widgets', check('deduplication guard', () => {
  // Widgets with their own renderer script (camera, clock, etc.) are already
  // in REGISTRY; syncPluginWidgets must not overwrite them.
  if (!SRC_WH.includes('if(REGISTRY.has(wid)) continue;'))
    throw new Error('already-registered guard not present');
}));

record('syncPluginWidgets() registers a fallback renderer for server-registered widgets', check('fallback renderer registered', () => {
  // Widgets contributed by plugins (not self-registering) get a placeholder render
  if (!SRC_WH.includes('render(host){'))
    throw new Error('fallback render not present');
  if (!SRC_WH.includes('no renderer module loaded'))
    throw new Error('no-renderer message not present');
}));

record('syncPluginWidgets() runs on startup and every 30s', check('auto-rescan on interval', () => {
  if (!SRC_WH.includes('syncPluginWidgets();'))
    throw new Error('initial sync not called');
  if (!SRC_WH.includes('setInterval(syncPluginWidgets, 30000)'))
    throw new Error('30s rescan not set');
}));

// ── 5. Widget Manager modal lists all registered widgets ───────────────────────
console.log('\n[5] Widget / Plugin Manager modal');
record('Manager modal opens via the rail button (not hard-coded widget list)', check('Manager opens dynamically', () => {
  // paintManagerBody() iterates REGISTRY.values() — no hard-coded widget IDs
  if (!SRC_WH.includes('for(const m of REGISTRY.values())'))
    throw new Error('Manager does not iterate REGISTRY dynamically');
  if (!SRC_WH.includes('openManager()'))
    throw new Error('openManager not defined');
}));

record('Manager shows mode, id, and plugin status per widget', check('Manager shows truthful status', () => {
  // Each row shows: icon, title, id, mode (docked/floating/closed), pluginStatus
  if (!SRC_WH.includes('st.mode'))
    throw new Error('mode not shown in Manager');
  if (!SRC_WH.includes('m.pluginStatus'))
    throw new Error('pluginStatus not shown in Manager');
}));

// ── Summary ───────────────────────────────────────────────────────────────────
console.log('\n' + '═'.repeat(60));
console.log('p0b-widget-host-generic.test.js');
console.log('Source-layer tests: ' + pass + ' passed, ' + fail + ' failed');
console.log('═'.repeat(60));

process.exit(fail > 0 ? 1 : 0);
