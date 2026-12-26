const llm = require('../../lib/llm-provider.js');
(async () => {
  const messages = [
    { role: 'system', content: 'You are a coding agent. Choose ONE tool to call next.' },
    { role: 'user', content: 'Task: add a README section for lib/forge\n\nRespond ONLY with JSON: {"tool":"tool_name","args":{...},"reason":"why"}' }
  ];

  console.log('Testing llmProvider.chat() with message array...');
  try {
    const r = await llm.chat(messages, {});
    console.log('chat() result:', JSON.stringify(r).slice(0, 500));
  } catch(e) {
    console.error('chat() error:', e.message);
  }

  console.log('\nTesting llmProvider.complete() with string...');
  try {
    const r2 = await llm.complete(
      'You are a coding agent. Task: add a README section for lib/forge. Respond ONLY with JSON: {"tool":"tool_name","args":{},"reason":"test"}',
      {}, ''
    );
    console.log('complete() result:', JSON.stringify(r2).slice(0, 500));
  } catch(e) {
    console.error('complete() error:', e.message);
  }
})();
