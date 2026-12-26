'use strict';
/**
 * lib/commands/adoption-show.js
 * ─────────────────────────────────────────────────────────────────────────────
 * purpclaw adoption show
 *
 * Pretty-print the latest adoption certificate. Reads from the canonical
 * certificate registry (`lib/onboarding/certificate-registry.js`). Renders
 * all spec §1.4 fields plus the signing-key fingerprint.
 */

const path = require('path');
const registry = require(path.join(__dirname, '..', 'onboarding', 'certificate-registry'));

async function run(args, ctx) {
    const { col, C } = ctx;
    const reg = registry.create();
    reg.loadRegistry();
    const cert = reg.getAdoption();

    if (!cert) {
        console.log(col(C.yellow, 'NO_ADOPTION_CERT: run `purpclaw onboard` first.'));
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
        [ 'hostLabel',               cert.homeLabel || cert.hostLabel || null ],
        [ 'routingMode',             cert.routingMode || null ],
        [ 'privacyMode',             cert.privacyMode || null ],
        [ 'tvgPassed',               cert.tvgPassed === true ],
        [ 'birthCertId',             cert.birthCertId || null ],
        [ 'birthCertHash',           cert.birthCertHash || null ],
        [ 'adoptionDate',            cert.adoptionDate || null ],
        [ 'signingKeyFingerprint',   cert.signingKeyFingerprint || null ],
        [ 'signature (base64)',      cert.signature ? cert.signature.slice(0, 40) + '…' : null ],
    ];

    const verify = reg.verify(cert);
    console.log('');
    console.log(col(C.cyan + C.bold, '  📜  CERTIFICATE OF ADOPTION'));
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