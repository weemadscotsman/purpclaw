'use strict';
/**
 * lib/commands/onboarding-resume.js
 * ─────────────────────────────────────────────────────────────────────────────
 * purpclaw onboarding resume [--from=<state>]
 *
 * Walk the canonical state machine forward one step. Already-passed gates are
 * not re-asked. If the machine is already COMPLETE, prints ALREADY_COMPLETE
 * and exits 0 without re-running anything.
 *
 * The actual interactive prompts (operator name, PurpClaw name, TVG gates,
 * etc.) still live in the canonical run-hatch driver; this command is the
 * non-blocking status walk: it advances one edge forward on demand so the
 * operator can observe state, and surfaces the next legal transition.
 */

const path = require('path');
const onboardingState = require(path.join(__dirname, '..', 'onboarding', 'onboarding-state'));

async function run(args, ctx) {
    const { col, C } = ctx;
    const fromArg = args.find(a => a.startsWith('--from='));
    const fromState = fromArg ? fromArg.split('=')[1] : null;

    let machine;
    let cur;
    try {
        machine = onboardingState.create();
        cur = machine.current();
    } catch (e) {
        console.log(col(C.yellow, `STATE_LOAD_ERROR: ${e.message}`));
        return;
    }

    if (cur.state === 'COMPLETE') {
        console.log(col(C.green, 'ALREADY_COMPLETE'));
        return;
    }

    const ed = machine.EDGES || onboardingState.EDGES;
    const allowed = ed[cur.state] || [];
    if (allowed.length === 0) {
        console.log(col(C.yellow, `TERMINAL_STATE: ${cur.state}`));
        return;
    }

    // --from override: caller is asserting "force from this state". Used by
    // recovery scripts; only honored if it matches the current state exactly.
    if (fromState && fromState !== cur.state) {
        console.log(col(C.yellow,
            `STATE_MISMATCH: requested --from=${fromState} but machine is at ${cur.state}`
        ));
        return;
    }

    const next = allowed[0];
    const result = machine.advance(next, 'resume: one-step forward walk');
    if (!result.ok) {
        console.log(col(C.red, `ADVANCE_REFUSED: ${result.reason}`));
        return;
    }

    console.log(col(C.cyan, `ADVANCED: ${cur.state} -> ${next}`));
    console.log(col(C.gray, `  next legal: ${(ed[next] || []).join(', ') || '(terminal)'}`));
}

module.exports = { run };