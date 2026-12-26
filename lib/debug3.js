
const { extractReferencedPaths } = require('./skills-hub.js');

const cases = [
  '![References](../boot/etc/passwd)',
  '![References](references/../etc/passwd)',
  '![](../etc/passwd)',
  'See [refs](../boot/foo)',
  '[](../boot/file)',
];
for (const md of cases) {
  console.log('INPUT:', md, '-> RESULT:', extractReferencedPaths(md), '(null means blocked)');
}
