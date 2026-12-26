const llm = require('../../lib/llm-provider.js');
(async () => {
  try {
    const r = await llm.complete(
      'Say exactly this JSON: {"tool":"read_file","args":{"filePath":"loop.js"},"reason":"test"}',
      {},
      ''
    );
    console.log('RESULT:', JSON.stringify(r).slice(0, 500));
  } catch(e) {
    console.error('ERROR:', e.message);
  }
})();
