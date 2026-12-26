'use strict';
/**
 * lib/commands/biteth-show.js
 * ─────────────────────────────────────────────────────────────────────────────
 * purpclaw biteth show
 *
 * Pretty-print the Biteth (Certificate of Birth) — same shape as
 * adoption-show but for the birth slot in the certificate registry.
 */

const path = require('path');
const registry = require(path.join(__dirname, '..', 'onboarding', 'certificate-registry'));

async function run(args, ctx) {
    const { col, C } = ctx;
    const reg = registry.create();
    reg.loadRegistry();
    const cert = reg.getBirth();

    if (!cert) {
        console.log(col(C.yellow, 'NO_BITETH_CERT: run `purpclaw onboard` first.'));
        return;
    }

    const lines = [
        [ 'certId',                  cert.certId ],
        [ 'serial',                  cert.serial ],
        [ 'kind',                    cert.kind ],
        [ 'issuedAt',                cert.issuedAt ],
        [ 'purpclawName',            cert.purpclawName || null ],
        [ 'operator',                cert.operatorDisplayName || cert.operator || null ],
        [ 'platform',                cert.platform || null ],
        [ 'hostLabel',               cert.hostLabel || null ],
        [ 'routingMode',             cert.routingMode || null ],
        [ 'memoryStatus',            cert.memoryStatus || null ],
        [ 'toolsStatus',             cert.toolsStatus || null ],
        [ 'privacyMode',             cert.privacyMode || null ],
        [ 'tvgPassed',               cert.tvgPassed === true ],
        [ 'purpclawVersion',         cert.purpclawVersion || null ],
        [ 'configuredProviders',     Array.isArray(cert.configuredProviders) && cert.configuredProviders.length
                                       ? cert.configuredProviders.join(', ') : '(none)' ],
        [ 'signingKeyFingerprint',   cert.signingKeyFingerprint || null ],
        [ 'signature (base64)',      cert.signature ? cert.signature.slice(0, 40) + '…' : null ],
    ];

    const verify = reg.verify(cert);
    console.log('');
    console.log(col(C.cyan + C.bold, '  🥚  BITETH — CERTIFICATE OF BIRTH'));
    console.log('');
    const labelW = Math.max(...lines.map(([k]) => k.length));
    for (const [k, v] of lines) {
        const padded = k.padEnd(labelW);
        console.log(`  ${col(C.gray, padded)}  ${col(C.white, String(v))}`);
    }
    console.log('');
    if (verify.ok) {
        console.log(col(C.green, '  ✔  signature verified against local signing key'));
    } else {
        console.log(col(C.yellow, `  !  signature verify: ${verify.reason}`));
    }
    console.log('');
}

module.exports = { run };