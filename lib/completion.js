'use strict';
/**
 * lib/completion.js — P3 ship blocker.
 *
 * Claude Code / Codex / Aider all ship bash + zsh tab completion.
 * PURPCLAW ships `purpclaw completion bash|zsh` to emit the script.
 *
 * Design: emit a static, predictable completion script that calls
 * `purpclaw __complete <args>` (a hidden subcommand) to get
 * token-aware suggestions. This keeps the completion logic in one
 * place (JS) instead of duplicating it in shell.
 *
 * Activation:
 *   eval "$(purpclaw completion bash)"
 *   eval "$(purpclaw completion zsh)"
 *
 * Eddie audit ask 2026-07-17: reach parity with Claude Code / Codex /
 * Hermes / Aider / Cursor CLI on every common user-facing feature.
 */

const path = require('path');
const PURP_DIR = (() => {
  try {
    const marker = 'docs' + path.sep + 'COMPANION_EVENT_MAP.md';
    const known = ['E:' + path.sep + 'god folder' + path.sep + '02_ACTIVE_PROJECTS' + path.sep + 'PURPCLAW'];
    for (const p of known) if (require('fs').existsSync(path.join(p, marker))) return p;
  } catch {}
  return path.resolve(__dirname, '..');
})();

// Subcommand list — keep in sync with bin/purpclaw.js's main dispatcher.
// The completion script calls `purpclaw help --json` to discover this if
// available; this list is the fallback.
const COMMANDS = [
  'start', 'stop', 'restart', 'status', 'health', 'doctor',
  'audit', 'whoami', 'logs', 'chat', 'ask', 'run', 'agents',
  'memory', 'dream', 'lora', 'forge', 'init', 'config',
  'voice', 'mochi', 'pet', 'workflows', 'queue', 'registry',
  'embeddings', 'tools', 'skills', 'mcp', 'providers',
  'introspect', 'approvals', 'approve', 'reject',
  'tui', 'completion', 'help', '--help', '-h', '--version',
];

const FLAGS = [
  '--provider', '--model', '--max-turns', '--max-budget-usd',
  '--effort', '--temperature', '--output-format', '--json',
  '--json-schema', '--no-stream', '--bare', '--yes', '--debug',
  '--resume', '-r', '--continue', '-c', '--fork-session',
  '--worktree', '-w', '--add-dir', '--append-system-prompt',
  '--allowedTools', '--disallowedTools', '--mcp',
  '--mcp-config', '--strict-mcp-config', '--session',
  '--new', '--no-session-persistence', '--fallback-model',
  '--no-summarize', '--orchestrator', '--no-spine', '--approval=',
  '--dry-run', '--all', '--profile=', '--group=',
  '--help', '-h',
];

function bash() {
  return `# purpclaw bash completion — eval "$(purpclaw completion bash)"
_purpclaw_completion() {
  local cur prev words cword
  if declare -F _init_completion >/dev/null 2>&1; then
    _init_completion || return
  else
    COMPREPLY=()
    cur="\${COMP_WORDS[COMP_CWORD]}"
    prev="\${COMP_WORDS[COMP_CWORD-1]}"
  fi
  # Always offer flags after any subcommand
  if [[ "\${cur}" == -* ]]; then
    COMPREPLY=( $(compgen -W "${FLAGS.join(' ')}" -- "\${cur}") )
    return 0
  fi
  # First word: complete subcommand
  if [[ "\${cword}" -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${COMMANDS.join(' ')}" -- "\${cur}") )
    return 0
  fi
  # Subcommand-specific: hand off to purpclaw for token-aware suggestions
  if command -v purpclaw >/dev/null 2>&1; then
    local out
    out=$(purpclaw __complete "\${words[@]:1}" "\${cur}" 2>/dev/null) || return 0
    COMPREPLY=( $(compgen -W "\${out}" -- "\${cur}") )
  fi
}
complete -F _purpclaw_completion purpclaw
`;
}

function zsh() {
  return `#compdef purpclaw
# purpclaw zsh completion — eval "$(purpclaw completion zsh)"
_purpclaw() {
  local -a opts
  opts=(${FLAGS.map(f => "'" + f.replace(/'/g, "'\\''") + "'").join(' ')})
  _arguments -C \\
    '1: :->command' \\
    '*:: :->args'
  case "\$state" in
    command)
      local -a commands
      commands=(${COMMANDS.map(c => "'" + c.replace(/'/g, "'\\''") + "'").join(' ')})
      compadd "\$commands[@]"
      ;;
    args)
      if [[ "\${words[1]}" == -* ]]; then
        compadd "\$opts[@]"
      else
        # Token-aware suggestions via the hidden __complete subcommand
        if command -v purpclaw >/dev/null 2>&1; then
          local out
          out=$(purpclaw __complete "\${words[@]:1}" "\${words[CURRENT]}" 2>/dev/null)
          compadd -- \${(ps:\n:)out}
        fi
      fi
      ;;
  esac
}
compdef _purpclaw purpclaw
`;
}

function fish() {
  return `# purpclaw fish completion
function __purpclaw_complete
  set -l tokens (commandline -opc) (commandline -ct)
  purpclaw __complete $tokens[2..-1] $tokens[-1] 2>/dev/null
end
complete -c purpclaw -f -a "(__purpclaw_complete)"
`;
}

function script(shell) {
  switch (String(shell || '').toLowerCase()) {
    case 'bash': return bash();
    case 'zsh': return zsh();
    case 'fish': return fish();
    default:
      // Default to bash when shell is unknown (most common)
      return bash();
  }
}

/**
 * Hidden __complete subcommand used by the completion script itself.
 * Returns a newline-separated list of suggestions for the current token.
 */
function complete(args = [], cur = '') {
  const last = args[args.length - 1];
  // Suggest subcommands if no command typed yet
  if (!args.length) return COMMANDS.join('\n');
  // Suggest flags after any subcommand
  if (cur.startsWith('-')) return FLAGS.join('\n');
  // Last argument was a known flag with file/path value
  if (last === '--mcp-config' || last === '--settings' || last === '--append-system-prompt') {
    return '~/.purpclaw/mcp.json\n~/.purpclaw/settings.json\n.';
  }
  if (last === '--model') return 'MiniMax-M2.7\nMiniMax-M3\nLongCat-2.0\nclaude-sonnet-4-5\nclaude-opus-4-5\ngpt-4o\ngpt-4o-mini\nkimi-k2-5\nglm-4.6\nqwen2.5:3b\n';
  if (last === '--provider') return 'minimax\nlongcat\nnvidia\nopenrouter\nopenai\nanthropic\ngemini\nollama\nkimi\n';
  // Otherwise suggest commands that start with current token
  const c = String(cur || '').toLowerCase();
  return COMMANDS.filter(cmd => cmd.toLowerCase().startsWith(c)).join('\n');
}

module.exports = { script, complete, COMMANDS, FLAGS, bash, zsh, fish };
