// app/showcase/route.ts — serve public/showcase/index.html as raw HTML at /showcase/
import { readFileSync } from 'fs';
import { join } from 'path';
import { NextResponse } from 'next/server';

export async function GET() {
  const file = join(process.cwd(), 'public', 'showcase', 'index.html');
  const html = readFileSync(file, 'utf8');
  return new NextResponse(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, max-age=0',
    },
  });
}
