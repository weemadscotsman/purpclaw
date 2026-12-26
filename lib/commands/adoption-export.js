'use strict';
/**
 * lib/commands/adoption-export.js
 * ─────────────────────────────────────────────────────────────────────────────
 * purpclaw adoption export <path>
 *
 * Default `<path>` is `./adoption-cert.{jpg|pdf}`. If no extension is given
 * the command falls back to JPG. JPG is a JSON cert-frame (the canonical
 * artifact); PDF is a hand-rolled single-page PDF.
 *
 * Pure orchestration: reads the cert via the canonical registry, hands it
 * off to `certificate-export.js`, writes the bytes to disk.
 */

const path = require('path');
const fs = require('fs');
const registry = require(path.join(__dirname, '..', 'onboarding', 'certificate-registry'));
const certExport = require(path.join(__dirname, '..', 'onboarding', 'certificate-export'));

function _defaultPath(arg, ext) {
    if (arg) return path.resolve(arg);
    return path.resolve(`./adoption-cert.${ext}`);
}

function _resolveExt(p, want) {
    const lower = p.toLowerCase();
    if (lower.endsWith('.pdf')) return { ext: 'pdf', outPath: p };
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return { ext: 'jpg', outPath: p };
    return { ext: want, outPath: p + (path.extname(p) ? '' : '.' + want) };
}

async function run(args, ctx) {
    const { col, C } = ctx;
    const target = args[0] || null;

    const reg = registry.create();
    reg.loadRegistry();
    const cert = reg.getAdoption();
    if (!cert) {
        console.log(col(C.yellow, 'NO_ADOPTION_CERT: run `purpclaw onboard` first.'));
        return;
    }

    // Decide format. Default ext requested = jpg (canonical frame).
    const want = 'jpg';
    const { ext, outPath } = target
        ? _resolveExt(target, want)
        : { ext: want, outPath: _defaultPath(null, want) };

    let result;
    if (ext === 'pdf') {
        result = certExport.exportAsPdf(cert, { title: 'Certificate of Adoption' });
    } else {
        result = certExport.exportAsJpg(cert, { title: 'Certificate of Adoption' });
    }

    if (!result || !result.ok) {
        console.log(col(C.red, `EXPORT_FAILED: ${result && result.reason || 'unknown'}`));
        return;
    }

    try {
        if (ext === 'pdf') {
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, result.bytes);
            console.log(col(C.green, `WROTE_PDF: ${outPath} (${result.bytes.length} bytes)`));
        } else {
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, JSON.stringify(result.frame, null, 2), 'utf8');
            console.log(col(C.green,
                `WROTE_JPG_FRAME: ${outPath} (mime=${result.mime}; ` +
                `paint to <canvas> then canvas.toDataURL("image/jpeg") to produce the actual JPG bytes)`
            ));
        }
    } catch (e) {
        console.log(col(C.red, `WRITE_FAILED: ${e.message}`));
    }
}

module.exports = { run };