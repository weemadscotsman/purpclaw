'use strict';
/**
 * lib/commands/biteth-regenerate.js
 * ─────────────────────────────────────────────────────────────────────────────
 * purpclaw biteth regenerate [--yes] [--no]
 *
 * Rotate the Ed25519 signing key, re-sign the birth (Biteth) and adoption
 * certificates under fresh `certId`s, and archive the previous certs in
 * `certificates.json` under a `previous` slot so they remain inspectable.
 *
 * Why this exists: per spec §10 the signing key never leaves the device,
 * but it CAN be rotated locally. Operators may want to rotate after a
 * host rebuild, after a suspected leak, or just to confirm the
 * re-signing pipeline works end-to-end.
 *
 * TTY-aware: if stdin is not a TTY and --yes/--no is not given, defaults
 * to --no (refuse) so the command never silently destroys state.
 */

const path = require('path');
const fs = require('fs');
const readline = require('readline');
const crypto = require('crypto');

const registry = require(path.join(__dirname, '..', 'onboarding', 'certificate-registry'));
const signer = require(path.join(__dirname, '..', 'onboarding', 'certificate-signer'));

function _ask(question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise(resolve => {
        rl.question(question, answer => { rl.close(); resolve(answer.trim().toLowerCase()); });
    });
}

function _keyPath() { return signer.KEY_FILE; }
function _keyBackupPath() { return _keyPath() + '.bak'; }

function _atomicWrite(filePath, data) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = filePath + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, data, { encoding: 'utf8' });
    fs.renameSync(tmp, filePath);
}

async function run(args, ctx) {
    const { col, C, isTTY } = ctx;
    const autoYes = args.includes('--yes') || args.includes('-y');
    const autoNo  = args.includes('--no');

    const reg = registry.create();
    reg.loadRegistry();
    const oldBirth = reg.getBirth();
    const oldAdoption = reg.getAdoption();

    if (!oldBirth || !oldAdoption) {
        console.log(col(C.yellow,
            'CANNOT_REGENERATE: missing birth or adoption cert — run `purpclaw onboard` first.'
        ));
        return;
    }

    console.log('');
    console.log(col(C.cyan + C.bold, '  🔑  ROTATE SIGNING KEY + RE-SIGN CERTS'));
    console.log('');
    console.log(`  Old birth cert:    ${col(C.white, oldBirth.certId)}`);
    console.log(`  Old adoption cert: ${col(C.white, oldAdoption.certId)}`);
    console.log(`  Old key fp:        ${col(C.white, oldBirth.signingKeyFingerprint || '(none)')}`);
    console.log('');
    console.log(col(C.yellow,
        '  This will rotate <dataDir>/onboarding/signing-key.pem and re-sign both'
    ));
    console.log(col(C.yellow,
        '  certificates with fresh certIds. Old certs are archived in-place.'
    ));
    console.log('');

    let confirmed;
    if (autoYes) confirmed = true;
    else if (autoNo) confirmed = false;
    else if (!isTTY) {
        console.log(col(C.red,
            '  Non-interactive shell + no --yes/--no flag → refusing to rotate.'
        ));
        return;
    } else {
        const ans = await _ask('  Type YES to rotate: ');
        confirmed = (ans === 'yes' || ans === 'y');
    }

    if (!confirmed) {
        console.log(col(C.gray, '  ABORTED — no changes made.'));
        return;
    }

    // 1. Rotate key: move existing key aside (keep timestamp suffix for
    //    forensics), clear the signer's in-process cache so the next
    //    loadOrCreate() generates fresh.
    const keyPath = _keyPath();
    const backupPath = _keyBackupPath();
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const archiveKey = keyPath + '.archived-' + ts;
    try {
        if (fs.existsSync(keyPath)) fs.renameSync(keyPath, archiveKey);
        if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
    } catch (e) {
        console.log(col(C.red, `KEY_ROTATE_FAILED: ${e.message}`));
        return;
    }
    signer._resetCache();

    // 2. Force a fresh keypair by calling loadOrCreate (will generate since
    //    primary file is gone).
    let freshKey;
    try {
        freshKey = signer.loadOrCreate();
    } catch (e) {
        console.log(col(C.red, `KEY_GEN_FAILED: ${e.message}`));
        // Best-effort restore
        try { fs.renameSync(archiveKey, keyPath); } catch (_) {}
        return;
    }
    const newFp = freshKey.fingerprint;
    console.log(`  ${col(C.green, '✔')}  new key generated — fp ${col(C.white, newFp.slice(0, 16))}…`);

    // 3. Re-sign birth + adoption with the new key. Strip the signature,
    //    sign the canonical body with the freshly-loaded privateKey.
    function _resign(oldCert) {
        const body = { ...oldCert };
        delete body.signature;
        body.signingKeyFingerprint = newFp;
        // Fresh certId and issuedAt. Serial stays — it's a record id, not a
        // cryptographic one, and changing it would orphan audit references.
        body.certId = 'cert-' + body.kind + '-' + crypto.randomUUID();
        body.issuedAt = new Date().toISOString();
        const signature = signer.sign(body);
        return { ...body, signature };
    }

    const newBirth = _resign(oldBirth);
    const newAdoption = _resign(oldAdoption);
    // Adoption must reference the new birth cert so the chain stays intact.
    newAdoption.birthCertId = newBirth.certId;

    // 4. Update certificates.json: archive the previous pair under a
    //    `previous` slot, replace the live birth/adoption with the re-signed
    //    pair. We write directly (the registry's issue* is idempotent and
    //    refuses to overwrite — exactly the wrong behaviour for rotate).
    const REGISTRY_FILE = reg.REGISTRY_FILE;
    let raw;
    try { raw = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8')); }
    catch (_) { raw = { schemaVersion: '1.0.0', birth: null, adoption: null, updatedAt: null }; }

    const prevList = Array.isArray(raw.previous) ? raw.previous.slice() : [];
    prevList.push({
        archivedAt: new Date().toISOString(),
        archivedKeyPath: archiveKey,
        previousKeyFingerprint: oldBirth.signingKeyFingerprint || null,
        birth: oldBirth,
        adoption: oldAdoption,
    });

    const next = {
        schemaVersion: raw.schemaVersion || '1.0.0',
        birth: newBirth,
        adoption: newAdoption,
        previous: prevList,
        updatedAt: new Date().toISOString(),
    };

    try {
        _atomicWrite(REGISTRY_FILE, JSON.stringify(next, null, 2));
    } catch (e) {
        console.log(col(C.red, `REGISTRY_WRITE_FAILED: ${e.message}`));
        return;
    }

    console.log('');
    console.log(`  ${col(C.green, '✔')}  birth re-signed:    ${col(C.white, newBirth.certId)}`);
    console.log(`  ${col(C.green, '✔')}  adoption re-signed: ${col(C.white, newAdoption.certId)}`);
    console.log(`  ${col(C.green, '✔')}  old pair archived under .previous[${prevList.length - 1}]`);
    console.log(`  ${col(C.green, '✔')}  old key archived at ${col(C.white, archiveKey)}`);
    console.log('');
    console.log(col(C.gray,
        '  Verify with: purpclaw adoption show   &&   purpclaw biteth show'
    ));
    console.log('');
}

module.exports = { run };