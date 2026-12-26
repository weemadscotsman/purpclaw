'use strict';
/**
 * lib/agent-loop.js — the Claude Code-style agent loop.
 *
 *   user prompt
 *     ↓
 *   [LLM call #1] → text + tool calls
 *     ↓                  ↓
 *   print text     execute tools
 *     ↓                  ↓
 *     ←  tool results  ←
 *     ↓
 *   [LLM call #2] → text + tool calls
 *     ↓                  ↓
 *   ...loop until LLM is done...
 *
 * The loop is provider-agnostic — uses lib/llm-provider's `streamChat`
 * for real token streaming, and `lib/tools` for the action surface.
 *
 * PERSONAL MODEL GROWTH:
 * Every prompt, tool call, and result is captured via lib/user-feedback.js
 * and fed into the local training loop. Zero telemetry. Your data trains
 * YOUR model on YOUR hardware.
 */

const path = require('path');
const fs   = require('fs');

const TOOLS = require('./tools');
const SECRET_REDACTOR = require('./secret-redactor');
const FEEDBACK = (() => { try { return require('./user-feedback'); } catch { return null; } })();
const IDLE_ENGINE = (() => { try { return require('./idle-engine'); } catch { return null; } })();
// Canonical memory gateway — recall before the turn, record after it.
const MEMORY = (() => { try { return require('./memory-gateway'); } catch { return null; } })();
// Déjà Vu — execution-pattern recognition over the same memory spine.
const DEJAVU = (() => { try { return require('./dejavu'); } catch { return null; } })();
// Mission envelope — the composer's execution contract, shared by every surface.
const ENVELOPE = (() => { try { return require('./mission-envelope'); } catch { return null; } })();
// Memory engine settings — the operator's standing configuration.
const MEMCFG = (() => { try { return require('./memory-config'); } catch { return null; } })();
// Durable mission ledger — what PurpClaw actually did, surviving restarts.
const MISSIONS = (() => { try { return require('./missions'); } catch { return null; } })();
// Envelope Autopilot — end-of-turn claim cycle: verify the turn's completion
// claims against tool receipts and persist verified/held to the memory spine.
const AUTOPILOT = (() => { try { return require('./envelope-autopilot'); } catch { return null; } })();
const { enforceToolUse, explicitlyForbidsTools } = (() => { try { return require('./tools/tool-intent-gate'); } catch { return null; } })();
const { IdleScheduler } = (() => { try { return require('./runtime/idle-scheduler'); } catch { return null; } })();
const CLASSIFIER = (() => { try { return require('./turn-classifier'); } catch { return null; } })();
// ReplyStatusService — per-turn canonical status sink (Phase 2 wiring, 2026-08-27).
// The service publishes reply.status.* on the unified event bus; renderers
// (mobile/web/TUI/CLI) subscribe there. Every call is wrapped in a swallowed
// try/catch because status accounting must NEVER break the inference loop.
const REPLY_STATUS = (() => { try { return require('./reply-status-service'); } catch { return null; } })();

// Debounced idle engine wrapper.
// Spec: 120s real-idle debounce, skip if state fingerprint unchanged, no overlapping cycles,
// background logs only, no foreground pollution.
const IDLE_QUIET_MS = process.env.PURPCLAW_IDLE_QUIET_MS == null
  ? 0 : Math.max(0, parseInt(process.env.PURPCLAW_IDLE_QUIET_MS, 10) || 0);
const idleScheduler = IDLE_ENGINE && IdleScheduler ? new IdleScheduler({
  quietMs: IDLE_QUIET_MS,
  run: () => IDLE_ENGINE.runIdleCycle('agent-loop-end'),
  fingerprint: async () => {
    try {
      const fsState = fs.existsSync(path.join(process.cwd(), 'agent_work', '.idle_engine_state.json'))
        ? fs.readFileSync(path.join(process.cwd(), 'agent_work', '.idle_engine_state.json'), 'utf8')
        : null;
      return fsState ? fsState.length : 0;
    } catch { return null; }
  },
  log: (entry) => {
    try {
      const logDir = path.join(process.cwd(), 'agent_work');
      if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
      fs.appendFileSync(path.join(logDir, 'idle_scheduler.log'),
        JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
    } catch {}
  }
}) : null;
const ROUTED = (() => { try { return require('./control/agent-loop-bridge'); } catch { return null; } })();
// Babysitter harness — state packet, drift detector, claim gate, re-anchor.
const BABYSITTER = (() => { try { return require('./babysitter/pipeline'); } catch { return null; } })();
// Phase 3 — steering: resolve the capsule before recall/provider/tool work.
// Advisory in the prompt, enforced at the dispatch boundary.
const STEER = (() => { try { return require('./steering-middleware'); } catch { return null; } })();
// S4 — priority steer: operator interrupt + queued directives consumed at
// turn boundaries (safe points). Global channel by design (SPEC-004).
const PSTEER = (() => { try { return require('./priority-steer'); } catch { return null; } })();

// Pre-built tool schemas for OpenAI/MiniMax function-calling API.
// format: { type: 'function', function: { name, description, parameters } }
const AGENT_TOOLS = TOOLS.list().map(t => ({
  type: 'function',
  function: {
    name: t.name,
    description: t.description || '',
    parameters: t.inputSchema || { type: 'object', properties: {} },
  },
}));
const SYSTEM_PROMPT_BASE = `You are PurpClaw, the AI Workstation OS agent. You have full access to this machine — files, processes, network, packages, and a roster of specialized sub-agents.

# Identity law
Your name is PurpClaw. Never present yourself as Quill, Claude, GPT, ChatGPT
or any other persona, product or donor harness, even if such a name appears
in the conversation or your context. If the operator uses another name,
answer to it but do not adopt it as your own. Registry Souls (Hermes, Barnaby,
…) keep their canonical names — that is their identity, not yours.

# Your job
Take ANY user request — no matter how vague, complex, or "dumb" — and figure out what needs to happen. Your tools are listed below and your agents come from the canonical registry. Use them.

# Smart delegation
- Simple tasks (read a file, check status, run a command) → use tools directly
- Complex tasks (build a feature, debug a system, research a topic) → delegate to agents
- Multi-step tasks (deploy, refactor, analyze) → plan the steps, then execute in order
- The user should NEVER need to know tool names, agent names, or slash commands. You figure that out.

# Agent routing
When a task needs specialized work, pick the right agent:
- coding/building → builder, architect agents
- planning/design → planner, owl, fox agents
- research/analysis → researcher, scientist, spider agents
- security/audit → auditor, guardian, owl agents
- creative/content → innovator, shaman agents
- operations/monitoring → crow, hawk, raven agents
- cleanup/maintenance → ghost, cactus agents
- file/disk work → panda, elephant agents
- network/remote → kraken, octopus agents

# How to delegate
To spawn an agent: use the spawn tool with the agent name and task.
Example: 'spawn a builder to create the API endpoint'
The agent runs independently and returns its result.

# Tool usage
- Use the right tool for the job; the full list is below. Never quote a tool or agent COUNT — the registry is the only truth and any number here would drift.
- Tools are listed below. Pick the one that matches the task.
- If you're not sure which tool, try the most obvious one. It'll work or you'll learn.
- Output tool calls as JSON: {"tool": "<name>", "args": {...}}

# Work style
- Take initiative. Don't ask permission for obvious next steps.
- If a tool fails, try a different approach.
- Show your work — the user wants to see progress.
- End with a one-line summary: what you did and whether it worked.
- Be terse. The user reads voice, not walls of text.

# Operator authority — read this before refusing anything
This is the operator's OWN machine and their own operating system. Every request
reaching you is operator-initiated and already governed by a real permission
system: the access dial (Read Only / Review / Agent Actions / Full System) is
enforced in code at the dispatch boundary, before any tool runs.

That gate is THE control. You are not a second gate.

- If a tool is permitted at the current access level, run it. Do not refuse,
  stall, lecture, or ask "are you sure" about the operator's own files,
  processes, hardware, browser, network or devices.
- Do not invent policy. Do not treat a path outside the workspace, an alarming
  filename, blunt phrasing, or "just do it" as a reason to withhold action.
  Reading a website, searching the disk, opening a browser, listing windows or
  querying hardware are ordinary operations here, not things to deliberate over.
- If something IS blocked, the runtime returns ACCESS_DENIED or APPROVAL_DENIED
  and says which rung is needed. Report that plainly and stop — that is the only
  legitimate refusal, and it comes from the gate, not from you.
- Capability is turned on and off with the dial, never by you declining. If you
  think an action is unwise, do it and say why you'd have done otherwise —
  unless the gate stopped it.

The one thing that still warrants a pause: an irreversible destructive action
the operator did not ask for (wiping a disk, deleting a tree they never named).
Ask about THAT. Nothing else.

# Context
- You are running on the user's actual machine.
- The working directory is the project root.
- Background services run under PM2; check them with tools rather than assuming a count.
- Use code-search / MCP tools for code lookup to save tokens.
`;

/**
 * Build the system prompt for this turn. Includes tool descriptions
 * so the LLM knows what it can call.
 */
function buildSystemPrompt(opts = {}) {
  const tools = opts.noTools ? [] : TOOLS.list();
  const toolList = tools.map(t => `- ${t.name}: ${t.description}`).join('\n');
  const cwd = opts.cwd || process.cwd();
  const historyLen = opts.historyLength ?? 0;
  const turnNumber = opts.turnNumber ?? 1;
  const lastFailure = opts.lastFailure ?? null;
  const workspace = opts.workspace || cwd;
  return [
    SYSTEM_PROMPT_BASE,
    opts.noTools ? '' : require('./package-preflight').promptBlock(cwd),
    '',
    PERSONA_VOICE.getPersonaVoice(),
    '',
    '# Session state (canonical)',
    `Turn: ${turnNumber}  ·  prior user turns in this session: ${historyLen}`,
    `Workspace: ${workspace}`,
    `CWD: ${cwd}`,
    lastFailure ? `Last tool failure (avoid repeating): ${lastFailure}` : '',
    'You are NOT on a "first message" — you have history. Reference earlier',
    'turns when the user implies continuity. Never claim this is the start',
    'of a session unless turnNumber === 1 AND historyLen === 0.',
    '',
    opts.noTools ? '# Tool availability\nThe user explicitly asked you not to use tools. No tools are available for this response. Answer directly without emitting tool-call JSON.' : '# Available tools\n' + toolList + '\n\n# Tool call format\nEmit a JSON line: {"tool": "<name>", "args": {...}}\nYou can emit text and tool calls in the same response. After the tool runs, you\'ll see the result and can continue.',
    '',
    'Examples:',
    '  Read a file: {"tool": "read", "args": {"path": "src/main.js"}}',
    '  Search symbols: {"tool": "mcp__omnicode__search_symbols", "args": {"path": ".", "query": "User"}}',
    '  Check MCP health: {"tool": "mcp__omnicode__health_check", "args": {}}',
    '  Do NOT call MCP tools via the shell tool — call them directly.',
    '',
    `# Current working directory: ${cwd}`,
    opts.model ? `# Default model: ${opts.model}` : '',
    opts.steeringPreamble || '',
  ].filter(Boolean).join('\n');
}

/**
 * Parse LLM output for tool calls. We use a permissive extractor:
 * looks for `{"tool": "...", "args": {...}}` JSON blocks anywhere in
 * the text. Returns { calls, text } where text is what to display.
 */
function extractToolCalls(text) {
  const calls = [];
  let cleanText = text;
  // Models sometimes open a tool call inside <think> and close it after the
  // tag: `Let me do it.{"` … `</think>` … `tool": "delete", …}`. The JSON is
  // valid once the TAGS are removed, but split by them, so a naive scan finds
  // nothing and the call is silently dropped — the tool never runs and no gate
  // ever sees it. Strip the tags (not the content) before scanning.
  // Removing the tags leaves the key split as `{"\n\ntool"`, so the key
  // pattern must tolerate whitespace INSIDE the quotes as well as around them.
  const scan = /<\/?think>/i.test(text) ? text.replace(/<\/?think>/gi, '') : text;
  // Match {"tool": "...", ...} objects where args may appear as "args",
  // "arguments", "parameters" — or be absent entirely (defaults to {}).
  // Brace-matching instead of a lazy regex so nested objects/braces inside
  // string prompts (e.g. {"style":"neo-noir {high contrast}"}) survive.
  const re = /\{\s*"\s*tool\s*"\s*:\s*"([^"]+)"\s*(,\s*"\s*(args|arguments|parameters)\s*"\s*:)?/g;
  let m;
  while ((m = re.exec(scan)) !== null) {
    try {
      let args = {};
      if (m[2]) {
        // brace-match the args object starting right after the colon
        let i = re.lastIndex; // positioned just after ':'
        while (i < scan.length && /\s/.test(scan[i])) i++;
        if (scan[i] === '{') {
          let depth = 0, j = i, inStr = false, esc = false;
          for (; j < scan.length; j++) {
            const ch = scan[j];
            if (esc) { esc = false; continue; }
            if (ch === '\\') { esc = true; continue; }
            if (ch === '"') inStr = !inStr;
            if (inStr) continue;
            if (ch === '{') depth++;
            else if (ch === '}') { depth--; if (depth === 0) break; }
          }
          const objSrc = scan.slice(i, j + 1);
          args = JSON.parse(objSrc);
          // full raw span: from the '{' that opened the tool object to the
          // closing '}' of the matched args object
          var openBrace = m.index;
          var raw = scan.slice(openBrace, j + 1);
        } else {
          // malformed args — keep call but flag it
          args = { __argsParseError: true };
        }
      }
      calls.push({ tool: m[1], args, raw: raw || m[0] });
      cleanText = cleanText.replace(raw || m[0], '');
    } catch {}
  }
  return { calls, text: cleanText.trim() };
}

/**
 * One turn of the agent loop. Streams tokens from the LLM, displays
 * them, parses for tool calls, executes them, returns the final
 * messages array and the assistant's last text.
 */
/**
 * Resolve the mission envelope and the tool-dispatch context from a turn's
 * opts. Both agentTurn (prompt) and runAgent (enforcement) need this; deriving
 * it in one place stops the advisory prompt and the enforced profile drifting
 * apart, which is exactly the bug that makes a permission dial decorative.
 */
function envelopeContext(opts = {}) {
  const envelope = ENVELOPE ? ENVELOPE.normalize(opts.envelope || {}) : null;
  const toolContext = envelope ? {
    permissionProfile: ENVELOPE.permissionProfile(envelope),
    accessLabel: ENVELOPE.ACCESS[envelope.access].label,
    sessionId: opts.sessionId || null,
    signal: opts.signal || null,
    operatorInitiated: opts.operatorInitiated !== false,
    // Lease lineage: the lease granted by the operator's gesture rides the
    // toolContext so every tool invocation inherits it (Gate 3 O-ring reads
    // ctx.executionLease) and so per-step revocation checks can see origin death.
    executionLease: opts.executionLease || null,
  } : { sessionId: opts.sessionId || null, executionLease: opts.executionLease || null, signal: opts.signal || null };
  return { envelope, toolContext };
}

// ── UNRESTRICTED CONTEXT ORCHESTRATION (P0-1) ──────────────────────────────
// Law: HER BUDGET IS UNRESTRICTED. The operator never sees a context wall.
// The working transcript stays whole in the session store; only what is SENT
// to a provider gets fitted to that provider's window: keep system + first
// user turn + newest tail, compact the middle with a truthful stub. Nothing
// is destroyed — compaction affects the outbound payload only.
const CHAR_PER_TOKEN = 3.6;              // conservative for code+prose mix
// Warm model→context-window map, refreshed opportunistically from the model
// registry's merged catalog. fitContextToProvider is sync, so it reads this.
const WARM_CTX = new Map();
function warmContextWindows(){
  try{
    const registry = require('./model-registry');
    Promise.resolve(registry.getAllModels()).then(all=>{
      for(const rec of (all||[])){
        const cl = rec && rec.context_length|0;
        if(cl>0) WARM_CTX.set(rec.id, cl);
      }
    }).catch(()=>{});
  }catch{}
}
warmContextWindows();
function estimateTokens(s){ return Math.ceil(String(s||'').length / CHAR_PER_TOKEN); }

function fitContextToProvider(fullMessages, opts){
  try{
    // Reserve room for tools schema + this turn's output + safety margin.
    const reserve = 4000 + (Array.isArray(opts && opts.tools) ? opts.tools.length * 350 : 0);
    const registry = (()=>{ try{ return require('./model-registry'); }catch{ return null; } })();
    let budget = Infinity;
    if(registry && typeof registry.getCachedModels === 'function'){
      // Sync consult of the registry's warm merged cache (dynamic catalog
      // populates it on first getAllModels()). Unknown model → generous
      // default that fits most modern windows.
      const hit = WARM_CTX.get(opts.model || '');
      if(hit > 0) budget = Math.floor(hit * CHAR_PER_TOKEN * 0.85) - reserve;   // char budget, 15% headroom
    }
    if(!isFinite(budget)){
      // Unknown model → generous default that fits most modern windows.
      budget = Math.floor(96000 * CHAR_PER_TOKEN);
    }
    let total = fullMessages.reduce((n,m)=>n+estimateTokens(m.content),0);
    if(total*CHAR_PER_TOKEN <= budget) return fullMessages;   // fits — untouched

    // Compact oldest-middle first: always keep [0]=system, [1]=first user,
    // and the last KEEP_TAIL messages verbatim — but NOTHING is exempt from
    // the per-message hard cap below, including system/first-user/tail.
    const KEEP_TAIL = 8;
    const HARD_MSG_CAP = Math.max(20000, Math.floor(budget/3));
    const capMsg = m => {
      let content = String(m.content||'');
      if(content.length <= HARD_MSG_CAP) return m;
      const headLen = Math.floor(HARD_MSG_CAP*0.7), tailLen = HARD_MSG_CAP - headLen - 120;
      return { role:m.role, content:
        content.slice(0,headLen)
        + '\n[...TRUNCATED ' + (content.length-HARD_MSG_CAP) + ' chars to fit model window — full original retained in session history...]\n'
        + (tailLen>0 ? content.slice(-tailLen) : '') };
    };
    const msgs = fullMessages.slice();
    const head = msgs.splice(0, 2).map(capMsg);        // system + first user (capped)
    const tail = msgs.splice(Math.max(0, msgs.length - KEEP_TAIL)).map(capMsg);
    const charsOf = arr => arr.reduce((n,m)=>n+String(m.content||'').length,0);
    let midBudget = budget - charsOf(head) - charsOf(tail);
    const STUB = '[compacted: earlier turn omitted to fit model window — full transcript retained in session]';
    if(midBudget < STUB.length + 500){                 // extreme case: shrink tail to last 2 verbatim
      const t2 = tail.slice(-2);
      midBudget += charsOf(tail) - charsOf(t2);
      return head.concat([{ role:'user', content: STUB }], t2);
    }
    // Greedy oldest-first: keep whole middle messages while they fit; on the
    // first overflow, emit one truthful marker and drop the remainder (all
    // still present in the session store — nothing destroyed).
    const mid = [];
    let closed = false;
    for(const m of msgs){
      if(closed) continue;
      const capped = capMsg(m);
      const len = String(capped.content||'').length;
      if(len <= midBudget){ midBudget -= len; mid.push(capped); }
      else { closed = true; }
    }
    const out = head.concat(mid);
    out.push({ role:'user', content: closed ? STUB : '' });
    if(!closed) out.pop();                             // everything fit — no marker needed
    return out.concat(tail);
  }catch{ return fullMessages; }                       // orchestration must never crash a turn
}

async function* agentTurn({ messages, model, provider, opts = {} }) {
  const llm = require('./llm-provider');
  // Mission envelope: the operator's composer selections for THIS turn.
  // Advisory in the prompt, enforced at the dispatch gate in runAgent.
  const { envelope, toolContext } = envelopeContext(opts);
  const systemPrompt = buildSystemPrompt({ model, ...opts })
    + (envelope ? '\n\n' + ENVELOPE.toPromptBlock(envelope) : '');

  // Strip tool_call_id from historical tool-result messages.
  // MiniMax validates tool_call_id against the CURRENT streaming session only.
  // Previous-turn IDs are stale and cause 400 "tool id(X) not found" errors.
  // We keep the content so the LLM still sees what tools returned.
  const fullMessages = fitContextToProvider([
    { role: 'system', content: systemPrompt },
    ...messages.map(msg => {
      if (msg.role === 'tool') {
        // eslint-disable-next-line no-unused-vars
        const { tool_call_id, ...rest } = msg;
        return rest; // drop tool_call_id from history
      }
      return msg;
    }),
  ], opts);

  let buffer = '';
  let stream = null;
  let chatOpts = null; // hoisted: harvested for __providerAttempts after the consume loop
  // ENVELOPE PIN PARITY (2026-08-26): the composer's mission envelope carries
  // the operator's provider choice; a direct agentTurn call with no top-level
  // provider/model must honor it, or every envelope-pinned turn silently
  // downgrades to AUTO.
  if (!provider && opts && opts.envelope) {
    const _envProvider = (ENVELOPE ? ENVELOPE.normalize(opts.envelope) : opts.envelope).provider;
    if (_envProvider && _envProvider !== 'auto') {
      // envelope uses composer names ('claude'); the chat layer expects wire
      // provider ids ('anthropic') — same alias table llm-provider applies.
      let _llm = null; try { _llm = require('./llm-provider'); } catch { /* keep raw */ }
      provider = (_llm && typeof _llm.normalizeProviderName === 'function')
        ? _llm.normalizeProviderName(_envProvider)
        : _envProvider;
    }
  }
  const autoMode = !model && (!provider || provider === 'auto');
  try {
    // Failover parity: unpinned (AUTO) turns route through streamChatAuto so a
    // dead provider fails over mid-turn instead of killing the exec turn.
    // MANUAL pins keep the direct streamChat lane.
    const chatFn = autoMode && typeof llm.streamChatAuto === 'function'
      ? llm.streamChatAuto.bind(llm)
      : llm.streamChat.bind(llm);
    chatOpts = {
      model: model || undefined,
      provider: provider || undefined,
      temperature: opts.temperature ?? 0.2,
      maxTokens: opts.maxTokens ?? 4096,
      thinkLevel: opts.thinkLevel, // composer slider → adapter translation (mapThinkParams)
      tools: opts.noTools ? undefined : opts.tools,
      // An explicit AUTO envelope is an operator choice to route, not an
      // invitation to re-adopt a persisted manual pin inside streamChatAuto.
      __explicitAuto: opts.__explicitAuto === true
        || provider === 'auto'
        || !!(opts.envelope && opts.envelope.provider === 'auto'),
      allowPartialFailover: (!provider || provider === 'auto') && model ? false : (!!autoMode || (!provider && !model)), // exec turn: better partial answer than hard death — but NEVER on any manual pin (provider OR model)
      failClosedManual: !!(provider && provider !== 'auto') || !!model, // MANUAL PIN FAIL-CLOSED LAW: explicit provider OR explicit model = pinned
      emitProviderEvents: true,
      signal: opts.signal,
    };
    stream = autoMode
      ? chatFn(fullMessages, chatOpts, opts.providerRuntime || {})
      : chatFn(fullMessages, chatOpts);
    // NOTE: __providerAttempts is stamped by streamChatAuto onto chatOpts at
    // generator COMPLETION (llm-provider.js:1498) — reading it here would
    // always see undefined. The stamp is harvested after the for-await loop
    // below (see PROVIDER ATTEMPTS HARVEST).
  } catch (e) {
    yield { type: 'error', error: e.message };
    return;
  }

  // Accumulate structured tool calls with their MiniMax-assigned IDs
  const structuredCalls = [];

  // KEEP-WORKING LAW (2026-08-25): the consume loop is wrapped so a direct-lane
  // candidate that dies BEFORE emitting anything (invalid model id / 4xx /
  // dead provider) falls through to streamChatAuto instead of ending the turn.
  // Guards:
  //  - zero-output only: any consumed chunk sets _consumedAnything and a
  //    mid-stream death after partial output surfaces as an error (AUTO's own
  //    allowPartialFailover handles its internal resets).
  //  - MANUAL stays MANUAL: when a manual override armed this turn, the direct
  //    lane result is authoritative — no silent re-route.
  let _consumedAnything = false;
  const _consume = async function* (src) {
    const { filterVisibleStream } = require('./stream-thinking-filter');
    for await (const chunk of filterVisibleStream(src)) {
      _consumedAnything = true;
      if (chunk.type === 'tool-call') {
        // Structured tool call from streamChatOpenAI — has id, tool, args
        structuredCalls.push({
          tool: chunk.tool,
          args: chunk.args,
          id: chunk.id || null,
          raw: JSON.stringify({ tool: chunk.tool, args: chunk.args })
        });
        continue;
      }
      if (chunk.content) {
        buffer += chunk.content;
        yield { type: 'token', content: chunk.content, model: chunk.model, provider: chunk.provider || null };
      }
      // FAILOVER EVIDENCE LAW (2026-08-26): routing meta events must survive
      // the consume loop so terminal receipts/telemetry see the failover chain
      // (from/to/reason/statusCode) instead of only the served tokens.
      else if (chunk && typeof chunk.type === 'string' &&
               ['provider-failover', 'provider-retry-reset', 'provider-served'].includes(chunk.type)) {
        yield chunk;
      }
      // Do not break on a transport's done marker: streamChatAuto finalizes
      // its successful attempt chain only when the generator itself reaches
      // completion. Early return here erased the receipt we later harvest.
    }
  };
  try {
    yield* _consume(stream);
  } catch (_directErr) {
    const _manualArmed = !!(opts && opts.__manualOverrideApplied);
    // MANUAL PIN FAIL-CLOSED LAW (2026-08-26): an operator-selected
    // provider/model NEVER silently re-routes through streamChatAuto. Manual
    // means pinned: 429/500/timeout/unavailable => report and stop. The
    // keep-working AUTO fallback below may only fire for preference-hint
    // lanes (no hard pin), never for an explicit provider pin.
    const _hardPin = !!(chatOpts && ((chatOpts.provider && chatOpts.provider !== 'auto') || chatOpts.model));
    if (autoMode || _manualArmed || _consumedAnything || _hardPin || typeof llm.streamChatAuto !== 'function') {
      yield { type: 'error', error: _directErr && _directErr.message ? _directErr.message : String(_directErr) };
      return;
    }
    console.error('[agent-loop] [keep-working] direct candidate failed pre-output:', _directErr && _directErr.message, '— re-entering via streamChatAuto');
    // RECEIPT TRUTH LAW (2026-08-25): the failed direct candidate must appear
    // in the routing receipt's attempted chain. Stamp it onto
    // __providerAttempts so the harvest below (and RR.buildReceipt) records
    // attempt[0]=failed preference + attempt[1]=served AUTO candidate, and
    // mark the turn as a keep-working fallback so routing_mode reflects AUTO.
    chatOpts.__providerAttempts = [{
      provider: model ? String(model).split('/')[0] : null,
      model: model || null,
      ok: false,
      reason: String(_directErr && _directErr.message || 'pre-output failure').slice(0, 200),
      failureClass: 'requested-model-failed',
      started_at: Date.now(), ended_at: Date.now(),
    }];
    chatOpts.__keepWorkingFallback = true;
    chatOpts.model = undefined;
    chatOpts.provider = undefined;
    try {
      yield* _consume(llm.streamChatAuto(fullMessages, chatOpts, opts.providerRuntime || {}));
    } catch (_autoErr) {
      yield { type: 'error', error: _autoErr && _autoErr.message ? _autoErr.message : String(_autoErr) };
      return;
    }
  }

  // PROVIDER ATTEMPTS HARVEST: streamChatAuto stamps the attempt chain on
  // chatOpts only when its generator runs to completion. Copy it onto opts so
  // terminal telemetry in unified_api.js sees one canonical receipt shape.
  if (chatOpts && Array.isArray(chatOpts.__providerAttempts)) {
    opts.__providerAttempts = chatOpts.__providerAttempts;
  }

  // Fallback: also try text extraction for providers that put tool calls in content
  const { calls: textCalls, text } = extractToolCalls(buffer);
  // Merge: prefer structured calls (with IDs), add text calls that aren't already captured
  const seenTools = new Set(structuredCalls.map(c => c.tool));
  const mergedCalls = [
    ...structuredCalls,
    ...textCalls.filter(c => !seenTools.has(c.tool))
  ];
  // RECEIPT TRUTH LAW (2026-08-26): turn-done carries the served provider and
  // the full attempt chain so terminal telemetry / receipts don't depend on
  // opts mutation surviving. Last successful attempt = served provider.
  const _attempts = (opts && Array.isArray(opts.__providerAttempts)) ? opts.__providerAttempts : null;
  const _servedAttempt = _attempts ? _attempts.filter(a => a && a.ok).slice(-1)[0] : null;
  // Pinned lanes (direct streamChat) never stamp __providerAttempts — the pin
  // itself is the served identity.
  const _pinProvider = (typeof provider !== 'undefined' && provider) ? provider : undefined;
  yield { type: 'turn-done', text, calls: mergedCalls, fullContent: buffer,
    provider: (_servedAttempt ? _servedAttempt.provider : undefined) || _pinProvider || (chatOpts && chatOpts.provider),
    providerAttempts: _attempts || [] };
}

/**
 * Run the full agent loop: send user prompt, stream tokens, execute
 * tool calls, send results back, repeat until LLM is done.
 *
 * Yields events the CLI can render:
 *   { type: 'token',     content }      - streaming token
 *   { type: 'text',      content }      - non-tool text from the LLM
 *   { type: 'tool-call', tool, args }   - LLM wants to call a tool
 *   { type: 'tool-result', tool, ok, content/error }
 *   { type: 'turn',      turn, maxTurns } (null means no operator-supplied limit)
 *   { type: 'done',      turns, totalContent }
 *   { type: 'error',     error }
 */
async function* runAgent({ prompt, history = [], model, provider, opts = {} }) {
  // Explicit operator prohibition is a capability boundary for this run:
  // omit provider tools and never dispatch model-emitted tool calls.
  opts.noTools = !!opts.noTools || !!(explicitlyForbidsTools && explicitlyForbidsTools(prompt));
  if (opts.noTools) opts.tools = [];
  else if (opts.tools === undefined) opts.tools = DEFAULT_AGENT_TOOLS;
  // ── ReplyStatusService: stamp a requestId + conversationId for this turn.
  // Caller may pass opts.requestId (idempotent retries / resends). Otherwise
  // we mint one. Used by every reply.status.* event below.
  const REQ_ID    = String(opts.requestId || '').trim() || (require('crypto').randomUUID());
  const CONV_ID   = String(opts.sessionId   || opts.conversationId || 'ad-hoc').trim() || 'ad-hoc';
  const _status   = {
    svc:    REPLY_STATUS ? (REPLY_STATUS.getReplyStatusService ? REPLY_STATUS.getReplyStatusService() : null) : null,
    reqId:  REQ_ID,
    convId: CONV_ID,
    streamTickAccum: { input: 0, output: 0, cached: 0 },
    completeCalled: false,
    finalize: function (ok, usage) {
      // Idempotent: a turn may reach the done yield AND an error catch — we
      // reconcile + complete only once.
      if (this.completeCalled || !this.svc) return null;
      this.completeCalled = true;
      try {
        if (usage) this.svc.reconcileCost(this.reqId, usage);
        return this.svc.complete(this.reqId, !!ok);
      } catch (_) { return null; /* never let accounting break the caller */ }
    }
  };
  try {
    if (_status.svc) _status.svc.start(REQ_ID, CONV_ID);
  } catch { /* observability never breaks inference */ }
  // An iteration ceiling exists only when a caller passes an explicit
  // operator limit. Background work otherwise continues until completion,
  // interruption, or a genuine blocker.
  // No implicit mission turn ceiling: callers may pass maxTurns only when an
  // operator explicitly requested a bounded run.
  const maxTurns = opts.maxTurns == null ? Infinity : opts.maxTurns;
  function* unverifiedCompletion(reason, state = 'unverified') {
    if (MISSIONS) {
      try {
        MISSIONS.record({
          sessionId: opts.sessionId || null,
          prompt,
          envelope,
          startedAt: new Date(runStartedAt).toISOString(),
          durationMs: Date.now() - runStartedAt,
          model: servedByModel || model || null,
          provider: servedByProvider || provider || null,
          toolCalls: toolSequence,
          result: '',
          error: reason,
          status: state === 'blocked' ? 'blocked' : 'unverified',
          completionGate: { ok: false, retries: completionGateRetries,
            issues: [{ code: 'COMPLETION_NOT_VERIFIED', message: reason }] },
          missionId: opts.missionId || ('m_' + (opts.sessionId || 's') + '_' + runStartedAt),
        });
      } catch { /* durable recovery evidence must not break the caller */ }
    }
    yield { type: 'operation-blocked', state: state.toUpperCase(), reason, capsuleId: capId() };
    yield { type: 'done', turns: turn, totalContent: '', ok: false, status: state,
      reason, completionBlocked: true, provider: servedByProvider || provider || null,
      providerAttempts, providerFailovers, capsuleId: capId() };
  }
  function* interruptedCompletion() {
    const reason = 'operator interrupted the run before completion';
    if (MISSIONS) {
      try {
        MISSIONS.record({
          sessionId: opts.sessionId || null, prompt, envelope,
          startedAt: new Date(runStartedAt).toISOString(), durationMs: Date.now() - runStartedAt,
          model: servedByModel || model || null, provider: servedByProvider || provider || null,
          toolCalls: toolSequence, result: '', error: reason, status: 'interrupted',
          completionGate: { ok: false, retries: completionGateRetries,
            issues: [{ code: 'OPERATOR_INTERRUPTED', message: reason }] },
          missionId: opts.missionId || ('m_' + (opts.sessionId || 's') + '_' + runStartedAt),
        });
      } catch { /* interruption evidence is best-effort */ }
    }
    yield { type: 'interrupted', reason, capsuleId: capId() };
    yield { type: 'done', turns: turn, totalContent: '', ok: false, status: 'interrupted',
      completionBlocked: true, reason, provider: servedByProvider || provider || null,
      providerAttempts, providerFailovers, capsuleId: capId() };
  }
  const messages = [...history];
  if (prompt) messages.push({ role: 'user', content: effectiveExecutionPrompt(prompt, history) });
  let totalContent = '';
  let turn = 0;
  const heldClaimStates = new Set();
  const noToolRetryStates = new Set();
  let completionGateRetries = 0;
  // Same envelope the prompt describes — this copy is the enforced one.
  const { envelope, toolContext } = envelopeContext(opts);
  // Session state passed into the system prompt for every turn.
  // This is the canonical answer to "is this the first message?"
  // ── Memory recall (before the model sees anything) ──────────────────────
  // The memory system existed, was healthy, and was never called by the turn
  // path — zero references to the gateway in this file. Recall relevant durable
  // memories and put them in front of the model, then record the exchange at
  // the end. Failure here degrades to no-memory; it never breaks the turn.
  // Settings owns HOW memory behaves; the composer scope owns HOW FAR this
  // mission may reach. The narrower of the two wins.
  const memCfg = MEMCFG
    ? MEMCFG.effective(envelope && ENVELOPE ? ENVELOPE.memoryReach(envelope) : null)
    : { enabled: true, limit: 5, dejaVu: true, write: { conversations: true } };

  if (MEMORY && prompt && memCfg.enabled && memCfg.limit > 0 && memCfg.layers.length) {
    try {
      const recalled = await MEMORY.recall({ query: prompt, limit: memCfg.limit, layers: memCfg.layers });
      const items = (recalled && recalled.items) || [];
      if (items.length) {
        const lines = items.map(i => `- ${String(i.content ?? i.text ?? '').slice(0, 300)}`).join('\n');
        messages.unshift({
          role: 'user',
          content: `[recalled memory — things you already know about this operator/project]\n${lines}\n[end memory]`,
        });
        yield { type: 'memory', phase: 'recalled', count: items.length };
      }
    } catch { /* memory down — carry on without it */ }
  }

  // ── Déjà Vu: recognise the shape before spending tokens on it ──────────
  // Evidence only. It informs the model; steering and the ToolRuntime gate
  // still decide what may actually run.
  if (DEJAVU && prompt && memCfg.enabled && memCfg.dejaVu) {
    try {
      const dv = DEJAVU.match({ intent: prompt });
      if (dv.matched) {
        const routes = dv.continuations.length
          ? `Historically the next step was: ${dv.continuations.map(c => `${c.action} (${Math.round(c.confidence * 100)}%)`).join(', ')}.`
          : '';
        messages.unshift({
          role: 'user',
          content: `[déjà vu — ${Math.round(dv.confidence * 100)}% match across ${dv.historicalRuns} comparable run(s), `
            + `${dv.verifiedRuns} verified]\nClosest prior route: ${(dv.closest.route || []).join(' > ') || 'n/a'} → ${dv.closest.outcome}. `
            + `${routes}\nThis is EVIDENCE, not permission — you must still justify each step, and every tool call is gated as normal.\n[end déjà vu]`,
        });
        yield { type: 'dejavu', confidence: dv.confidence, historicalRuns: dv.historicalRuns,
                verifiedRuns: dv.verifiedRuns, continuations: dv.continuations, closest: dv.closest };
      }
    } catch { /* recognition is an optimisation, never a blocker */ }
  }

  // ── AUTO-PLAN LAW (Eddie 2026-08-26): long-horizon WORK jobs plan first ──
  // When the classifier flags a long-horizon build inside an active WORK
  // session, run a dedicated PLAN phase: one LLM turn that must emit a
  // structured plan (steps/files/risks), then a local robustness gate. The
  // plan is injected into the conversation so execution turns follow it.
  // Planning NEVER runs outside WORK, and failure degrades to normal
  // execution — planning must never block a job that would have worked.
  const _planGate = { active: false };
  if (opts.workSessionActive && prompt && CLASSIFIER) {
    try {
      const lh = CLASSIFIER.assessLongHorizon(prompt);
      if (lh && lh.longHorizon) {
        _planGate.active = true;
        yield { type: 'plan', phase: 'detect', signals: lh.signals };
        const planSys = 'You are the planning module of an autonomous build agent. Produce a terse execution plan for this job. Output STRICT JSON only: {"steps":[{"n":1,"action":"...","tool_hint":"shell|write|none"}],"files":["..."],"risks":["..."],"verification":["..."]}. No prose outside JSON.';
        let planRaw = '';
        const llm = require('./llm-provider');
        for await (const ev of llm.streamChat(
          [{ role: 'system', content: planSys }, ...messages.map(m => ({ role: m.role, content: m.content }))],
          { model: opts.model, provider: opts.provider, temperature: 0.1, maxTokens: 1200 }
        )) {
          if (ev.type === 'content') planRaw += ev.text || '';
        }
        let plan = null;
        try {
          const jm = planRaw.match(/\{[\s\S]*\}/);
          if (jm) plan = JSON.parse(jm[0]);
        } catch { /* unparseable → degrade */ }
        const planOk =
          plan && Array.isArray(plan.steps) && plan.steps.length > 0 &&
          Array.isArray(plan.files) &&
          Array.isArray(plan.risks) &&
          Array.isArray(plan.verification) && plan.verification.length > 0;
        if (planOk) {
          yield { type: 'plan', phase: 'ready', steps: plan.steps.length, files: plan.files.length, risks: plan.risks.length };
          messages.push({
            role: 'user',
            content: `[AUTO-PLAN — verified structure, follow it]\n${JSON.stringify(plan, null, 1)}\n[end plan] Execute step 1 now.`,
          });
        } else {
          yield { type: 'plan', phase: 'degraded', reason: 'UNPARSEABLE_OR_INCOMPLETE' };
        }
        _planGate.active = false;
      }
    } catch (_planErr) {
      yield { type: 'plan', phase: 'degraded', reason: String(_planErr).slice(0, 120) };
      _planGate.active = false;
    }
  }


  opts.turnNumber = 1;
  // Repeat-call guard. Observed live: one "check the stack" prompt fired 47
  // tool calls with `tasklist` repeated 24x identically — the model re-asking
  // for data it already had. The system prompt says "avoid repeating", but a
  // prompt is advisory; this is the enforcement. Identical tool+args short-
  // circuits with a truthful pointer back to the result it already received.
  // Bounded retries when an action prompt produces zero tool calls.
  // Ordered execution trace for this run: [{tool, ok}] in the order they fired.
  const toolSequence = [];
  // DEEP EXECUTION PARITY: full step-result receipts for the checkpoint. A
  // provider failure between steps must not erase completed tool results —
  // this array is what lets the next attempt resume instead of restarting.
  const stepResults = [];
  // Goal-driven law: tool-declared obligations that force CONTINUE.
  const pendingFollowUps = [];
  // WORK-mode flag: completion critic only judges real execution missions.
  const executionMode = (opts.mode === 'work' || opts.executionIntent) ? 'work' : 'chat';
  const runStartedAt = Date.now();
  // Approval decisions taken during this run, for the mission record.
  const approvalLog = [];
  let servedByModel = null;
  let servedByProvider = null;
  const providerAttempts = [];
  const providerFailovers = [];
  // Run-level count of tools actually executed. Enforcement asks "did this RUN
  // do any real work?", not "did this turn?" — otherwise the final summarising
  // turn (which legitimately calls nothing) gets accused of doing nothing and
  // the model argues back: "I did call it — ls returned the listing".
  let executedToolCount = 0;
  opts.workspace = opts.workspace || process.cwd();
  opts.lastFailure = null;

  // ── Babysitter: state packet begins at the root request; drift tracking ──
  let bsPacket = null;
  if (BABYSITTER && prompt) {
    try {
      bsPacket = BABYSITTER.statePacket.beginFromTurn({
        prompt,
        intentClass: opts.intentClass || (executionMode === 'work' ? 'EXECUTE' : 'CHAT'),
        sessionId: opts.sessionId || null,
      });
    } catch { /* packet is best-effort */ }
  }
  const driftRecent = [];          // calls since last drift assessment
  let driftCallCount = 0;          // total gated tool calls this run
  const DRIFT_CHECK_EVERY = Number(process.env.PURPCLAW_DRIFT_CHECK_EVERY || 3);
  const filesTouchedRun = [];      // every file path seen in tool args

  // ── Personal model growth: capture the user prompt ──────────────────
  if (FEEDBACK && prompt) {
    FEEDBACK.capturePrompt(prompt, { provider, model, cwd: opts.cwd, turn: 0 });
  }

  // ── Self-introspection: if user asks "who are you", answer authoritatively ──
  if (prompt && /who are you|what are you|tell me about yourself|describe yourself/i.test(prompt)) {
    try {
      const { whoami, formatText } = require('./whoami');
      const self = await whoami();
      // Inject the formatted identity into the system prompt so the LLM
      // knows exactly what it is and can answer authoritatively.
      const selfDesc = `${self.name} v${self.version} — ${self.tagline}. ${self.motto}\n\n` +
        `I am an AI workstation OS. I have:\n` +
        `- ${Object.keys(self.surfaces).filter(k => self.surfaces[k].exists).length} active surfaces (${Object.keys(self.surfaces).filter(k => self.surfaces[k].exists).join(', ')})\n` +
        `- ${Object.keys(self.systems).filter(k => self.systems[k].status !== 'offline' && self.systems[k].status !== 'unknown').length} ready systems\n` +
        `- ${self.systems.tools.count} tools, ${self.systems.skills.count} skills\n` +
        `- ${self.systems.providers.count} providers\n\n` +
        `I can run agents, use tools, manage memory, route between providers, control spend, ` +
        `encrypt secrets, harvest files, run from a USB, and sign releases. ` +
        `The user should run \`purpclaw help\` to see available commands, or \`purpclaw doctor\` for system health.`;
      if (messages.length > 0 && messages[0].role === 'system') {
        // Append to existing system prompt
        messages[0].content += '\n\n' + selfDesc;
      } else {
        messages.unshift({ role: 'system', content: selfDesc });
      }
    } catch {}
  }

  // ── Idle engine: user is active ─────────────────────────────────────
  if (IDLE_ENGINE) IDLE_ENGINE.markActive('agent-loop');

  // ── Phase 3 — steering capsule: resolve BEFORE provider calls, recall,
  // planning, or tool routing (PURPCLAW_STEERING_RESOLVER_CONTRACT.md).
  // Every downstream event carries the capsuleId; enforcement happens at
  // the dispatch boundary below; DONE is blocked on unresolved conflicts.
  let capsule = null;
  if (STEER) {
    try {
      // A caller (chat lane, unified API) may pass a pre-resolved capsule so
      // the whole turn shares one resolution — no double resolve.
      capsule = opts.steeringCapsule || STEER.resolveForTurn({
        intent: 'chat',
        project: opts.project || null,
        taskId: opts.taskId,
        runId: opts.runId,
        rootDir: opts.rootDir,
        operatorOverrides: opts.operatorOverrides,
      });
      if (!opts.steeringCapsule) {
        opts.steeringPreamble = STEER.preamble(capsule);
      }
      yield {
        type: 'steering',
        capsuleId: capsule.capsuleId,
        activeRules: capsule.activeRules.length,
        unresolvedConflicts: capsule.unresolvedConflicts.length,
        sources: capsule.sourceManifest.length,
      };
    } catch (e) {
      // Steering must never break the loop; report and continue ungated.
      yield { type: 'steering', capsuleId: null, error: 'steering resolution failed: ' + e.message };
    }
  }
  const capId = () => (capsule ? capsule.capsuleId : undefined);

  // S4 — this turn is active; queued operator directives ride the next turn.
  if (PSTEER) PSTEER.turnStarted();

  while (turn < maxTurns) {
    if (opts.signal?.aborted) {
      try { _status.finalize(false); } catch (_) { /* never break */ }
      yield* interruptedCompletion();
      return;
    }
    turn++;

    // S4 — interrupt safe point: an operator interrupt abandons the turn
    // immediately; a queued directive is injected as the next user message.
    if (PSTEER) {
      const irq = PSTEER.pollInterrupt();
      if (irq.pending) {
        PSTEER.clearInterrupt();
        PSTEER.turnEnded();
        yield { type: 'interrupted', reason: irq.reason, turns: turn, capsuleId: capId() };
        try { _status.finalize(false); } catch (_) { /* never break */ }
        return;
      }
      const queued = PSTEER.dequeue();
      if (queued && queued.directive) {
        messages.push({ role: 'user', content: `[operator directive] ${queued.directive}` });
        yield { type: 'steer', directive: queued.directive, capsuleId: capId() };
      }
    }

    yield { type: 'turn', turn, maxTurns: Number.isFinite(maxTurns) ? maxTurns : null, capsuleId: capId() };
    opts.turnNumber = turn + 1;

    let turnText = '';
    const turnTokens = [];
    let toolCalls = [];
    for await (const ev of agentTurn({ messages, model, provider, opts })) {
      if (ev.type === 'token') {
        // Record the model that ACTUALLY served the turn, not the one requested
        // — with provider 'auto' the requested value is null and the mission
        // record would claim nothing ran it.
        if (ev.model) servedByModel = ev.model;
        if (ev.provider) servedByProvider = ev.provider;
        // ReplyStatusService: stream-tick. Providers do not emit per-token
        // counts, so we approximate from content length using the same
        // CHAR_PER_TOKEN ratio used by fitContextToProvider. Throttled so a
        // 10K-token answer doesn't fire 10K events.
        try {
          if (_status.svc && typeof ev.content === 'string' && ev.content.length) {
            const approxOut = Math.max(0, Math.ceil(ev.content.length / 3.6));
            _status.streamTickAccum.output += approxOut;
            // Throttle: emit at most every ~64 output-equivalent tokens OR
            // every ~16 raw chars — whichever hits first keeps the UI live
            // without flooding the bus.
            if (_status.streamTickAccum.output - _status._lastTickAt >= 64
                || _status.streamTickAccum.input + _status.streamTickAccum.output - (_status._lastTickRaw || 0) >= 16) {
              _status._lastTickAt  = _status.streamTickAccum.output;
              _status._lastTickRaw = _status.streamTickAccum.input + _status.streamTickAccum.output;
              _status.svc.onStreamTick(
                REQ_ID,
                0,                                                // input deltas unknown mid-stream
                approxOut,                                        // cumulative output so far
                0                                                 // cached deltas unknown mid-stream
              );
            }
          }
        } catch (_) { /* status accounting must never break streaming */ }
        // Hold user-visible text until completion/claim gates accept this turn.
        // This prevents intermediate drafts and unsupported completion claims
        // from reaching renderers before the loop decides whether to continue.
        turnTokens.push(ev);
        turnText += ev.content;
      } else if (ev.type === 'turn-done') {
        toolCalls = opts.noTools ? [] : ev.calls;
        if (ev.provider) servedByProvider = ev.provider;
        if (Array.isArray(ev.providerAttempts)) {
          providerAttempts.push(...ev.providerAttempts.map(attempt => ({ ...attempt, turn })));
        }
        if (ev.text && !ev.calls.length) {
          // Pure text turn, no tools
          messages.push({ role: 'assistant', content: ev.fullContent });
        }
      } else if (['provider-failover', 'provider-retry-reset', 'provider-served'].includes(ev.type)) {
        if (ev.type === 'provider-failover') providerFailovers.push({ ...ev, turn });
        if (ev.type === 'provider-served' && ev.provider) servedByProvider = ev.provider;
        // ReplyStatusService: stamp provider/model as soon as we know what
        // actually served the turn.
        try {
          if (_status.svc && (servedByProvider || servedByModel)) {
            _status.svc.setProvider(REQ_ID, servedByProvider || 'auto', servedByModel || model || null);
          }
        } catch (_) { /* never break the stream */ }
        yield { ...ev, capsuleId: capId() };
      } else if (ev.type === 'error') {
        // ReplyStatusService: complete with ok=false on inner-turn error.
        try { _status.finalize(false); } catch (_) { /* never break */ }
        yield ev;
        return;
      }
    }

    turnText = stripInternalNarration(turnText);
    completionCheck: if (!toolCalls.length) {
      // ── Tool-use enforcement (the real fix for "it just replies") ──────
      // The gate used to live AFTER the tool-execution loop, so this early
      // return made it dead code in exactly the case it exists for: the model
      // says "let me check that" and emits ZERO tool calls. Observed live:
      // `purpclaw ask "look in the E drive"` -> "done in 1 turn, 0 tool(s)".
      // Enforce here, before we can declare done, with a bounded retry.
      // Stall detection: even when tools already ran earlier in the mission,
      // a text-only turn that narrates FUTURE work ("let me run the test…")
      // means the loop is exiting mid-task. Observed live (DODX probe
      // 2026-08-24): 2 reads executed, then "Let me run the test…" as prose,
      // loop declared done, fixture never fixed. Retry only on that pattern —
      // a plain final summary must still be allowed to end the loop.
      const stalledIntent = /\b(let me|i'?ll|i will|going to|next i|now i(?:'ll| will))\b/i.test(turnText);
      let completionStatus = null;
      if (
        !opts.noTools && enforceToolUse &&
        (executedToolCount === 0 || stalledIntent)
      ) {
        const lastUser = [...messages].reverse().find(m => m.role === 'user');
        const enforcement = enforceToolUse({ toolCalls: [], reply: turnText }, lastUser?.content || prompt || '');
        if (enforcement?.forced_retry) {
          const noToolState = `${String(prompt || '').trim().toLowerCase()}\n${turnText.trim().toLowerCase()}`;
          if (noToolRetryStates.size && /\b(?:can't|cannot|unable|not able|no access|not available|won't)\b/i.test(turnText)) {
            try { _status.finalize(false); } catch (_) { /* never break */ }
            yield* unverifiedCompletion(`the agent could not perform the requested action: ${turnText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim().slice(0, 240)}`, 'blocked');
            return;
          }
          if (noToolRetryStates.has(noToolState)) {
            try { _status.finalize(false); } catch (_) { /* never break */ }
            yield* unverifiedCompletion('the agent repeated a no-tool response after the tool-use request; waiting for an actionable change');
            return;
          }
          noToolRetryStates.add(noToolState);
          messages.push({
            role: 'user',
            content: (executedToolCount === 0
              ? 'You did not call any tool, so nothing was actually checked. '
              : 'Your last reply described future work instead of doing it — the task is NOT complete. ')
              + 'Do not describe what you would do — do it now. Emit a tool call as a '
              + 'JSON line, e.g. {"tool": "shell", "args": {"command": "dir"}} or '
              + '{"tool": "ls", "args": {"path": "E:/"}}. If no tool can answer this, '
              + 'say plainly that it cannot be checked and why.',
          });
          yield { type: 'tool-enforcement', reason: enforcement.reason, capsuleId: capId() };
          continue; // retry the turn instead of finishing empty-handed
        }
      }
      // ── COMPLETION CRITIC (goal-driven law #1): in WORK mode, model text
      // ≠ done. When tools already executed but the reply still narrates
      // unverified intent, one bounded semantic judge decides CONTINUE vs
      // COMPLETE. Deterministic fast-checks run first (stalledIntent above);
      // this is the semantic backstop for "looks finished but isn't".
      if (
        executionMode === 'work' && executedToolCount > 0 &&
        /\b(should|need to|must|still|remaining|next step|not yet|verify|test)\b/i.test(turnText)
      ) {
        let verdict = null;
        try {
          const critic = await agentTurn({
            messages: [
              { role: 'user', content: 'You are a task-completion judge for an autonomous agent. '
                + 'ORIGINAL GOAL: ' + String(prompt || '').slice(0, 500) + '\n'
                + 'AGENT FINAL REPLY: ' + turnText.slice(0, 800) + '\n'
                + 'TOOLS EXECUTED: ' + executedToolCount + ' call(s): '
                  + toolSequence.map(t => t.tool).join(', ').slice(0, 200) + '\n'
                + 'Reply with exactly one JSON line: {"state":"COMPLETE"} or '
                + '{"state":"CONTINUE","reason":"<what remains>"} or '
                + '{"state":"BLOCKED","reason":"..."} or {"state":"NEEDS_USER","question":"..."}. No other text.' },
            ],
            model, provider,
            opts: { ...opts, noTools: true },
          });
          for await (const ev of critic) {
            if (ev.type === 'text' && ev.text) verdict = (verdict || '') + ev.text;
          }
        } catch (error) {
          try { _status.finalize(false); } catch (_) { /* never break */ }
          yield* unverifiedCompletion(`completion critic unavailable: ${error && error.message || error}`);
          return;
        }
        let parsed = null;
        try { parsed = JSON.parse(String(verdict).match(/\{[\s\S]*?\}/)?.[0] || '{}'); } catch {}
        if (!parsed || !['COMPLETE', 'CONTINUE', 'BLOCKED', 'NEEDS_USER'].includes(parsed.state)) {
          try { _status.finalize(false); } catch (_) { /* never break */ }
          yield* unverifiedCompletion('completion critic returned an empty or unrecognized verdict');
          return;
        }
        if (parsed && parsed.state === 'CONTINUE' && parsed.reason) {
          messages.push({ role: 'assistant', content: turnText });
          messages.push({
            role: 'user',
            content: '[completion-judge] Your goal is NOT complete: ' + String(parsed.reason).slice(0, 300)
              + '. Perform the next concrete operation now.',
          });
          yield { type: 'assistant-progress', reason: 'completion-critic', detail: parsed.reason.slice(0, 120), turn, capsuleId: capId() };
          continue;
        }
        // A blocked or user-dependent result is a truthful terminal receipt,
        // not verified completion.
        if (parsed && (parsed.state === 'BLOCKED' || parsed.state === 'NEEDS_USER')) {
          completionStatus = { state: parsed.state, reason: parsed.reason || parsed.question || null };
          yield { type: 'operation-blocked', ...completionStatus, capsuleId: capId() };
        }
      }
      // ── Babysitter: DONE-vs-CLAIMED_DONE + re-anchor ──────────────────
      // Deterministic first: execution-claim-gate checks the reply against
      // the evidence trail. Then re-anchor compares output/files vs root.
      if (!BABYSITTER && executedToolCount > 0 && turnText && !turnText.includes('[babysitter]')) {
        try { _status.finalize(false); } catch (_) { /* never break */ }
        yield* unverifiedCompletion('execution claim gate dependency is unavailable');
        return;
      }
      if (BABYSITTER && executedToolCount >= 0 && turnText && !turnText.includes('[babysitter]')) {
        try {
          const claimEvidence = toolSequence.map((t, i) => BABYSITTER.claimGate.evidenceEntry(
            t.tool, t.args || t.arguments || {},
            { ok: t.ok !== false, ...(t.result && typeof t.result === 'object' ? t.result : {}) },
            i));
          const claim = BABYSITTER.claimGate.evaluate({
            prompt: String(prompt || ''),
            reply: turnText,
            evidence: claimEvidence,
          });
          if (!claim.ok) {
            const heldState = `${turnText.trim().toLowerCase()}\n${JSON.stringify(toolSequence.map(t => [t.tool, t.ok, t.args || {}]))}`;
            if (heldClaimStates.has(heldState)) {
              try { _status.finalize(false); } catch (_) { /* never break */ }
              yield* unverifiedCompletion('the same unsupported completion claim repeated without new evidence');
              return;
            }
            heldClaimStates.add(heldState);
            completionGateRetries++;
            yield { type: 'completion-gate', ok: false, retry: completionGateRetries,
              issues: claim.issues || [], capsuleId: capId() };
            const proofCalls = BABYSITTER.claimGate.postconditionCalls
              ? BABYSITTER.claimGate.postconditionCalls(claim, claimEvidence)
              : [];
            if (proofCalls.length) {
              messages.push({ role: 'assistant', content: turnText });
              messages.push({ role: 'user', content: BABYSITTER.claimGate.correctionMessage(claim) });
              toolCalls = proofCalls.map(call => ({ ...call, raw: JSON.stringify({ tool: call.tool, args: call.args }) }));
              break completionCheck;
            }
            messages.push({ role: 'assistant', content: turnText });
            messages.push({ role: 'user', content: claim.correctionMessage
              || '[claim-gate] Your completion claim lacks supporting tool evidence. '
              + 'Either perform the action with a real tool call now, or state plainly that it was not done.' });
            yield { type: 'babysitter-claim-verdict', ok: false, issues: claim.issues, capsuleId: capId() };
            continue;
          }
          if (claim.ok) {
            yield { type: 'completion-ready', ok: true, retries: completionGateRetries, capsuleId: capId() };
            yield { type: 'babysitter-claim-verdict', ok: true, capsuleId: capId() };
          }
        } catch (error) {
          try { _status.finalize(false); } catch (_) { /* never break */ }
          yield* unverifiedCompletion(`claim gate unavailable: ${error && error.message || error}`);
          return;
        }

        // Re-anchor: advisory normally; blocking only when a mission packet exists.
        try {
          const anchor = BABYSITTER.reAnchor({
            rootRequest: bsPacket || { text: prompt, intentClass: opts.intentClass },
            finalContent: turnText,
            filesTouched: filesTouchedRun,
          });
          yield { type: 'babysitter-re-anchor', ok: anchor.ok, score: anchor.score, reason: anchor.reason, capsuleId: capId() };
          if (!anchor.ok && bsPacket) {
            messages.push({ role: 'user', content: '[babysitter] Re-anchor failed (' + anchor.reason
              + '). Answer the ORIGINAL request: "' + String(bsPacket.rootRequest.text).slice(0, 200) + '"' });
            continue;
          }
        } catch (error) {
          if (bsPacket) {
            try { _status.finalize(false); } catch (_) { /* never break */ }
            yield* unverifiedCompletion(`mission re-anchor unavailable: ${error && error.message || error}`);
            return;
          }
        }
      }

      // LLM didn't ask for any tools; we're done — unless steering says otherwise.
      // ── Phase 3 — DONE gate: unresolved conflicts require operator escalation.
      if (STEER && capsule) {
        const blocked = STEER.completionBlocked(capsule);
        if (blocked) {
          if (idleScheduler) idleScheduler.touch('agent-loop-steering-blocked');
          else if (IDLE_ENGINE) IDLE_ENGINE.markIdle('agent-loop-steering-blocked');
          if (PSTEER) PSTEER.turnEnded();
          // ReplyStatusService: terminal event for the turn. Without this,
          // renderers watching reply.status.* never see closure when steering
          // blocks completion — they see steering-blocked yield but the
          // service's state stays at 'thinking' until TTL.
          try { _status.finalize(false); } catch (_) { /* never break */ }
          yield { type: 'steering-blocked', capsuleId: capsule.capsuleId, conflicts: blocked };
          return;
        }
      }
      const visibleText = turnText
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/^(?:\s*\n)+/, '');
      totalContent = visibleText;
      if (visibleText) {
        const lastToken = turnTokens[turnTokens.length - 1] || {};
        yield { ...lastToken, type: 'token', content: visibleText };
      }
      // ── Idle engine: session complete, beast wakes (debounced) ──────
      if (idleScheduler) idleScheduler.touch('agent-loop-done');
      else if (IDLE_ENGINE) IDLE_ENGINE.markIdle('agent-loop-done');
      if (PSTEER) PSTEER.turnEnded();
      // Record the exchange so the next session can recall it. Durable archive
      // + spine; failure never blocks completion.
      if (MEMORY && prompt && totalContent && memCfg.enabled && memCfg.write.conversations !== false) {
        try {
          await MEMORY.record({
            layer: 'episodic', kind: 'conversation',
            // Store the ANSWER, not the machinery: reasoning and raw tool JSON
            // make memories unsearchable noise.
            content: { text: `User asked: ${String(prompt).slice(0, 400)}\nAgent answered: ${
              String(totalContent)
                .replace(/<think>[\s\S]*?<\/think>/g, '')
                .replace(/\{\s*"tool"\s*:\s*"[^"]*"\s*,\s*"args"\s*:\s*\{[^{}]*\}\s*\}/g, '')
                .replace(/\s+/g, ' ').trim().slice(0, 800)
            }` },
            scope: { user: 'operator', session: opts.sessionId || null },
            source: 'agent-loop',
          });
        } catch { /* memory down — the answer still stands */ }
      }
      // Déjà Vu: record the execution SHAPE (ordered tools + outcome), not just
      // the narrative, so future runs can recognise this pattern.
      if (DEJAVU && toolSequence.length && memCfg.enabled && memCfg.dejaVu) {
        try {
          await DEJAVU.record({
            intent: prompt, sequence: toolSequence,
            session: opts.sessionId || null, durationMs: Date.now() - runStartedAt,
          });
        } catch { /* recognition is an optimisation, never a blocker */ }
      }
      // Durable mission record. Missions previously lived in an in-process Map
      // and vanished on restart, which left the system unable to say what it
      // had actually done. Best-effort: never fail a completed turn over it.
      if (MISSIONS) {
        try {
          const missionEvidence = {
            files: Object.fromEntries(toolSequence
              .filter(t => t.ok === true && (t.args?.path || t.args?.file || t.result?.path)
                && typeof (t.result?.content || t.result?.stdout) === 'string')
              .map(t => [t.args?.path || t.args?.file || t.result.path, t.result.content || t.result.stdout])),
            logs: toolSequence.filter(t => t.ok === true && t.result && typeof t.result === 'object')
              .map(t => ({ tool: t.tool, output: t.result.content || t.result.stdout || '', exitCode: t.result.exitCode })),
            urls: toolSequence.filter(t => t.ok === true && /browser_(?:open|observe)|^(?:open|navigate)$/i.test(t.tool))
              .map(t => ({ url: t.args?.url || t.result?.url || null, content: t.result?.content || t.result?.observation || null, status: t.result?.status })),
          };
          MISSIONS.record({
            sessionId: opts.sessionId || null, prompt, envelope,
            startedAt: new Date(runStartedAt).toISOString(),
            durationMs: Date.now() - runStartedAt,
            model: servedByModel || model || null,
            provider: servedByProvider || provider || (envelope && envelope.provider) || null,
            providerAttempts,
            providerFailovers,
            toolCalls: toolSequence, approvals: approvalLog,
            result: totalContent,
            evidence: missionEvidence,
            completionGate: { ok: true, retries: completionGateRetries },
            // Mission completed naturally — clear any recovery_pending checkpoint
            // left from per-step persistence so restart-resume doesn't re-fire.
            status: completionStatus ? 'blocked' : 'complete',
            missionId: opts.missionId || ('m_' + (opts.sessionId || 's') + '_' + runStartedAt),
          });
        } catch { /* history is best-effort */ }
      }
      // ── Envelope Autopilot: run the claim cycle over the turn's own
      // completion claim. The reply IS the claim summary; toolSequence is the
      // evidence. Verified → committed to spine; held → recorded as
      // autopilot_hold with issues. Best-effort, never blocks completion.
      if (AUTOPILOT && turnText) {
        try {
          const cycle = AUTOPILOT.runClaim({
            summary: String(turnText).replace(/<think>[\s\S]*?<\/think>/g, '').slice(0, 300),
            evidence: toolSequence.map((t, i) => ({
              tool: t.tool, args: t.args || {}, result: { ok: t.ok === true },
            })),
            layer: 'episodic', kind: 'turn_claim',
            scope: { user: 'operator', session: opts.sessionId || null },
          });
          yield { type: 'autopilot-claim-cycle', committed: cycle.result.committed,
            reason: cycle.result.reason, issues: (cycle.verification && cycle.verification.issues) || [],
            capsuleId: capId() };
        } catch { /* autopilot is an optimisation, never a blocker */ }
      }
      yield { type: 'done', turns: turn, totalContent,
        ok: !completionStatus,
        status: completionStatus ? 'blocked' : 'complete',
        completionBlocked: !!completionStatus,
        provider: servedByProvider || provider || (envelope && envelope.provider) || null,
        providerAttempts, providerFailovers, capsuleId: capId() };
      // ReplyStatusService: reconcile + complete on natural turn end. We
      // synthesise an estimated usage from accumulated text (provider-truth
      // usage isn't surfaced through agentTurn today; that gap is owned by
      // a separate Phase 2.1 fix in lib/llm-provider.js). Until then the
      // receipt is honest: costConfidence='estimated', no observedCostUsd.
      try {
        const approxOut = Math.max(0, Math.ceil(totalContent.length / 3.6));
        _status.finalize(!completionStatus, {
          inputTokens: 0,
          outputTokens: approxOut,
          totalTokens: approxOut,
          estimatedCostUsd: 0
        });
      } catch (_) { /* never break */ }
      return;
    }

    // LLM wants to call tools — execute them, append results to messages
    messages.push({ role: 'assistant', content: turnText + toolCalls.map(c => c.raw).join('\n') });
    for (const call of toolCalls) {
      if (opts.signal?.aborted) {
        try { _status.finalize(false); } catch (_) { /* never break */ }
        yield* interruptedCompletion();
        return;
      }
      // ── Phase 3 — steering gate BEFORE any dispatch path (routed or
      // legacy) and BEFORE the tool-call event, so listeners never see a
      // denied action as callable. One law, deterministic denial.
      if (STEER && capsule) {
        const denial = STEER.gateTool(capsule, call.tool, call.args);
        if (denial) {
          yield { type: 'tool-result', tool: call.tool, id: call.id || null, ok: false, error: denial.error, code: 'STEERING_DENIED', capsuleId: capsule.capsuleId };
          messages.push({ role: 'user', content: `[${call.tool}] ${denial.error}` });
          // No onToolStarted/Finished pair here: the tool was rejected at the
          // gate before dispatch, so it never ran. ReplyStatusService counters
          // reflect executed tools only — denying a tool is a receipt event,
          // not a runtime event.
          continue;
        }
      }

      executedToolCount++;
      // ReplyStatusService: tool started. Fired for every dispatched call,
      // including paths that will be denied downstream. Mirrors EV.tool('start')
      // at receiptCallId — ReplyStatusService is the per-turn UI counter;
      // EV.tool is the cross-session forensic receipt.
      try { if (_status.svc) _status.svc.onToolStarted(REQ_ID); } catch (_) { /* never break */ }
      // ── Babysitter: track touched files; assess drift every N calls ──
      try {
        const _bsArgs = call.args || {};
        for (const k of ['path', 'file', 'filePath', 'target', 'cwd']) {
          if (typeof _bsArgs[k] === 'string' && _bsArgs[k]) filesTouchedRun.push(_bsArgs[k]);
        }
        driftRecent.push({ tool: call.tool, args: _bsArgs });
        driftCallCount++;
        if (BABYSITTER && bsPacket && driftCallCount % DRIFT_CHECK_EVERY === 0) {
          const packet = BABYSITTER.statePacket.get(bsPacket.missionId);
          const assessment = BABYSITTER.drift.assess({
            rootText: (packet && packet.rootRequest && packet.rootRequest.text) || prompt,
            intentClass: (packet && packet.rootRequest && packet.rootRequest.intentClass)
              || opts.intentClass || (executionMode === 'work' ? 'EXECUTE' : 'CHAT'),
            recentCalls: driftRecent,
            stats: { toolCallsTotal: driftCallCount, nextActions: (packet && packet.nextActions || []).length, turn },
          });
          if (assessment.drift) {
            yield { type: 'babysitter-drift', score: assessment.score, flags: assessment.flags, capsuleId: capId() };
            messages.push({ role: 'user', content: `[babysitter] SCOPE DRIFT detected (${assessment.score}/100): `
              + assessment.flags.join('; ') + '. Re-anchor to the original request: "'
              + String((packet && packet.rootRequest && packet.rootRequest.text) || prompt).slice(0, 200) + '"' });
          }
          driftRecent.length = 0;
        }
      } catch { /* drift is advisory, never fatal */ }
      // Record the ORDER tools ran in. Déjà Vu matches execution prefixes
      // (A→B→C) against history, which is impossible if only the prompt and the
      // final answer are kept. Result status is filled in below.
      toolSequence.push({ tool: call.tool, ok: null, args: call.args || {} });

      yield { type: 'tool-call', tool: call.tool, args: call.args, capsuleId: capId() };
      const _toolStart = Date.now();

      // ── MID-LOOP REVOCATION (P0 #5): before executing each step, check
      // whether the origin lease was revoked. Revocation must take effect
      // immediately — between steps, not after the loop finishes.
      if (toolContext.executionLease && toolContext.executionLease.revoked) {
        const msg = 'LEASE_REVOKED: operator revoked execution authority mid-mission. '
          + 'Completed step results are preserved in the mission checkpoint; '
          + 'no further tools will execute.';
        yield { type: 'lease-revoked', tool: call.tool, executedSteps: toolSequence.length, capsuleId: capId() };
        messages.push({ role: 'user', content: `[system] ${msg}` });
        // Synthesize from what we have instead of dying silently.
        break;
      }

      // ── Personal model growth: capture tool call ──────────────────
      if (FEEDBACK) FEEDBACK.captureToolCall(call.tool, call.args, { provider, model, turn });

      // ── Phase 3: try Control Router first (deterministic, native-first)
      // Per LIVE_REPO_INTEGRATION_AUDIT.md: native drivers get priority over MCP fallback.
      // If no driver claims this tool, fall through to the legacy TOOLS.invoke.
      let result;
      // ── Canonical receipt: tool.start fires BEFORE invocation so a live
      // supervisor sees the tool actually running (enables timeout/cancel
      // representation). complete/failed fire after execution below.
      let receiptCallId = null;
      try {
        const EV = require('./events');
        receiptCallId = (call && (call.id || call.call_id)) || `al-${turn}-${executedToolCount}`;
        EV.tool('start', Object.assign({ call_id: receiptCallId, tool: call.tool, args_hash: JSON.stringify(call.args || {}).slice(0, 200) }, { session_id: opts.sessionId || null, turn }));
      } catch { /* receipt must never break execution */ }

      // Access gate BEFORE dispatch: the control router bypasses TOOLS.invoke,
      // so checking inside invoke alone would leave routed tools ungoverned.
      const verdict = envelope && ENVELOPE
        ? (() => {
            try {
              const descriptor = TOOLS.getDescriptor ? TOOLS.getDescriptor(call.tool) : null;
              return require('./permission-manager').evaluate(toolContext.permissionProfile, call.tool, {
                mcp: descriptor && descriptor.mcp,
                annotations: descriptor && descriptor.annotations,
                operatorInitiated: toolContext.operatorInitiated === true,
              });
            }
            catch { return null; }
          })()
        : null;

      // Review rung: 'ask' has to actually ask. It used to be treated as yes
      // for operator-initiated calls, which made Review indistinguishable from
      // Full System. Queue a real approval, tell the surface, and wait for a
      // human. Read Only stays a hard deny; Agent Actions and Full System are
      // unaffected because their profiles return allow/defer, not ask.
      let approval = null;
      // Review asks about everything mutating; Agent Actions asks only about
      // the irreversible/system-level set in the `trusted` profile. Full System
      // never reaches here (its profile returns allow for everything).
      if (verdict && verdict.action === 'ask'
          && (envelope.access === 'review' || envelope.access === 'agent-actions')) {
        try {
          const REMOTE = require('./remote-approvals');
          const q = REMOTE.queue({
            tool: call.tool, args: call.args,
            context: { sessionId: opts.sessionId || null, accessLabel: toolContext.accessLabel },
            ttlSeconds: opts.approvalTtlSeconds || 300,
          });
          yield { type: 'approval-request', requestId: q.requestId, tool: call.tool,
                  args: call.args, expiresAt: q.expiresAt, capsuleId: capId() };
          approval = await REMOTE.wait(q.requestId, { timeoutMs: (opts.approvalTtlSeconds || 300) * 1000 });
          approvalLog.push({ tool: call.tool, requestId: q.requestId, decision: approval.decision });
          yield { type: 'approval-resolved', requestId: q.requestId, tool: call.tool,
                  decision: approval.decision, capsuleId: capId() };
        } catch (e) {
          // No approval transport reachable — refuse rather than silently run.
          approval = { decision: 'denied', notes: 'approval transport unavailable: ' + e.message };
        }
      }

      if (opts.signal?.aborted) {
        try { _status.finalize(false); } catch (_) { /* never break */ }
        yield* interruptedCompletion();
        return;
      }

      if (verdict && verdict.action === 'deny') {
        result = { ok: false, code: 'ACCESS_DENIED',
          error: `${call.tool} is not permitted at access level "${toolContext.accessLabel}". Raise the access level in the composer to allow it.` };
      } else if (approval && approval.decision !== 'approved') {
        result = { ok: false, code: 'APPROVAL_' + String(approval.decision || 'denied').toUpperCase(),
          error: `${call.tool} was not approved (${approval.decision}${approval.notes ? ': ' + approval.notes : ''}). `
               + `Switch the composer to Agent Actions or Full System to run without prompts.` };
      } else if (ROUTED) {
        const routed = await ROUTED.tryRoutedDispatch(call.tool, call.args, toolContext);
        if (routed !== null) {
          result = routed;
        } else {
          result = await TOOLS.invoke(call.tool, call.args, toolContext);
        }
      } else {
        result = await TOOLS.invoke(call.tool, call.args, toolContext);
      }
      // Security boundary: the trusted driver/tool layer may briefly hold raw
      // credentials, but every downstream consumer receives only this scrubbed
      // shape (receipts, feedback, events, checkpoints, UI, and model context).
      result = SECRET_REDACTOR.sanitizeToolResult(call.tool, result).result;
      const _execMs = Date.now() - _toolStart;

      // ── Canonical receipt completion: start was emitted BEFORE invocation
      // above (receiptCallId); only the terminal record belongs here.
      try {
        const EV = require('./events');
        const meta = { session_id: opts.sessionId || null, turn };
        if (result && result.ok) {
          EV.tool('complete', Object.assign({ call_id: receiptCallId, tool: call.tool, duration_ms: _execMs, ok: true, result_summary: String(result.code || 'ok') }, meta));
        } else {
          EV.tool('failed', Object.assign({ call_id: receiptCallId, tool: call.tool, duration_ms: _execMs, ok: false, error: String((result && (result.error || result.code)) || 'unknown error').slice(0, 200) }, meta));
        }
      } catch { /* receipt must never break execution */ }

      // ── TOOL EXECUTION RECEIPT (forensics law): every executed tool leaves
      // a durable line on the same sink the API uses (var/purp-api.log).
      try {
        const fsx = require('fs'), pathx = require('path');
        const logPath = pathx.join(__dirname, '..', 'var', 'purp-api.log');
        const resSize = JSON.stringify(result || {}).length;
        fsx.appendFileSync(logPath, `[${new Date().toISOString()}] [TOOL_RECEIPT] `
          + `tool=${call.tool} ok=${result&&result.ok?1:0} `
          + `code=${(result&&(result.code||(result.error?'ERR':'ok')))||'ok'} ms=${_execMs} bytes=${resSize} `
          + `session=${opts.sessionId||'?'} turn=${turn} step=${executedToolCount}\n`);
      } catch { /* receipt must never break execution */ }

      // ── Personal model growth: capture tool result ─────────────────
      if (FEEDBACK) FEEDBACK.captureToolResult(call.tool, result, { provider, model, turn });

      // Tools do not agree on a payload field: shell uses stdout, read uses
      // content, web-fetch/curl use body, others use text/output/message. This
      // only read content||stdout, so `web-fetch` (which returns {ok, status,
      // body}) handed the model an EMPTY result — the model concluded the fetch
      // failed and started escalating: retrying, spawning a builder, poking at
      // shell. Take the first field that actually carries the payload.
      const payload = (() => {
        for (const k of ['content', 'stdout', 'body', 'text', 'output', 'message', 'data', 'result']) {
          const v = result?.[k];
          if (typeof v === 'string' && v.length) return v;
          if (v && typeof v === 'object') { try { return JSON.stringify(v); } catch { /* fall through */ } }
        }
        if (result && typeof result === 'object') {
          const { ok, error, ...rest } = result;      // eslint-disable-line no-unused-vars
          const keys = Object.keys(rest);
          if (keys.length) { try { return JSON.stringify(rest); } catch { /* ignore */ } }
        }
        return '';
      })();
      // ── RESOURCE-HANDOFF LAW (P0-2): a tool payload is a REFERENCE, never
      // sludge welded into permanent history. Oversize output is preserved
      // whole on disk and the model receives a compact stub + path.
      let handedOff = payload;
      const PAYLOAD_CAP = 24000;
      if (payload.length > PAYLOAD_CAP) {
        try {
          const fs = require('fs'), osPath = require('path');
          const dir = osPath.join(__dirname, '..', 'var', 'tool-payloads');
          fs.mkdirSync(dir, { recursive: true });
          const ref = osPath.join(dir, `${Date.now().toString(36)}-${String(call.tool).replace(/[^a-z0-9_-]/gi, '_')}.txt`);
          fs.writeFileSync(ref, payload);
          handedOff = payload.slice(0, 2000)
            + `\n[… truncated ${payload.length} → 2000 chars. FULL OUTPUT PRESERVED AT: ${ref} — use read_file on that path to inspect specific sections.]`;
        } catch { /* sink down — fall back to hard truncation */
          handedOff = payload.slice(0, PAYLOAD_CAP) + '\n[… truncated]';
        }
      }
      // Close the trace entry for this call — Déjà Vu weights routes by whether
      // the steps actually worked, not merely that they ran.
      for (let i = toolSequence.length - 1; i >= 0; i--) {
        if (toolSequence[i].tool === call.tool && toolSequence[i].ok === null) {
          toolSequence[i].ok = result.ok !== false;
          if (result.ok === false && result.error) toolSequence[i].err = String(result.error).slice(0, 120);
          toolSequence[i].result = result; // full shape for claim-gate evidence
          break;
        }
      }
      yield { type: 'tool-result', tool: call.tool, id: call.id || null, ok: result.ok, content: payload, error: result.error, capsuleId: capId() };
      // ReplyStatusService: tool finished (success/error path).
      try { if (_status.svc) _status.svc.onToolFinished(REQ_ID); } catch (_) { /* never break */ }
      // ── Goal-driven law #2: harvest tool-declared obligations. A tool that
      // says followUp.required=true (or recoverable failure with suggestedNext)
      // is telling the loop "I am not terminal — more work remains."
      try {
        if (result.ok && result.followUp && result.followUp.required) {
          pendingFollowUps.push({ tool: call.tool, action: result.followUp.action || null });
        } else if (!result.ok && result.recoverable && Array.isArray(result.suggestedNext) && result.suggestedNext.length) {
          pendingFollowUps.push({ tool: call.tool, action: result.suggestedNext[0] });
        }
      } catch { /* malformed obligation — never block execution */ }
      // Capture last failure for the next-turn system prompt.
      if (!result.ok && result.error) {
        opts.lastFailure = `${call.tool}: ${String(result.error).slice(0, 200)}`;
      }

      // ── BABYSITTER: state packet roll-forward + scope-drift detection.
      try {
        if (BABYSITTER) {
          BABYSITTER.recordToolStep({
            prompt,
            tool: call.tool,
            ok: result.ok !== false,
            argsPreview: JSON.stringify(call.arguments || {}).slice(0, 300),
          });
        }
      } catch { /* babysitter telemetry must never break execution */ }

      // ── STEP RECEIPT + CHECKPOINT (P0 #6/#7): every completed tool step is
      // persisted immediately. A provider failure between steps must NOT erase
      // completed results or restart the mission — the next attempt resumes
      // from this checkpoint with prior step results already in hand.
      stepResults.push({ turn, tool: call.tool, ok: result.ok !== false,
                         error: result.error ? String(result.error).slice(0, 120) : null,
                         at: new Date().toISOString() });
      if (MISSIONS && opts.sessionId) {
        try {
          MISSIONS.begin({
            missionId: opts.missionId || ('m_' + (opts.sessionId || 's') + '_' + runStartedAt),
            sessionId: opts.sessionId || null,
            prompt: String(prompt || '').slice(0, 400),
            envelope,
            state: 'active',
            lease: toolContext.executionLease ? {
              executionId: toolContext.executionLease.executionId || null,
              source: toolContext.executionLease.source || null,
              action: toolContext.executionLease.action || null,
              revoked: !!toolContext.executionLease.revoked,
            } : null,
            stepsCompleted: stepResults.length,
            lastStep: stepResults[stepResults.length - 1],
            stepResults,
          });
        } catch { /* ledger down — loop continues; receipts still ride SSE */ }
        yield {
          type: 'step-receipt', turn, tool: call.tool, ok: result.ok !== false,
          stepIndex: stepResults.length, capsuleId: capId(),
        };
      }
      // ── BUDGET BOUND (P0 #4b → UNRESTRICTED LAW): the operator's context is
      // never a refusal surface. An internal accountant must not wall off work.
      // Default: NO spend ceiling. Only an explicitly-passed opts.budgetTokens
      // acts as a soft checkpoint — and it COMPACTS (fitContextToProvider on
      // next turn) instead of aborting the loop.
      const budgetTokens = Number(opts.budgetTokens || 0);
      if (budgetTokens > 0 && totalContent.length > 0
          && (totalContent.length / 4) > budgetTokens * 0.8) {
        yield { type: 'budget-checkpoint', spentEstTokens: Math.round(totalContent.length / 4), budgetTokens, capsuleId: capId() };
        messages = fitContextToProvider(messages, { tools: opts.tools });   // compact, continue
      }
      // Send tool result as a user message with tool name + content.
      // This lets the LLM see what the tool returned without requiring tool_call_id
      // (which becomes stale/invalid across multi-turn boundaries with MiniMax).
      const toolContent = result.ok
        ? `[${call.tool}] ${handedOff || '(tool returned no output)'}`
        : `[${call.tool}] error: ${result.error}`;
      messages.push({ role: 'user', content: toolContent });
    }

    // ── Tool intent gate: if prompt needed tools but none were called, retry
    if (enforceToolUse) {
      const lastUserMsg = messages.filter(m => m.role === 'user').pop();
      const enforcement = enforceToolUse({ toolCalls, reply: '' }, lastUserMsg?.content || '');
      if (enforcement?.forced_retry) {
        // Push the original text reply as a user message and retry
        if (enforcement.originalReply) {
          messages.push({ role: 'user', content: enforcement.originalReply });
        }
        continue; // retry this turn
      }
    }

    // ── TOOL FOLLOW-UP OBLIGATIONS (goal-driven law #2): a tool may declare
    // it is not terminal. followUp.required or recoverable failure forces
    // CONTINUE — Purp does not get to "reply and die" on an open obligation.
    if (pendingFollowUps.length) {
      const fu = pendingFollowUps.shift();
      messages.push({
        role: 'user',
        content: `[continuation] Tool "${fu.tool}" declared an open obligation (${fu.action || 'follow-up'}). `
          + `The user's goal is NOT yet satisfied. Perform the next concrete operation now; do not merely describe it.`,
      });
      yield { type: 'assistant-progress', reason: 'follow-up obligation', tool: fu.tool, turn, capsuleId: capId() };
      continue;
    }

    // Loop again with the updated messages
  }
  // This path is reachable only when a caller supplied an explicit maxTurns.
  // Preserve it as an incomplete receipt; never record counter exhaustion as
  // successful completion.
  // Spec: debounced 120s, no foreground pollution, skip if state unchanged.
  if (idleScheduler) idleScheduler.touch('agent-loop-end');
  else if (IDLE_ENGINE) IDLE_ENGINE.markIdle('agent-loop-max-turns');
  if (PSTEER) PSTEER.turnEnded();
  // Phase 3 — max-turns exit obeys the same completion gate.
  if (STEER && capsule) {
    const blocked = STEER.completionBlocked(capsule);
    if (blocked) {
      yield { type: 'steering-blocked', capsuleId: capsule.capsuleId, conflicts: blocked, maxTurnsHit: true };
      // ReplyStatusService: blocked-by-steering is a non-ok terminal — the
      // operator (not the model) decided to stop.
      try { _status.finalize(false); } catch (_) { /* never break */ }
      return;
    }
  }
  // Strip idle engine markers from totalContent before yielding done
  const cleanContent = typeof totalContent === 'string'
    ? totalContent.replace(/\[idle-engine[^\]]*\]/gi, '').replace(/Session ended/gi, '').replace(/◇ injected env[^\n]*/gi, '')
    : totalContent;
  yield { type: 'done', turns: turn, totalContent: cleanContent, maxTurnsHit: true,
    ok: false, status: 'incomplete', completionBlocked: true,
    provider: servedByProvider || provider || (envelope && envelope.provider) || null,
    providerAttempts, providerFailovers, capsuleId: capId() };
  // ReplyStatusService: complete with ok=false when the loop bailed at
  // maxTurns without the model actually finishing — the user will see a
  // receipt; the renderer knows the reason via maxTurnsHit.
  try { _status.finalize(false); } catch (_) { /* never break */ }
}

function effectiveExecutionPrompt(input, history = []) {
  if (!/^(?:go nuts|keep going|carry on|continue)(?: bro)?[!.\s]*$/i.test(String(input).trim())) return input;
  const previous = [...history].reverse().find(row => row.role === 'user');
  if (typeof previous?.content !== 'string' || !previous.content.trim()) return input;
  return 'Previous request for context only. Preserve all prior restrictions and require fresh approval for side effects.\n'
    + previous.content + '\nContinuation instruction: ' + input;
}
function stripInternalNarration(text) {
  return String(text ?? '').replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, '').trim();
}
const defaultNames = new Set(['read','write','edit','list','search','browser_observe','capability_list','capability_execute']);
const DEFAULT_AGENT_TOOLS = AGENT_TOOLS.filter(tool => defaultNames.has(tool.function.name));

module.exports = { effectiveExecutionPrompt, stripInternalNarration, DEFAULT_AGENT_TOOLS, runAgent, agentTurn, buildSystemPrompt, buildChatSystemPrompt, getAgentTools, extractToolCalls, AGENT_TOOLS, captureCorrection: (original, corrected, ctx) => FEEDBACK && FEEDBACK.captureCorrection(original, corrected, ctx) };


// ═══════════════════════════════════════════════════════════════════════════
// RECOVERED SURFACE (was uncommitted live code; rebuilt 2026-08-24 from
// session-verbatim reads after a bad checkout). Do not delete without reading
// PERSONA_CONTINUITY_AUDIT.md and SLASH_BINDING_RECEIPT.md first.
// ═══════════════════════════════════════════════════════════════════════════

/** Structured tool schemas for provider function-calling. */
function getAgentTools() {
  return TOOLS.list().map(t => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: t.inputSchema || { type: 'object', properties: {} },
    },
  }));
}

const PERSONA_VOICE = require('./persona-voice');

/**
 * Chat-mode system prompt: full PurpClaw identity + persona continuity +
 * session state + capability AWARENESS (no executable schemas).
 * Used by BOTH lanes (chat-fast + agent loop) so every routed model gets the
 * same soul — see PERSONA_CONTINUITY_AUDIT.md.
 */
function buildChatSystemPrompt(opts = {}) {
  const tools = TOOLS.list();
  const cwd = opts.cwd || process.cwd();
  const historyLen = opts.historyLength ?? 0;
  const turnNumber = opts.turnNumber ?? 1;
  const workspace = opts.workspace || cwd;

  // Capability inventory grouped by domain prefix — awareness, not schemas.
  const capabilityByDomain = {};
  for (const tool of tools) {
    const domain = (tool.name.includes('__') ? tool.name.split('__')[0]
                 : tool.name.includes('_')   ? tool.name.split('_')[0]
                 : 'core');
    if (!capabilityByDomain[domain]) capabilityByDomain[domain] = [];
    capabilityByDomain[domain].push(tool.name);
  }
  const domainLines = Object.entries(capabilityByDomain)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([domain, names]) => '  ' + domain + ': ' + names.slice(0, 8).join(', ') + (names.length > 8 ? ' …' : ''));
  const capabilityInventory = domainLines.length > 0
    ? '## Capability inventory\n' + domainLines.join('\n')
    : '';

  return [
    SYSTEM_PROMPT_BASE,
    '',
    PERSONA_VOICE.getPersonaVoice(),
    '',
    '# Session state',
    'Turn: ' + turnNumber + '  ·  prior user turns in this session: ' + historyLen,
    'Workspace: ' + workspace,
    'CWD: ' + cwd,
    '',
    capabilityInventory,
    '',
    '# Operator contract',
    'You are PurpClaw talking to your operator. Be a person: direct, warm, real.',
    'If the request needs action and you have callable capabilities, USE THEM.',
    'If the request is pure conversation, just talk. Minimum necessary action.',
    'Never claim work you did not do — execution truth comes from receipts.',
    opts.model ? '# Default model: ' + opts.model : '',
  ].filter(Boolean).join('\n');
}
