
const content = `---\nmetadata:\n  hermes:\n    tags: [ai, test]\n---\n`;
console.log('startsWith ---:', content.startsWith('---'));
console.log('slice(3):', JSON.stringify(content.slice(3)));

const match = content.slice(3).match(/\n---\s*\n/);
console.log('match result:', match);
console.log('match index:', match ? match.index : 'null');

// Now try without the leading newline  
const content2 = `metadata:\n  hermes:\n    tags: [ai, test]\n---\n`;
const match2 = content2.match(/\n---\s*\n/);
console.log('content2 match:', match2);
console.log('content2 match index:', match2 ? match2.index : 'null');
