
const { parseFrontmatter } = require('./skills-hub.js');

// Single-level works, nested doesn't
const cases = [
  '---\nname: test\n---\n',  // works
  '---\nmetadata:\n  hermes:\n    tags: [ai, test]\n---\n',  // fails
];

for (const input of cases) {
  console.log('=== INPUT ===');
  console.log(input);
  console.log('=== RESULT ===');
  console.log(JSON.stringify(parseFrontmatter(input)));
  console.log();
}
