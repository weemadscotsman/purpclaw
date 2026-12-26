'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const yaml = require('js-yaml');
const ROOT = path.resolve(__dirname, '..');
const cache = new Map();
function collected(kind) {
  const records = [];
  const collectionRoot = path.join(ROOT, 'purp mobile');
  const sources = fs.readdirSync(collectionRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && ['agents', 'skills', 'config'].every(folder =>
      fs.existsSync(path.join(collectionRoot, entry.name, folder))))
    .map(entry => entry.name).sort();
  const signature = sources.map(source => {
    const directory = path.join(collectionRoot, source, kind);
    return `${source}:${fs.existsSync(directory) ? fs.statSync(directory).mtimeMs : 0}`;
  }).join('|');
  const previous = cache.get(kind);
  if (previous?.signature === signature && Date.now() - previous.at < 30000) return previous.records;
  for (const source of sources) {
    const directory = path.join(ROOT, 'purp mobile', source, kind);
    if (!fs.existsSync(directory)) continue;
    for (const filename of fs.readdirSync(directory).filter(name => name.endsWith('.md')).sort()) {
      const main = path.join(directory, filename);
      const text = fs.readFileSync(main, 'utf8');
      const match = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
      let metadata = {};
      try { metadata = match ? yaml.load(match[1]) || {} : {}; } catch (error) {
        // Several harvested wrappers contain unquoted colons in titles. Recover
        // their explicit scalar IDs/bindings while retaining the full original.
        metadata.frontmatterParseError = error.message.split('\n')[0];
        for (const line of match?.[1].split(/\r?\n/) || []) {
          const field = line.match(/^([a-zA-Z_][\w-]*):\s*(.*)$/);
          if (!field) continue;
          try { metadata[field[1]] = yaml.load(field[2]); }
          catch { metadata[field[1]] = field[2]; }
          if (['id', 'name', 'title', 'mission', 'source_path'].includes(field[1]) &&
              metadata[field[1]] && typeof metadata[field[1]] === 'object') metadata[field[1]] = field[2];
        }
      }
      const id = String(metadata.id || filename.slice(0, -3));
      records.push({ id, fileId: filename.slice(0, -3), source, main, text, metadata,
        sha256: crypto.createHash('sha256').update(text).digest('hex'),
        originalPath: metadata.source_path || null,
        originalHash: metadata.content_hash_sha256 || metadata.content_hash || metadata.source_hash || null });
    }
  }
  cache.set(kind, { signature, records, at: Date.now() });
  return records;
}
module.exports = { collected };
