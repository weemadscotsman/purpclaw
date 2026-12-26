
const { parseFrontmatter } = require('./skills-hub.js');
const cases = [
  '---\nmetadata:\n  hermes:\n    tags: [ai, test]\n---\n',
  '---\nmetadata:\n  hermes:\n    tags:\n      - ai\n      - test\n---\n',
  '---\nmetadata:\n  name: outer\n  nested:\n    key: value\n---\n',
];
for (const input of cases) {
  console.log('INPUT:', JSON.stringify(input));
  console.log('RESULT:', JSON.stringify(parseFrontmatter(input)));
  console.log();
}
