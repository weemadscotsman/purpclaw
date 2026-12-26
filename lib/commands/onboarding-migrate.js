'use strict';
/**
 * lib/commands/onboarding-migrate.js
 * ─────────────────────────────────────────────────────────────────────────────
 * purpclaw onboarding migrate
 *
 * Force-run the existing-install detector. By default the detector runs
 * idempotently at every /api/onboarding/state GET; this command exists
 * so an operator can (a) preview the verdict without mutating anything
 * via --detect-only, or (b) trigger a real migration run + read the
 * receipt.
 *
 * Never throws.
 */

const path = require('path');
const migrate = require(path.join(__dirname, '..', 'onboarding', 'migrate'));

async function run(args, ctx) {
    const { col, C } = ctx;
    const detectOnly = (args || []).includes('--detect-only');

    let result;
    try {
        if (detectOnly) {
            result = { detect: migrate.detect(), receipt: migrate.showReceipt(), migrated: false, fromStatus: null, toStatus: null };
        } else {
            result = migrate.runIfNeeded();
        }
    } catch (e) {
        console.log(col(C.red, '✗ migration threw: ' + (e && e.message || e)));
        return;
    }

    const d = result.detect || migrate.detect();
    const r = result.receipt || migrate.showReceipt() || {};

    console.log(col(C.cyan, `detect: ${d.status} (${d.reason})`));
    if (result.migrated !== undefined) {
        console.log(col(C.gray, `migrated: ${result.migrated}  from: ${result.fromStatus || '-'}  to: ${result.toStatus || '-'}`));
    }
    if (r && r.actions && r.actions.length) {
        console.log(col(C.gray, 'actions:'));
        for (const a of r.actions) console.log(col(C.gray, '  - ' + a));
    }
    if (r && (r.fieldsCopied || []).length) {
        console.log(col(C.gray, 'fieldsCopied: ' + r.fieldsCopied.join(', ')));
    }
    if (r && (r.fieldsFilled || []).length) {
        console.log(col(C.gray, 'fieldsFilled: ' + r.fieldsFilled.join(', ')));
    }
    console.log(col(C.gray, `receipt: ${migrate.RECEIPT_FILE}`));
}

module.exports = { run };
