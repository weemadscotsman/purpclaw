#!/usr/bin/env python3
"""
test-blender-shim.py
════════════════════
Test shim for the blender driver. Emulates enough of blender's CLI
surface that the driver can be tested end-to-end without an actual
blender install.

Supported flags (subset of real blender):
  --version                  → prints "Blender <ver> ... build date: ... build hash: ..."
  --background <scene.blend> → background mode (consumes next arg as scene path)
  --factory-startup          → start with factory defaults (no scene)
  --python-expr <expr>       → evaluate a python expression and print stdout
  --python <script.py>       → execute a python script (the shim just records
                                the call and writes a marker file)
  --render-output <path>     → set render output (the shim writes a tiny PNG
                                to that path; <path> may end in #### for frame
                                number which the shim collapses to .png)
  --render-format <fmt>      → render format (PNG → real PNG, else JSON)
  --frame-start N --frame-end N → frame range

Unknown flags are silently consumed. Order matters for some flags.
"""

import os
import sys
import json
import datetime
import argparse
import struct
import zlib

# Build a minimal valid 1x1 PNG without external deps.
def tiny_png(path):
    sig = b'\x89PNG\r\n\x1a\n'

    def chunk(typ, data):
        return struct.pack('>I', len(data)) + typ + data + struct.pack('>I', zlib.crc32(typ + data) & 0xffffffff)

    ihdr = struct.pack('>IIBBBBB', 1, 1, 8, 2, 0, 0, 0)  # 1x1 RGB
    idat = zlib.compress(b'\x00\xff\x00\x00', 9)  # filter byte + green pixel
    png = sig + chunk(b'IHDR', ihdr) + chunk(b'IDAT', idat) + chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(png)


def main():
    args = sys.argv[1:]

    # --version
    if args and args[0] == '--version':
        print('Blender 4.0.0')
        print('Build date: 2026-08-16 12:00:00 +0000')
        print('Build hash: abc123def456 (release)')
        return 0

    # Walk args and dispatch
    background = False
    factory = False
    scene = None
    output = None
    fmt = None
    fstart = None
    fend = None
    python_expr = None
    python_script = None

    i = 0
    while i < len(args):
        a = args[i]
        if a == '--background':
            background = True
            if i + 1 < len(args) and not args[i+1].startswith('--'):
                scene = args[i+1]
                i += 2
                continue
            i += 1
        elif a == '--factory-startup':
            factory = True
            i += 1
        elif a == '--python-expr':
            python_expr = args[i+1] if i+1 < len(args) else ''
            i += 2
        elif a == '--python':
            python_script = args[i+1] if i+1 < len(args) else ''
            i += 2
        elif a == '--render-output':
            output = args[i+1] if i+1 < len(args) else ''
            i += 2
        elif a == '--render-format':
            fmt = args[i+1] if i+1 < len(args) else 'PNG'
            i += 2
        elif a == '--frame-start':
            fstart = int(args[i+1]) if i+1 < len(args) else 1
            i += 2
        elif a == '--frame-end':
            fend = int(args[i+1]) if i+1 < len(args) else 1
            i += 2
        else:
            i += 1

    # Execute what was requested
    if python_expr is not None:
        # Use a tiny namespace that emulates bpy well enough for the
        # probe test (blender.probe uses bpy.app.version_string, bpy.context.scene.name, bpy.data.objects)
        ns = {
            'bpy': type('bpy', (), {
                'app': type('app', (), {'version_string': '4.0.0'})(),
                'context': type('ctx', (), {
                    'scene': type('scene', (), {
                        'name': 'Scene',
                        'render': type('r', (), {'engine': 'BLENDER_EEVEE'})(),
                    })(),
                })(),
                'data': type('d', (), {
                    'objects': [type('o', (), {'name': 'Cube'})(),
                                 type('o', (), {'name': 'Light'})(),
                                 type('o', (), {'name': 'Camera'})()],
                })(),
            })(),
            'json': json,
            'sys': sys,
        }
        try:
            exec(python_expr, ns)
        except Exception as e:
            print(f'SHIM: python-expr failed: {e}', file=sys.stderr)
            return 1
        return 0

    if python_script is not None:
        if not os.path.exists(python_script):
            print(f'SHIM: script not found: {python_script}', file=sys.stderr)
            return 2
        # Mark that the script was invoked
        marker = python_script + '.shim-invoked'
        with open(marker, 'w') as f:
            f.write(f'invoked at {datetime.datetime.now().isoformat()}\n')
            f.write(f'background={background} factory={factory} scene={scene}\n')
        # Execute the script with a faked bpy namespace
        ns = {
            '__name__': '__main__',
            '__file__': python_script,
            'bpy': type('bpy', (), {
                'app': type('app', (), {'version_string': '4.0.0'})(),
                'context': type('ctx', (), {
                    'scene': type('scene', (), {
                        'name': 'Scene',
                        'render': type('r', (), {'engine': 'BLENDER_EEVEE'})(),
                    })(),
                })(),
                'data': type('d', (), {'objects': []})(),
            })(),
        }
        with open(python_script, 'r', encoding='utf-8') as f:
            src = f.read()
        try:
            exec(compile(src, python_script, 'exec'), ns)
        except Exception as e:
            print(f'SHIM: script execution failed: {e}', file=sys.stderr)
            return 3
        return 0

    if output is not None:
        # Collapse blender's "output_####.png" frame-number pattern to "output.png"
        out = output.replace('####', '').replace('#', '')
        if not out:
            out = output + '.png'
        if fmt and fmt.upper() == 'PNG':
            os.makedirs(os.path.dirname(os.path.abspath(out)) or '.', exist_ok=True)
            tiny_png(out)
        else:
            with open(out, 'w', encoding='utf-8') as f:
                json.dump({
                    'scene': scene,
                    'output': out,
                    'format': fmt,
                    'frame_start': fstart,
                    'frame_end': fend,
                }, f, indent=2)
        return 0

    # No-op
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except Exception as e:
        print(f'SHIM CRASH: {e}', file=sys.stderr)
        sys.exit(99)
