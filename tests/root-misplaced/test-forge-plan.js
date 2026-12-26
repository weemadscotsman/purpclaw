const llm = require('../../lib/llm-provider.js');
(async () => {
  const goal = 'add a README section for lib/forge';
  const files = ['.api_keys', '.claude.json', '.devcontainer/'];
  const errors = [];
  const lastToolName = 'none';
  const toolHistory = 'none';

  const prompt = [
    'You are a coding agent. Choose ONE tool to call next.',
    'Available tools: read_file, write_file, edit_file, run_command, glob, grep',
    'If the task is complete, respond: {"tool":"noop","reason":"goal met"}',
    'If you have not read the relevant files yet, use read_file first.',
    'Prefer targeted edits over full rewrites.',
    `Task: ${goal}`,
    `Changed files (git): ${files.join(', ')}`,
    'Total changed (this project): 3',
    `Last tool: ${lastToolName}`,
    'Last tool result: none',
    `Tool history (last 3): ${toolHistory}`,
    `Recent errors: none`,
    '',
    'Respond ONLY with JSON: {"tool":"tool_name","args":{"filePath":"..."...},"reason":"why"}',
  ].join('\n');

  console.log('Prompt length:', prompt.length, 'chars');
  console.log('Prompt:\n', prompt);
  console.log('---\n');

  try {
    const r = await llm.complete(prompt, {}, '');
    console.log('RESULT:', JSON.stringify(r).slice(0, 600));
  } catch(e) {
    console.error('ERROR:', e.message);
  }
})();
