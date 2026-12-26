'use strict';

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');

// ── TDO ───────────────────────────────────────────────────────────────────────

const TDO_FILE = path.join(__dirname, '..', 'agent_work', 'harness_lessons.jsonl');

function tdoRecord(task, success, outputPreview) {
  try {
    const entry = {
      source: 'purpclaw-cli',
      agent: 'purpclaw-cli',
      task: String(task || ''),
      success: Boolean(success),
      outputPreview: String(outputPreview || '').slice(0, 120),
      timestamp: new Date().toISOString(),
    };
    fs.appendFileSync(TDO_FILE, JSON.stringify(entry) + '\n');
  } catch {}
}

// ── Paths ─────────────────────────────────────────────────────────────────────

function getPurpclawHome() {
  return process.env.PURPCLAW_HOME
    || path.join(process.env.HOME || process.env.USERPROFILE || '', '.purpclaw');
}

function getSkillsDirs() {
  const purpDir = process.env.PURP_DIR || path.join(__dirname, '..');
  return [
    ['skills',  path.join(purpDir, 'skills')],
    ['global',  path.join(getPurpclawHome(), 'skills')],
    ['archive', path.join(getPurpclawHome(), 'skills', '.archive')],
    ['hub',     path.join(getPurpclawHome(), 'skills', '.hub')],
  ];
}

function getMemoryFiles() {
  const purpDir = process.env.PURP_DIR || path.join(__dirname, '..');
  return [
    path.join(purpDir, 'memories', 'MEMORY.md'),
    path.join(purpDir, 'memories', 'USER.md'),
    path.join(getPurpclawHome(), 'memories', 'MEMORY.md'),
    path.join(getPurpclawHome(), 'memories', 'USER.md'),
  ];
}

// ── Frontmatter parser (simplified, no external deps) ─────────────────────────

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n?/;

function parseFrontmatter(text) {
  const match = text.match(FRONTMATTER_RE);
  if (!match) return {};
  const yamlBlock = match[1];
  const result = {};
  let inList = false;
  let listKey = null;
  const lines = yamlBlock.split('\n');
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (inList) {
      if (line.match(/^\s{2,}[-:]/) || line.match(/^\s*$/ && !lines[i + 1]?.match(/^\s{2,}[-]/))) {
        inList = false;
      } else {
        const m = line.match(/^\s+[-*]\s+(.+)/);
        if (m) { result[listKey] = result[listKey] || []; result[listKey].push(m[1].trim()); continue; }
        inList = false;
      }
    }
    line = line.replace(/\s+#.*$/, '');
    const kv = line.match(/^(\w[\w-]*)\s*:\s*(.*)$/);
    if (kv) {
      const [, key, rawVal] = kv;
      if (rawVal.trim() === '' || rawVal.trim() === '|' || rawVal.trim() === '>') {
        inList = true; listKey = key;
        result[key] = [];
      } else if (rawVal.trim().startsWith('[')) {
        const inner = rawVal.trim().slice(1, -1);
        result[key] = inner ? inner.split(',').map(s => s.trim()).filter(Boolean) : [];
      } else {
        result[key] = rawVal.trim().replace(/^["']|["']$/g, '');
      }
    }
  }
  return result;
}

// ── Skill usage ────────────────────────────────────────────────────────────────

function loadUsage() {
  try {
    const usagePath = path.join(getPurpclawHome(), 'skills', '.usage.json');
    if (fs.existsSync(usagePath)) {
      return JSON.parse(fs.readFileSync(usagePath, 'utf8'));
    }
  } catch { /* no usage data yet */ }
  return {};
}

// ── Timestamp helpers ─────────────────────────────────────────────────────────

function toTimestamp(value) {
  if (!value) return null;
  if (typeof value === 'number') return Math.floor(value);
  const s = String(value).trim();
  if (!s) return null;
  // Try Unix timestamp
  const num = Number(s);
  if (!isNaN(num) && String(num).length >= 10) return Math.floor(num);
  // Try ISO date
  try { return Math.floor(new Date(s).getTime() / 1000); } catch { return null; }
}

function usageTimestamp(rec) {
  for (const key of ['last_activity_at', 'last_used_at', 'last_viewed_at', 'last_patched_at', 'created_at']) {
    const ts = toTimestamp(rec && rec[key]);
    if (ts !== null) return ts;
  }
  return null;
}

// ── Skill nodes ───────────────────────────────────────────────────────────────

/**
 * Scan all SKILL.md files across skill roots.
 * Returns array of skill node objects.
 */
function buildSkillNodes(skillRoots) {
  const usage = loadUsage();
  const nodes = [];

  for (const [source, root] of skillRoots) {
    if (!fs.existsSync(root)) continue;
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (['.archive', '.hub', 'node_modules', '.git'].includes(entry.name)) continue;
        const skillPath = path.join(root, entry.name);
        const skillMdPath = path.join(skillPath, 'SKILL.md');
        if (!fs.existsSync(skillMdPath)) continue;
        try {
          const raw = fs.readFileSync(skillMdPath, 'utf8').slice(0, 4000);
          const fm = parseFrontmatter(raw);
          const name = String(fm.name || entry.name).trim();
          if (!name) continue;
          const rec = usage[name] || {};
          const lastActivity = usageTimestamp(rec) || toTimestamp(rec.lastActivityAt);
          const fileTs = toTimestamp(fs.statSync(skillMdPath).mtime);
          const node = {
            name,
            category:     fm.category || entry.name,
            source,
            timestamp:   lastActivity || fileTs,
            useCount:    Number(rec.useCount || rec.use_count || 0),
            viewCount:   Number(rec.viewCount || 0),
            state:       String(rec.state || 'active'),
            createdBy:   rec.createdBy || rec.created_by || null,
            pinned:      Boolean(rec.pinned),
            related:     Array.isArray(fm.related_skills)
                          ? fm.related_skills
                          : typeof fm.related_skills === 'string'
                          ? fm.related_skills.split(',').map(s => s.trim()).filter(Boolean)
                          : [],
          };
          // Avoid duplicates from same name across roots
          if (!nodes.find(n => n.name === name)) nodes.push(node);
        } catch { /* skip unreadable skill */ }
      }
    } catch { /* skip unreadable dir */ }
  }
  return nodes;
}

// ── Edges ─────────────────────────────────────────────────────────────────────

/**
 * Build undirected edges from related_skills declarations.
 * Only includes edges where BOTH endpoints exist in nodes.
 */
function buildEdges(nodes) {
  const names = new Set(nodes.map(n => n.name));
  const seen  = new Set();
  const edges = [];
  for (const node of nodes) {
    for (const target of (node.related || [])) {
      if (target === node.name || !names.has(target)) continue;
      const a = node.name < target ? node.name : target;
      const b = node.name > target ? node.name : target;
      const key = a + '||' + b;
      if (!seen.has(key)) {
        seen.add(key);
        edges.push([a, b]);
      }
    }
  }
  return edges;
}

// ── Density stats ─────────────────────────────────────────────────────────────

function densityStats(nodes, edges) {
  const linkedNames = new Set(edges.flat());
  const cats = {};
  for (const n of nodes) cats[n.category] = (cats[n.category] || 0) + 1;
  const n = nodes.length || 1;
  return {
    nodes:          nodes.length,
    relatedEdges:   edges.length,
    edgesPerNode:   Math.round(edges.length / n * 1000) / 1000,
    linkedNodes:    linkedNames.size,
    isolatedPct:    Math.round((nodes.length - linkedNames.size) / n * 1000) / 10,
    categories:     Object.keys(cats).length,
    agentCreated:   nodes.filter(n => n.createdBy === 'agent').length,
    used:           nodes.filter(n => n.useCount > 0).length,
    topCategories: Object.entries(cats).sort((a, b) => b[1] - a[1]).slice(0, 8),
  };
}

// ── Memory cards ───────────────────────────────────────────────────────────────

const SECTION_SEP = '\n' + '\u00a7'.repeat(40) + '\n';

function memoryCards() {
  const cards = [];
  for (const memPath of getMemoryFiles()) {
    if (!fs.existsSync(memPath)) continue;
    try {
      const raw = fs.readFileSync(memPath, 'utf8');
      const chunks = raw.split(SECTION_SEP).filter(Boolean);
      const src = path.basename(memPath);
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i].trim();
        if (!chunk || chunk.startsWith('# SOUL') || chunk.startsWith('# USER')) continue;
        cards.push({
          id:        `${src}-${i}`,
          source:    src,
          content:   chunk.slice(0, 500),
          full:      chunk,
          size:      chunk.length,
          excerpt:   chunk.split('\n').slice(0, 3).join(' ').slice(0, 200),
        });
      }
    } catch { /* skip unreadable memory file */ }
  }
  return cards;
}

// ── Lexical memory-to-skill links ─────────────────────────────────────────────

/**
 * Link memory cards to skills via lexical overlap (word intersection).
 * Returns array of {cardId, skillName, sharedWords}.
 */
function buildMemoryLinks(cards, nodes) {
  function extractWords(text) {
    return new Set(
      text.toLowerCase()
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter(w => w.length > 3)
    );
  }
  const links = [];
  for (const card of cards) {
    const cardWords = extractWords(card.full || card.content);
    for (const node of nodes) {
      const nodeWords = extractWords(node.name + ' ' + node.category);
      const shared = [...cardWords].filter(w => nodeWords.has(w));
      if (shared.length >= 2) {
        links.push({ cardId: card.id, skillName: node.name, sharedWords: shared.length });
      }
    }
  }
  return links;
}

// ── Main graph builder ─────────────────────────────────────────────────────────

function buildLearningGraph() {
  const skillRoots = getSkillsDirs();
  const nodes = buildSkillNodes(skillRoots);
  const edges = buildEdges(nodes);
  const stats = densityStats(nodes, edges);
  const cards = memoryCards();
  const memLinks = buildMemoryLinks(cards, nodes);
  return { nodes, edges, stats, cards, memLinks };
}

// ── ASCII visualization ────────────────────────────────────────────────────────

function asciiGraph(nodes, edges, options = {}) {
  const { maxNodes = 40, showStats = true } = options;
  const stats = densityStats(nodes, edges);

  if (!nodes.length) {
    const lines = [
      `  PURPCLAW LEARNING GRAPH  [0 skills]`,
      '',
      `  No skills found. Add skills to ~/.purpclaw/skills/ to build the graph.`,
    ];
    if (showStats) lines.push(`  Skills: 0  |  Edges: 0  |  Categories: 0`);
    return lines.join('\n');
  }

  // Group nodes by category
  const byCategory = {};
  for (const node of nodes) {
    const cat = node.category || 'general';
    if (!byCategory[cat]) byCategory[cat] = [];
    byCategory[cat].push(node);
  }

  const W = 60;
  const pad = (s, w) => String(s).slice(0, w).padEnd(w);
  const hr  = () => '  +' + '-'.repeat(W - 2) + '+';

  const rows = [
    `  PURPCLAW LEARNING GRAPH  [${nodes.length} skills | ${edges.length} edges | ${stats.used} used]`,
    '',
    hr(),
  ];

  const cats = Object.keys(byCategory).sort();
  for (const cat of cats.slice(0, 8)) {
    const catNodes = byCategory[cat].slice(0, 12);
    rows.push(`  | ${pad(cat.toUpperCase(), W - 4)} |`);
    rows.push(`  | ${'─'.repeat(W - 4)} |`);
    for (const n of catNodes) {
      const used  = n.useCount > 0 ? ` ${n.useCount}x` : '';
      const state = n.state === 'stale' ? '~' : n.state === 'archived' ? 'x' : '*';
      const name  = pad(n.name, 22);
      const src   = pad(n.source, 8);
      const line  = `  | ${name} ${state} ${src}${used}${' '.repeat(Math.max(0, W - name.length - src.length - used.length - 7))}|`;
      rows.push(line.slice(0, W + 4));
    }
    rows.push(hr());
    rows.push('');
  }

  if (nodes.length > maxNodes) {
    rows.push(`  ... and ${nodes.length - maxNodes} more skills`);
    rows.push('');
  }

  if (showStats) {
    rows.push(
      `  Skills:   ${stats.nodes}`,
      `  Edges:    ${stats.relatedEdges}  (${stats.edgesPerNode}/node avg)`,
      `  Linked:   ${stats.linkedNodes}  (${stats.isolatedPct}% isolated)`,
      `  Categories: ${stats.categories}`,
      `  Used:     ${stats.used}`,
    );
  }

  return rows.join('\n');
}

// ── SVG rendering ─────────────────────────────────────────────────────────────

function renderSvg(nodes, edges, cards, memLinks, options = {}) {
  const W = options.width  || 900;
  const H = options.height || 600;

  // Simple category-based layout
  const categories = [...new Set(nodes.map(n => n.category))];
  const catIdx = {};
  categories.forEach((c, i) => { catIdx[c] = i; });
  const COLS = Math.min(categories.length, 4);
  const catCols = {};
  categories.forEach((c, i) => { catCols[c] = i % COLS; });

  const nodesPerCol = {};
  categories.forEach(c => { nodesPerCol[c] = 0; });
  const nodePositions = {};
  for (const node of nodes) {
    const ci = catIdx[node.category] !== undefined ? catIdx[node.category] : 0;
    const row = nodesPerCol[node.category]++;
    nodePositions[node.name] = {
      x: 60 + catCols[node.category] * (W / COLS) + (W / COLS / 2),
      y: 80 + row * 60,
    };
  }

  // Color palette for categories
  const CAT_COLORS = [
    '#6366f1','#8b5cf6','#ec4899','#f97316',
    '#10b981','#3b82f6','#84cc16','#eab308',
    '#ef4444','#14b8a6','#a855f7','#f43f5e',
  ];

  // Build SVG
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">`,
    `  <defs>`,
    `    <style>`,
    `      .bg { fill: #0d0d1a; }`,
    `      .edge { stroke: #2d2d5a; stroke-width: 1; opacity: 0.6; }`,
    `      .node-circle { stroke-width: 2; cursor: pointer; }`,
    `      .node-label { fill: #e2e8f0; font-family: monospace; font-size: 10px; text-anchor: middle; }`,
    `      .node-meta { fill: #94a3b8; font-family: monospace; font-size: 9px; text-anchor: middle; }`,
    `      .card-node { stroke: #3b82f6; fill: #1e3a5f; }`,
    `      .card-label { fill: #93c5fd; font-family: monospace; font-size: 8px; text-anchor: middle; }`,
    `      .mem-link { stroke: #3b82f6; stroke-width: 0.5; opacity: 0.3; stroke-dasharray: 3,3; }`,
    `      .cat-label { fill: #94a3b8; font-family: monospace; font-size: 11px; font-weight: bold; }`,
    `      .title { fill: #e2e8f0; font-family: monospace; font-size: 14px; }`,
    `      .stat { fill: #64748b; font-family: monospace; font-size: 10px; }`,
    `    </style>`,
    `  </defs>`,
    `  <rect width="${W}" height="${H}" class="bg" rx="8"/>`,
    `  <text x="20" y="30" class="title">PURPCLAW Learning Graph</text>`,
  ];

  // Stats
  const stats = densityStats(nodes, edges);
  lines.push(
    `  <text x="20" y="${H - 30}" class="stat">${nodes.length} skills | ${edges.length} edges | ${stats.used} used | ${categories.length} categories</text>`,
    `  <text x="${W - 20}" y="${H - 30}" class="stat" text-anchor="end">${cards.length} memory cards</text>`,
  );

  // Category labels
  categories.forEach((cat, i) => {
    const x = 60 + (i % COLS) * (W / COLS);
    const y = 55;
    lines.push(`  <text x="${x}" y="${y}" class="cat-label">${cat}</text>`);
  });

  // Edges
  for (const [a, b] of edges) {
    const pa = nodePositions[a], pb = nodePositions[b];
    if (!pa || !pb) continue;
    lines.push(`  <line x1="${pa.x.toFixed(1)}" y1="${pa.y.toFixed(1)}" x2="${pb.x.toFixed(1)}" y2="${pb.y.toFixed(1)}" class="edge"/>`);
  }

  // Memory links
  for (const { cardId, skillName } of memLinks.slice(0, 100)) {
    const pos = nodePositions[skillName];
    if (!pos) continue;
    // Memory cards rendered as small nodes at the bottom
    const cardIdx = cards.findIndex(c => c.id === cardId);
    if (cardIdx < 0) continue;
    const cx = 60 + (cardIdx % 6) * 80;
    const cy = H - 60;
    lines.push(`  <line x1="${pos.x.toFixed(1)}" y1="${pos.y.toFixed(1)}" x2="${cx}" y2="${cy}" class="mem-link"/>`);
    lines.push(`  <circle cx="${cx}" cy="${cy}" r="8" class="card-node"/>`);
    lines.push(`  <text x="${cx}" y="${cy + 3}" class="card-label">${cardId.slice(0, 6)}</text>`);
  }

  // Nodes
  nodes.forEach((node, i) => {
    const p = nodePositions[node.name];
    if (!p) return;
    const color = CAT_COLORS[categories.indexOf(node.category) % CAT_COLORS.length];
    const stateColor = node.state === 'active' ? color
                       : node.state === 'stale' ? '#64748b' : '#ef4444';
    const r = node.useCount > 5 ? 10 : node.useCount > 0 ? 8 : 6;
    lines.push(`  <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${r}" class="node-circle" stroke="${stateColor}" fill="${stateColor}44"/>`);
    lines.push(`  <text x="${p.x.toFixed(1)}" y="${(p.y + r + 12).toFixed(1)}" class="node-label">${node.name.slice(0, 12)}</text>`);
    if (node.useCount > 0) {
      lines.push(`  <text x="${p.x.toFixed(1)}" y="${(p.y - r - 3).toFixed(1)}" class="node-meta">${node.useCount}x</text>`);
    }
  });

  lines.push('</svg>');
  return lines.join('\n');
}

// ── HTML output ───────────────────────────────────────────────────────────────

function renderHtml(nodes, edges, cards, memLinks) {
  const svg = renderSvg(nodes, edges, cards, memLinks);
  const stats = densityStats(nodes, edges);
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>PURPCLAW Learning Graph</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #0a0a12; color: #e2e8f0; font-family: 'Courier New', monospace; padding: 24px; }
  h1 { font-size: 18px; color: #6366f1; margin-bottom: 12px; }
  .stats { color: #64748b; font-size: 12px; margin-bottom: 16px; }
  .stats span { margin-right: 20px; }
  .stats .good { color: #10b981; }
  .graph { background: #0d0d1a; border: 1px solid #1e1e3a; border-radius: 8px; overflow: hidden; margin-bottom: 16px; }
  .graph svg { display: block; width: 100%; height: auto; }
  .cats { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; }
  .cat { background: #1e1e3a; border: 1px solid #2d2d5a; border-radius: 4px; padding: 4px 10px; font-size: 11px; }
  .cat strong { color: #6366f1; }
  .nodes { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 8px; }
  .node { background: #0d0d1a; border: 1px solid #1e1e3a; border-radius: 4px; padding: 8px; font-size: 11px; }
  .node .name { color: #6366f1; font-weight: bold; }
  .node .cat { display: inline; padding: 1px 6px; font-size: 10px; }
  .node .meta { color: #64748b; margin-top: 2px; }
  .node.stale { opacity: 0.6; }
  .node.used .name { color: #10b981; }
</style>
</head>
<body>
<h1>PURPCLAW Learning Graph</h1>
<div class="stats">
  <span class="${stats.used > stats.nodes * 0.5 ? 'good' : ''}">${stats.used}/${stats.nodes} used</span>
  <span>${stats.relatedEdges} edges</span>
  <span>${stats.isolatedPct}% isolated</span>
  <span>${stats.categories} categories</span>
  <span>${cards.length} memory cards</span>
  <span>${memLinks.length} mem-links</span>
</div>
<div class="cats">
  ${stats.topCategories.map(([cat, count]) => `<div class="cat"><strong>${cat}</strong> ${count}</div>`).join('')}
</div>
<div class="graph">
  ${svg}
</div>
<div class="nodes">
  ${nodes.slice(0, 30).map(n => `
  <div class="node ${n.state} ${n.useCount > 0 ? 'used' : ''}">
    <span class="name">${n.name}</span>
    <span class="cat cat">${n.category}</span>
    <div class="meta">${n.source} | ${n.state} | ${n.useCount > 0 ? n.useCount + 'x used' : 'unused'}</div>
  </div>`).join('')}
</div>
</body>
</html>`;
  return html;
}

// ── CLI ───────────────────────────────────────────────────────────────────────

function cmdGraph(args) {
  const wantJson = args.includes('--json');
  const out = args.includes('--svg') ? 'svg' : args.includes('--html') ? 'html' : args.includes('--json') ? 'json' : 'ascii';
  const { nodes, edges, stats, cards, memLinks } = buildLearningGraph();

  if (wantJson || out === 'json') {
    console.log(JSON.stringify({ format: 'json', nodes, edges, stats: {
      totalSkills: stats.totalSkills,
      categorized: stats.categorized,
      usedSkills: stats.usedSkills,
      categories: stats.categories,
      skillsByState: stats.skillsByState,
    }, memoryCards: cards, memoryLinks: memLinks, success: true }, null, 2));
    tdoRecord('graph --json', true, 'learning graph rendered');
    return;
  }

  if (out === 'svg') {
    const svg = renderSvg(nodes, edges, cards, memLinks);
    const outPath = path.join(getPurpclawHome(), 'learning-graph.svg');
    fs.writeFileSync(outPath, svg, 'utf8');
    console.log('  Written: ' + outPath);
    tdoRecord('graph --svg', true, 'written ' + outPath);
    return;
  }

  if (out === 'html') {
    const html = renderHtml(nodes, edges, cards, memLinks);
    const outPath = path.join(getPurpclawHome(), 'learning-graph.html');
    fs.writeFileSync(outPath, html, 'utf8');
    console.log('  Written: ' + outPath);
    tdoRecord('graph --html', true, 'written ' + outPath);
    return;
  }

  // ASCII
  console.log(asciiGraph(nodes, edges, { showStats: true }));
  console.log('\n  Memory cards: ' + cards.length);
  console.log('  Memory→Skill links: ' + memLinks.length);
  if (cards.length > 0) {
    console.log('\n  Recent memory:');
    cards.slice(0, 3).forEach(c => {
      console.log('  [' + c.source + '] ' + c.excerpt.slice(0, 80));
    });
  }
}

// ── Module exports ─────────────────────────────────────────────────────────────

module.exports = {
  buildSkillNodes,
  buildEdges,
  buildMemoryLinks,
  densityStats,
  memoryCards,
  buildLearningGraph,
  asciiGraph,
  renderSvg,
  renderHtml,
  cmdGraph,
  getSkillsDirs,
  getMemoryFiles,
};
