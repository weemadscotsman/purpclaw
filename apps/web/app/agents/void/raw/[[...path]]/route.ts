import { NextRequest, NextResponse } from 'next/server';
import { readFile } from 'fs/promises';
import path from 'path';

// Raw static assets for the Void agent profile.
// Files live in infra/void-site/public/ — this serves them at /agents/void/raw/*
// so the /agents/void page can iframe them inside the main CockpitShell UI.
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const ROOT = path.join(process.cwd(), 'infra', 'void-site', 'public');

export async function GET(_req: NextRequest, ctx: { params: Promise<{ path?: string[] }> }) {
  const { path: parts } = await ctx.params;
  const rel = (parts && parts.length ? parts.join('/') : 'index.html');
  if (rel.includes('..')) return new NextResponse('bad path', { status: 400 });
  const file = path.join(ROOT, rel);
  try {
    const body = await readFile(file);
    const ext = path.extname(file).toLowerCase();
    // ponytail: rewrite absolute paths in index.html so the site's /app.js,
    // /assets/*, /style.css resolve under /agents/void/raw/ (site was authored
    // to live at web root; we're mounting it at a sub-path).
    if (ext === '.html') {
      const html = body.toString('utf8').replace(
        /<head(\s[^>]*)?>/i,
        (m) => `${m}\n<base href="/agents/void/raw/">`,
      );
      return new NextResponse(html, { headers: { 'content-type': TYPES[ext] } });
    }
    return new NextResponse(body, { headers: { 'content-type': TYPES[ext] ?? 'application/octet-stream' } });
  } catch {
    return new NextResponse('not found', { status: 404 });
  }
}
