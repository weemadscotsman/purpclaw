
const { extractReferencedPaths, parseFrontmatter } = require('./skills-hub.js');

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
  console.log('\nINPUT:', md);
  console.log('RESULT size:', r ? r.size : 'null');
  if (r && r.forEach) {
    r.forEach(v => console.log('  ITEM:', v));
  }
}

// Test parseFrontmatter
console.log('\n--- parseFrontmatter tests ---');
console.log('empty:', JSON.stringify(parseFrontmatter('')));
console.log('no FM:', JSON.stringify(parseFrontmatter('no frontmatter')));
console.log('FM:', JSON.stringify(parseFrontmatter('---\nname: test\n---\n')));
console.log('block:', JSON.stringify(parseFrontmatter('---\nbody: |\n  line one\n  line two\n---\n')));
