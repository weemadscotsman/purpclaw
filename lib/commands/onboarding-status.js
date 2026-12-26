'use strict';
/**
 * lib/commands/onboarding-status.js
 * ─────────────────────────────────────────────────────────────────────────────
 * purpclaw onboarding status
 *
 * Read the canonical onboarding state machine and print a one-line summary.
 * Never throws. If state.json is missing or the machine cannot be loaded,
 * prints NOT_STARTED and exits 0 — this command is a read-only probe.
 */

const path = require('path');
const onboardingState = require(path.join(__dirname, '..', 'onboarding', 'onboarding-state'));

function _safeCurrent() {
    try {
        return onboardingState.create().current();
    } catch (_) {
        return null;
    }
}

async function run(args, ctx) {
    const { col, C } = ctx;
    const cur = _safeCurrent();
    if (!cur) {
        console.log(col(C.gray, 'NOT_STARTED'));
        return;
    }

    const operator = (cur.operator && (cur.operator.displayName || cur.operator.alias))
        || 'unset';
    const name = (cur.purpclaw && cur.purpclaw.name) || 'unset';
    const hatch = cur.hatchCompletedAt || 'null';
    const adoption = cur.adoptionCompletedAt || 'null';

    console.log(col(C.cyan,
        `${cur.state} | operator=${operator} | purpclaw=${name} | hatch=${hatch} | adoption=${adoption}`
    ));
}

module.exports = { run };