
const content = `---\nmetadata:\n  hermes:\n    tags: [ai, test]\n---\n`;
const slice3 = content.slice(3);
const match = slice3.match(/\n---\s*\n/);
console.log('match:', match);
const yamlText = content.slice(3, match.index + match[0].length);
console.log('yamlText:', JSON.stringify(yamlText));

// Now parse it manually
const lines = yamlText.split('\n');
console.log('lines:');
for (const l of lines) console.log('  |' + l + '|');

let currentKey = null;
let inBlock = false;
const blockLines = [];

for (const line of lines) {
  if (inBlock) {
    if (line.match(/^\s{2,}/)) {
      console.log('  -> block continue, push:', line.trim());
      blockLines.push(line.replace(/^\s+/, ''));
    } else {
      console.log('  -> block end, result[' + currentKey + '] =', blockLines.join(' ').trim());
      currentKey = null;
      inBlock = false;
    }
    continue;
  }
  
  const kv = line.match(/^(\w[\w-]*):\s*(.*)$/);
  if (kv) {
    console.log('  kv match: key=' + kv[1] + ' value=' + JSON.stringify(kv[2]));
    if (kv[2] === '' || kv[2] === '|') {
      currentKey = kv[1];
      inBlock = true;
      blockLines.length = 0;
      console.log('    -> starting block, key=' + currentKey);
    } else {
      console.log('  -> simple value');
    }
  }
}
