import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export interface IPTVChannel {
  name: string;
  url: string;
  logo?: string;
  group?: string;
  tvgId?: string;
  tvgName?: string;
  country?: string;
  language?: string;
}

export interface IPTVCategory {
  id: string;
  label: string;
  count: number;
}

export interface IPTVSource {
  id: string;
  name: string;
  url: string;
  description: string;
  enabled: boolean;
}

// ─── Playlist sources ─────────────────────────────────────────────────────────

const SOURCES: IPTVSource[] = [
  {
    id: 'free-tv',
    name: 'Free-TV',
    url: 'https://raw.githubusercontent.com/Free-TV/IPTV/master/index.m3u',
    description: 'Open-source global IPTV — 1000+ channels',
    enabled: true,
  },
];

// ─── M3U parser ───────────────────────────────────────────────────────────────

function parseM3U(content: string): IPTVChannel[] {
  const channels: IPTVChannel[] = [];
  const lines = content.split(/\r?\n/);
  let current: Partial<IPTVChannel> = {};

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF:')) {
      current = {};
      const commaIdx = line.lastIndexOf(',');
      current.name = commaIdx !== -1 ? line.slice(commaIdx + 1).trim() : 'Unknown';

      // Parse tvg-id, tvg-name, tvg-logo, group-title, country, language
      const re = /(?:(tvg-id|tvg-name|tvg-logo|group-title|country|language)\s*=\s*)"([^"]*)"|'(.?)'|([^\s,]+)/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(line)) !== null) {
        const key = m[1] ?? m[2] ?? '';
        const val = m[2] ?? m[3] ?? m[4] ?? '';
        if (!key || !val) continue;
        switch (key) {
          case 'tvg-id':     current.tvgId = val; break;
          case 'tvg-name':   current.tvgName = val; break;
          case 'tvg-logo':   current.logo = val; break;
          case 'group-title':current.group = val; break;
          case 'country':    current.country = val; break;
          case 'language':   current.language = val; break;
        }
      }
    } else if (!line.startsWith('#') && line.startsWith('http')) {
      if (current.name) {
        channels.push({
          name: current.name,
          url: line,
          logo: current.logo,
          group: current.group,
          tvgId: current.tvgId,
          tvgName: current.tvgName,
          country: current.country,
          language: current.language,
        });
      }
      current = {};
    }
  }
  return channels;
}

// ─── Module-level cache (survives hot-reload in dev) ─────────────────────────

type CacheEntry = { data: unknown; ts: number };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _cache: Map<string, CacheEntry> = (global as any).__iptv_cache ?? new Map<string, CacheEntry>();
(global as any).__iptv_cache = _cache;
const cache = _cache;

// ─── Route handler ────────────────────────────────────────────────────────────

async function fetchPlaylist(url: string): Promise<{ channels: IPTVChannel[]; error?: string }> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'PurpClaw/1.0 IPTV-Player' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    return { channels: parseM3U(text) };
  } catch (e) {
    return { channels: [], error: e instanceof Error ? e.message : String(e) };
  }
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const sourceId = searchParams.get('source') || 'free-tv';
  const category = searchParams.get('category') || '';
  const search = searchParams.get('search') || '';
  const refresh = searchParams.get('refresh') === '1';

  const cacheKey = `${sourceId}|${category}|${search}`;
  const now = Date.now();
  if (!refresh && cache.has(cacheKey)) {
    const entry = cache.get(cacheKey)!;
    if (now - entry.ts < 5 * 60 * 1000) {
      return NextResponse.json(entry.data);
    }
  }

  const src = SOURCES.find(s => s.id === sourceId && s.enabled) ?? SOURCES[0];
  const { channels, error } = await fetchPlaylist(src.url);

  if (error) {
    return NextResponse.json(
      { error, channels: [], categories: [], sources: SOURCES },
      { status: 502 },
    );
  }

  // Build category list from group-title
  const groupMap = new Map<string, number>();
  for (const ch of channels) {
    const g = ch.group || 'Other';
    groupMap.set(g, (groupMap.get(g) ?? 0) + 1);
  }
  const categories: IPTVCategory[] = Array.from(groupMap.entries())
    .map(([id, count]) => ({ id, label: id, count }))
    .sort((a, b) => a.label.localeCompare(b.label));

  let filtered = channels;
  if (category) filtered = filtered.filter(c => c.group === category);
  if (search) {
    const q = search.toLowerCase();
    filtered = filtered.filter(c =>
      c.name.toLowerCase().includes(q) ||
      (c.group?.toLowerCase().includes(q)) ||
      (c.country?.toLowerCase().includes(q)),
    );
  }

  const result = {
    channels: filtered,
    categories,
    sources: SOURCES,
    total: channels.length,
    source: src.name,
  };

  cache.set(cacheKey, { data: result, ts: now });
  return NextResponse.json(result);
}
