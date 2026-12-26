
const ALLOWED_SUPPORT_DIRS = ['references', 'templates', 'scripts', 'assets', 'examples'];
const SUSPICIOUS_REF_RE = /(?:references|templates|scripts|assets|examples)\/(?:[^\s)`"'<>]*\/)?\.\.(?:\/|$)/;

function extractReferencedPaths(skillMd) {
  const normalized = skillMd.replace(/\\/g, '/');
  if (SUSPICIOUS_REF_RE.test(normalized)) return null;
  const paths = new Set();
  // Simpler: find (allowed_dirs)/... patterns directly
  const re = /(references|templates|scripts|assets|examples)\/([^\s)`"'<>]+)/g;
  let match;
  while ((match = re.exec(normalized)) !== null) {
    const full = match[0]; // e.g. "references/install.sh"
    const topLevel = match[1]; // e.g. "references"
    if (ALLOWED_SUPPORT_DIRS.includes(topLevel)) paths.add(full);
  }
  return paths;
}

const cases = [
  'See [References](references/install.sh) for details.',
  'Use `templates/config.yaml`',
  'Run scripts/setup.sh',
  'See [Example](examples/basic.md)',
  '![](../etc/passwd)',
  'No references here',
];

for (const md of cases) {
  const r = extractReferencedPaths(md);
  console.log('INPUT:', md.slice(0,40));
  console.log('SIZE:', r ? r.size : 'null');
  if (r) for (const v of r) console.log('  ITEM:', v);
}
