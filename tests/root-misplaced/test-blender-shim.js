#!/usr/bin/env node
/**
 * test-blender-shim.js
 * ═════════════════════
 * Node.js shim that emulates enough of blender's CLI to drive the
 * blender driver end-to-end without a real blender install.
 *
 * Usage: node test-blender-shim.js <blender-args>
 *
 * Supported (subset of real blender):
 *   --version                  → prints "Blender 4.0.0 ... build date: ... build hash: ..."
 *   --background <scene.blend> → background mode (consumes next arg as scene path)
 *   --factory-startup          → start with factory defaults
 *   --python-expr <expr>       → evaluate a JS expression and print stdout
 *                                (the driver probe uses bpy.app.version_string etc.)
 *   --python <script.js>       → execute a script file (records invocation)
 *   --render-output <path>     → write a tiny PNG to the path
 *   --render-format <fmt>      → PNG (real PNG) or anything else (JSON sidecar)
 *   --frame-start N --frame-end N → frame range
 */

'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function tinyPng(outPath) {
  // Build a minimal valid 1x1 PNG without external deps.
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);   // width
  ihdr.writeUInt32BE(1, 4);   // height
  ihdr.writeUInt8(8, 8);      // bit depth
  ihdr.writeUInt8(2, 9);      // color type RGB
  ihdr.writeUInt8(0, 10);     // compression
  ihdr.writeUInt8(0, 11);     // filter
  ihdr.writeUInt8(0, 12);     // interlace
  const idat = zlib.deflateSync(Buffer.from([0x00, 0xff, 0x00, 0x00])); // filter byte + green pixel
  const png = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, png);
}

// CRC32 (table-based, matches PNG spec)
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const argv = process.argv.slice(2);

if (argv[0] === '--version') {
  console.log('Blender 4.0.0');
  console.log('Build date: 2026-08-16 12:00:00 +0000');
  console.log('Build hash: abc123def456 (release)');
  process.exit(0);
}

// Parse args
let background = false;
let factory = false;
let scene = null;
let output = null;
let fmt = null;
let fstart = null;
let fend = null;
let pythonExpr = null;
let pythonScript = null;
const ns = {
  bpy: {
    app: { version_string: '4.0.0' },
    context: {
      scene: {
        name: 'Scene',
        render: { engine: 'BLENDER_EEVEE' },
      },
    },
    data: {
      objects: [
        { name: 'Cube' },
        { name: 'Light' },
        { name: 'Camera' },
      ],
    },
  },
  json: JSON,
};

let i = 0;
while (i < argv.length) {
  const a = argv[i];
  if (a === '--background') {
    background = true;
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) { scene = argv[i + 1]; i += 2; continue; }
    i++;
  } else if (a === '--factory-startup') { factory = true; i++; }
  else if (a === '--python-expr') { pythonExpr = argv[i + 1] || ''; i += 2; }
  else if (a === '--python') { pythonScript = argv[i + 1] || ''; i += 2; }
  else if (a === '--render-output') { output = argv[i + 1] || ''; i += 2; }
  else if (a === '--render-format') { fmt = argv[i + 1] || 'PNG'; i += 2; }
  else if (a === '--frame-start') { fstart = parseInt(argv[i + 1] || '1', 10); i += 2; }
  else if (a === '--frame-end') { fend = parseInt(argv[i + 1] || '1', 10); i += 2; }
  else { i++; }
}

if (pythonExpr != null) {
  // Emulate bpy just enough for the probe test
  const stmt = [
    `const bpy = ns.bpy;`,
    `const json = JSON;`,
    `const sys = { stdout: { write: (s) => process.stdout.write(s) } };`,
    pythonExpr,
  ].join('\n');
  try {
    eval(stmt);
  } catch (e) {
    console.error(`SHIM: python-expr failed: ${e.message}`);
    process.exit(1);
  }
  process.exit(0);
}

if (pythonScript != null) {
  if (!fs.existsSync(pythonScript)) {
    console.error(`SHIM: script not found: ${pythonScript}`);
    process.exit(2);
  }
  const marker = pythonScript + '.shim-invoked';
  fs.writeFileSync(marker, `invoked at ${new Date().toISOString()}\nbackground=${background} factory=${factory} scene=${scene}\n`);
  // Run the script in the bpy namespace
  const src = fs.readFileSync(pythonScript, 'utf8');
  try {
    const fn = new Function('bpy', 'sys', 'json', src);
    fn(ns.bpy, { stdout: { write: (s) => process.stdout.write(s) } }, JSON);
  } catch (e) {
    console.error(`SHIM: script execution failed: ${e.message}`);
    process.exit(3);
  }
  process.exit(0);
}

if (output != null) {
  // Collapse blender's "output_####.png" frame-number pattern
  let out = output.replace(/[#]+/g, '');
  if (!out) out = output + '.png';
  if (fmt && fmt.toUpperCase() === 'PNG') {
    tinyPng(out);
  } else {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ scene, output: out, format: fmt, frame_start: fstart, frame_end: fend }, null, 2));
  }
  process.exit(0);
}

process.exit(0);
