'use strict';
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const LEDGER = require('../../lib/event-ledger');
const DB = process.env.PURPCLAW_SESSION_DB || path.join(path.resolve(__dirname, '../..'), '.purpclaw', 'state.db');
const db = (require('fs').mkdirSync(path.dirname(DB), { recursive: true }), new DatabaseSync(DB));
const temporary = new Map();
db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;CREATE TABLE IF NOT EXISTS scoped_state(scope TEXT NOT NULL,owner TEXT NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(scope,owner,key));`);
function target(raw, ctx = {}) { const match = String(raw).match(/^(app|user|session|temp):(.*)$/), scope = match?.[1] || 'session', key = match?.[2] || String(raw), owner = scope === 'app' ? (ctx.appId || 'purpclaw') : scope === 'user' ? (ctx.userId || 'default') : ctx.sessionId; if (!owner) throw new Error(`${scope} state requires owner context`); return { scope, key, owner }; }
function set(raw, value, ctx = {}) { const item = target(raw, ctx), stamp = new Date().toISOString(); if (item.scope === 'temp') { const map = temporary.get(item.owner) || new Map(); map.set(item.key, value); temporary.set(item.owner, map); } else db.prepare(`INSERT INTO scoped_state VALUES(?,?,?,?,?) ON CONFLICT(scope,owner,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`).run(item.scope, item.owner, item.key, JSON.stringify(value), stamp); return { ...item, value, updated_at: stamp }; }
function get(raw, ctx = {}) { const item = target(raw, ctx); if (item.scope === 'temp') return temporary.get(item.owner)?.get(item.key); const row = db.prepare('SELECT value FROM scoped_state WHERE scope=? AND owner=? AND key=?').get(item.scope, item.owner, item.key); return row ? JSON.parse(row.value) : undefined; }
function apply(delta = {}, ctx = {}) { const changes = []; for (const [key, value] of Object.entries(delta)) changes.push(set(key, value, ctx)); LEDGER.append('state.delta', { session_id: ctx.sessionId, app_id: ctx.appId, user_id: ctx.userId, delta }); return { changes, snapshot: snapshot(ctx) }; }
function snapshot(ctx = {}) { const out = {}; for (const scope of ['app', 'user', 'session']) { let owner; try { owner = target(`${scope}:x`, ctx).owner; } catch { continue; } for (const row of db.prepare('SELECT key,value FROM scoped_state WHERE scope=? AND owner=?').all(scope, owner)) out[`${scope}:${row.key}`] = JSON.parse(row.value); } for (const [key, value] of temporary.get(ctx.sessionId) || []) out[`temp:${key}`] = value; return out; }
function clearTemp(sessionId) { return temporary.delete(sessionId); }
module.exports = { set, get, apply, snapshot, clearTemp, target, DB };
