
const { parseFrontmatter } = require('./skills-hub.js');

const cases = [
  ['---\nname: test\ndescription: Hello world\n---\nBody', 'basic key-value'],
  ['---\nname: bom-test\n---\n', 'BOM test'],
  ['---\nmetadata:\n  hermes:\n    tags: [ai, test]\n---\n', 'nested metadata'],
  ['---\ntags: [foo, bar, baz]\n---\n', 'list value'],
];

for (const [input, label] of cases) {
  console.log('=== ' + label + ' ===');
  console.log('INPUT:', JSON.stringify(input));
  const r = parseFrontmatter(input);
  console.log('RESULT:', JSON.stringify(r));
  console.log();
}
