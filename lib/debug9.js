
const { parseFrontmatter } = require('./skills-hub.js');

// Step by step for basic key-value
const content = `---\nname: test\ndescription: Hello world\n---\nBody`;
console.log('=== BASIC KEY-VALUE ===');
console.log('Input length:', content.length);
console.log('Input chars:', [...content].map((c,i) => i + ':' + JSON.stringify(c)).join(' '));

// Manual trace
const slice3 = content.slice(3);
console.log('slice3 from index 3:', JSON.stringify(slice3));

const re = /---\s*([\n]|$)/;
const m = slice3.match(re);
console.log('match:', m ? {0: m[0], 1: m[1], index: m.index} : null);
if (m) {
  const yamlText = content.slice(3, m.index).trimEnd();
  console.log('yamlText:', JSON.stringify(yamlText));
  console.log('yamlText length:', yamlText.length);
  console.log('yamlText lines:', yamlText.split('\\n'));
}

// Now parse
console.log('RESULT:', JSON.stringify(parseFrontmatter(content)));
