# PURP implementation and review queue

Review snapshot for 27 December 2026. This list distinguishes shipped capability from work being evaluated. No automatic release, no changes to pinned inference, no private archive uploads.

## Discovery and providers

- [x] Import 1,636 unique Hugging Face model records, 28 provider descriptions, 40 API model IDs, 88 Spaces, 92 Ollama entries, 14 playgrounds, 13 local tools and 1,383 leaderboard records. Keep quantization links, family/base, size, score, license, dates and route hints where supplied.
- [x] Read public model configuration files. Record the declared position limit and field for 1,485 IDs. Leave 151 limits unknown. Never use a base model guess as a serving limit.
- [x] Expose a paged search and category filter under Providers and the model command. Use /model community models gemma, /model community providers or /model community show followed by an exact ID. Use /model list for the separate live routing list.
- [x] Probe public model listings without sending prompts or keys. Five HTTP 200 lists, one failed connection, one separate Gradio integration. Fifteen exact endpoint model ID matches. A public listing cannot establish working inference, price, latency or data retention.
- [ ] Refresh gated or missing configurations where permitted. Validate modality, runtime token budget, hardware and licenses per model before enabling it.
- [ ] Add opt-in adapters and perform consented inference checks with nonprivate inputs. Require independent pricing checks. Never give a provider credentials for a different host or add a community service to AUTO solely from a list.
- [ ] Benchmark hardware-compatible downloads locally. No model weights are bundled. Test Android catalogue sync with offline rollback and retention of local files.

Data adapted from [Awesome Uncensored AI APIs by @RitOnchain](https://github.com/RitOnchain/awesome-uncensored-ai-apis/tree/c1a8244494d16abfa6f78d595d749330a14154ee), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Classification and rankings are upstream claims. Changes include schema consolidation, model configuration data and public discovery checks. Individual models have their own licenses. Config source for each row is https://huggingface.co/{id}/resolve/{contextRevision}/config.json when available. Listing membership was checked on 27 December 2026.

## Tools, plugins and automation

- [x] Expose optional compact MCP discovery and sequential execution. Start the existing MCP server with PURPCLAW_MCP_COMPACT=1. Unset it to restore normal MCP. In compact mode the server lists search and execute, defaults to approved registered reads, checks permissions per step, and stops at the first error. A program is up to eight lines of the form \`await tools.read({"path":"README.md"});\`. Every line uses JSON arguments. A top-level "$previous" value receives the prior text. The interpreter accepts no arbitrary JavaScript, loops, remote MCP commands or unrestricted writes. Its 15 second budget is checked between steps and does not cancel an in-flight read.
- [x] Add an optional final report write through the same permission evaluator and ToolRuntime. The server owner must supply both a write-enabled MCP_INITIAL_PROFILE and PURPCLAW_MCP_REPORT_FILE set to one exact basename in the working directory. Use a fresh private workspace. The designated regular file can be overwritten. Only .txt, .md, .json and .csv are supported. No approval flags, subdirectories, links or additional writes. Check the file contents before returning verified.
- [x] Compare the MCP tool list in an isolated workspace. Normal mode returned 268 tools in 87,346 bytes and compact mode returned 2 tools in 833 bytes. The same two reads worked, the read-only profile blocked the write, and the write-enabled profile produced the expected report. These are transport measurements. Both paths used three client requests including discovery.
- [ ] Benchmark manifest and end-to-end token cost against baseline MCP including all calls. Investigate a separate isolated TypeScript worker for broader Code Mode, with cancellation, permissions and bounded output. Do not run untrusted scripts through an unrestricted child process.
- [x] Regression checks for repeat preview failures, unrelated turns and successful distinct runs. Require human review of inferred patterns under the default approval threshold.
- [x] Stage a complete compatible plugin tree from a local directory or GitHub owner/repo and optional tree URL. Validate the Git revision and blobs, relative paths, manifest, matching ID and entry file. Reject incomplete trees, links, collisions, existing targets and inherited grants. Limit installs to 512 files, 8 MB per file and 24 MB of source. Runtime dependencies require a v3 npm lock with pinned public registry tarballs and an offline cache. No package scripts, workspaces or project npm configuration. Files are installed disabled for inspection. Test data used a fixture transport.
- [ ] Validate real compatible upstream projects, dependency cache, health and license before activation. Support safe migrations, rollback, isolated builds, MCP discovery, per-grant revocation and retained user data. No arbitrary Git repository execution.
- [ ] Restore the widget host in the delivery tree, sandbox browser-compatible apps, handle native services via an approved local bridge, and prove state survives restart.
- [x] Add opt-in review of the existing local execution traces. Set PURPCLAW_REVIEW_TRACES=1 on the existing discovery process. Keep the flag off for ordinary scans. Only tool outcomes with explicit verification qualify as historical successes. The incremental cursor records tool names, times, sequence numbers, hashed identifiers and outcome flags. It skips unchanged files and drops deleted sources at the next scan. Historical findings cannot execute steps.
- [ ] Add twice-weekly local session review for corrections, recurring work, time sinks, and suggested reusable skills. Keep it separate from the six-hour repository health checks. Require explicit acceptance before scheduling an action.
- [ ] Evaluate Harness² in isolated replay using the existing EVOLVE pipeline. Preserve immutable safety policy and memory provenance. Compare held-out tasks with frozen weights, bound costs, require rollback and a reviewed PR.

## UI and acceptance

- [x] Wire MIT affectUI Tool Call Card (Clean) into web receipt surfaces. Keep failures and unconfirmed work distinct. Preserve inline statistics and defer verified state to a trace. Upstream source is flohoeller/affectui at 64f1fbe481f0584f4844852c01b8ec84bfe54caa. Local changes include a slower foreground timer, deferred rendering and unconfirmed outcome handling. See the license in the component directory.
- [x] Use Libraries.dev thinking-orbs after a two-second delay, the Transitions.dev free toast timing recipe, visible keyboard focus and reduced motion. No new ambient audio. Review images use public data or test fixtures.
- [x] Make status readable without relying on colour in the terminal. Check the native status panel at large font scale with Compose rendering.
- [ ] Verify every real tool, receipt, live session, approval, desktop start and responsive surface with the respective application running. Verify terminal accessibility across colour and no-colour environments.
- [ ] Review MotionSites, BoardUI, beUI, EvilCharts and Kobra against the existing visual design. Evaluate interactive heat maps and accessible real-data charts. Kobra sound requires an opt-in preference and must respect mute and voice capture. Identify the exact Bento and UI Art libraries before adding dependencies.
- [ ] HorizonX requires licensed exports. Do not redistribute restricted design source. Test any shader, carousel, image reveal, liquid metal or custom transition for frame budget and reduced motion.
- [ ] Run native physical-device tests against a signed, fingerprinted build before release. Preserve installed data, selected model, microphone cancellation, background controls and pet animation.
- [ ] Keep the S25 acceptance work open for the interrupted 20-step PURPFALL run, speech isolation, multitouch, quiet live website construction, seven-layer prompt evidence, PIMP model switch, studio gates, thermal and idle checks. Use receipts from the exact package.
- [ ] Maintain separate APK, EXE, web, CLI and TUI test results, sanitized screenshots, reproducible checks, baseline comparisons and rollback instructions. Require approval before release.


## Mobile input and remaining integration

- [x] Local Android source and focused JVM checks cover pointer-only targeting, named tap revalidation, editor caret navigation, text selection, spoken sequence parsing above 20 steps and stale revision filtering. These Android files stay in the mobile checkout. A green parser test does not prove that an app received input.
- [ ] Verify keyboard and pointer behavior on a physical receiver. Distinguish Android accessibility actions, actual pointer hover, hardware mouse buttons and keyboard events. Verify touch-down counts, wheel motion, drag and release, editor focus, selection, IME commit, layout, protected fields and instant cancellation. Preserve consent across local, hosted and paired targets.
- [ ] Preserve a single session lease, bounded long-run checkpoints, same-model typed results, immutable terminal receipts and recovery after ambiguous effects. Never replay a write to make a test pass.
- [ ] Verify all 34 Reaper states against production triggers and capture actual re-entry, speech, gesture, target, idle, interruption and reduced-motion behavior. Keep appearance independent from model selection.
- [ ] Retain the existing six-hourly checks, independent twice-weekly improvement review and explicit human release gate. No automatic release, upload of private history or model retraining.
