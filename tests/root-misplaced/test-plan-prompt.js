const llm = require('../../lib/llm-provider.js');
(async () => {
  const prompt = `You are a coding agent. Choose ONE tool to call next.
Available tools: read_file, write_file, edit_file, run_command, glob, grep
If the task is complete, respond: {"tool":"noop","reason":"goal met"}
If you have not read the relevant files yet, use read_file first.
Prefer targeted edits over full rewrites.
Task: add a README section for lib/forge
Changed files (git): .api_keys, .claude.json
Total changed (this project): 8
Last tool: none
Last tool result: none
Tool history (last 3): none
Recent errors: none

Respond ONLY with JSON: {"tool":"tool_name","args":{"filePath":"..."...},"reason":"why"}`;

  try {
    const r = await llm.complete(prompt, {}, '');
    console.log('RESULT:', JSON.stringify(r).slice(0, 500));
  } catch(e) {
    console.error('ERROR:', e.message);
  }
})();
