'use client';

import { useEffect, useState, useRef, useCallback } from 'react';

interface IPTVChannel {
  name: string;
  url: string;
  logo?: string;
  group?: string;
  tvgId?: string;
  country?: string;
  language?: string;
  category?: string;
}

interface IPTVCategory {
  id: string;
  label: string;
  count: number;
}

interface IPTVSource {
  id: string;
  name: string;
  description: string;
}

export default function StreamPage() {
  const [channels, setChannels] = useState<IPTVChannel[]>([]);
  const [filtered, setFiltered] = useState<IPTVChannel[]>([]);
  const [categories, setCategories] = useState<IPTVCategory[]>([]);
  const [sources, setSources] = useState<IPTVSource[]>([]);
  const [selectedChannel, setSelectedChannel] = useState<IPTVChannel | null>(null);
  const [activeCategory, setActiveCategory] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [favorites, setFavorites] = useState<string[]>([]);
  const [showFavs, setShowFavs] = useState(false);
  const [volume, setVolume] = useState(0.8);
  const [showPanel, setShowPanel] = useState(true);
  const [showInfo, setShowInfo] = useState(false);
  const [activeSource, setActiveSource] = useState('free-tv');
  const [totalChannels, setTotalChannels] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);

  const loadChannels = useCallback(async (source: string, category: string, q: string, refresh = false) => {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ source });
      if (category) params.set('category', category);
      if (q) params.set('search', q);
      if (refresh) params.set('refresh', '1');
      const res = await fetch(`/api/stream?${params}`);
      const json = await res.json();
      if (json.error) { setError(json.error); setFiltered([]); return; }
      setChannels(json.channels);
      setFiltered(json.channels);
      setCategories(json.categories);
      setSources(json.sources);
      setTotalChannels(json.total ?? json.channels.length);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load channels');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const favs = localStorage.getItem('purpclaw-stream-favs');
    if (favs) setFavorites(JSON.parse(favs));
    loadChannels(activeSource, activeCategory, search);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      loadChannels(activeSource, activeCategory, search);
    }, 300);
    return () => clearTimeout(timer);
  }, [activeCategory, search]);

  const toggleFav = (name: string) => {
    const next = favorites.includes(name)
      ? favorites.filter(f => f !== name)
      : [...favorites, name];
    setFavorites(next);
    localStorage.setItem('purpclaw-stream-favs', JSON.stringify(next));
  };

  const playChannel = (ch: IPTVChannel) => {
    setSelectedChannel(ch);
    setShowInfo(true);
    if (videoRef.current) {
      videoRef.current.src = ch.url;
      videoRef.current.volume = volume;
      videoRef.current.play().catch(() => {});
    }
  };

  const handleVolumeChange = (v: number) => {
    setVolume(v);
    if (videoRef.current) videoRef.current.volume = v;
  };

  const displayChannels = showFavs
    ? channels.filter(c => favorites.includes(c.name))
    : filtered;

  const currentCategory = activeCategory;

  return (
    <div className="flex h-screen bg-black text-white overflow-hidden">
      {/* Left panel */}
      {showPanel && (
        <aside className="w-72 flex-shrink-0 flex flex-col border-r border-zinc-800 bg-zinc-950">
          {/* Header */}
          <div className="p-3 border-b border-zinc-800 space-y-2">
            <div className="flex items-center justify-between">
              <h1 className="text-sm font-bold text-violet-300 tracking-wider">STREAM TV</h1>
              <div className="flex gap-1">
                <button
                  onClick={() => loadChannels(activeSource, activeCategory, search, true)}
                  className="text-xs px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
                  title="Refresh"
                >↻</button>
                <button
                  onClick={() => setShowFavs(f => !f)}
                  className={`text-xs px-2 py-1 rounded ${showFavs ? 'bg-violet-600 text-white' : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'}`}
                >★ {favorites.length}</button>
                <button
                  onClick={() => setShowPanel(false)}
                  className="text-xs px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
                >✕</button>
              </div>
            </div>
            {/* Search */}
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search channels..."
              className="w-full bg-zinc-900 border border-zinc-700 rounded px-2 py-1 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-500"
            />
            {/* Source */}
            <select
              value={activeSource}
              onChange={e => { setActiveSource(e.target.value); loadChannels(e.target.value, activeCategory, search); }}
              className="w-full bg-zinc-900 border border-zinc-700 rounded px-2 py-1 text-xs text-white outline-none focus:border-violet-500"
            >
              {sources.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            {/* Stats */}
            <div className="text-xs text-zinc-500">
              {loading ? 'Loading...' : `${showFavs ? favorites.length : filtered.length} / ${totalChannels} channels`}
              {error && <span className="text-red-400 ml-1">{error}</span>}
            </div>
          </div>

          {/* Categories */}
          <div className="flex gap-1 flex-wrap p-2 border-b border-zinc-800 overflow-x-auto">
            <button
              onClick={() => setActiveCategory('')}
              className={`text-xs px-2 py-0.5 rounded whitespace-nowrap ${!currentCategory ? 'bg-violet-600 text-white' : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'}`}
            >All</button>
            {categories.slice(0, 12).map(cat => (
              <button
                key={cat.id}
                onClick={() => setActiveCategory(cat.id === currentCategory ? '' : cat.id)}
                className={`text-xs px-2 py-0.5 rounded whitespace-nowrap ${cat.id === currentCategory ? 'bg-violet-600 text-white' : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'}`}
              >
                {cat.label} <span className="text-zinc-500">({cat.count})</span>
              </button>
            ))}
          </div>

          {/* Channel list */}
          <div className="flex-1 overflow-y-auto">
            {loading ? (
              <div className="p-4 text-center text-zinc-500 text-xs">Fetching channel list...</div>
            ) : displayChannels.length === 0 ? (
              <div className="p-4 text-center text-zinc-600 text-xs">
                {showFavs ? 'No favorites yet — tap ★ on any channel' : 'No channels match your search'}
              </div>
            ) : (
              displayChannels.map((ch, i) => (
                <button
                  key={`${ch.name}-${i}`}
                  onClick={() => playChannel(ch)}
                  className={`w-full flex items-center gap-2 px-3 py-2 hover:bg-zinc-800 text-left ${selectedChannel?.url === ch.url ? 'bg-zinc-800 border-l-2 border-violet-500' : 'border-l-2 border-transparent'}`}
                >
                  {ch.logo ? (
                    <img src={ch.logo} alt="" className="w-8 h-8 object-contain flex-shrink-0 rounded bg-zinc-800" onError={e => (e.currentTarget.style.display = 'none')} />
                  ) : (
                    <div className="w-8 h-8 rounded bg-zinc-800 flex items-center justify-center text-xs text-zinc-500 flex-shrink-0">TV</div>
                  )}
                  <div className="flex-1 min-w-0">
                    <div className="text-xs text-white truncate">{ch.name}</div>
                    <div className="text-xs text-zinc-500 truncate">{ch.group || ch.country || ''}</div>
                  </div>
                  <button
                    onClick={e => { e.stopPropagation(); toggleFav(ch.name); }}
                    className={`flex-shrink-0 text-sm ${favorites.includes(ch.name) ? 'text-yellow-400' : 'text-zinc-700 hover:text-yellow-400'}`}
                  >★</button>
                </button>
              ))
            )}
          </div>
        </aside>
      )}

      {/* Main video area */}
      <main className="flex-1 flex flex-col bg-black">
        {/* Video */}
        <div className="relative flex-1 bg-black flex items-center justify-center">
          {!selectedChannel ? (
            <div className="text-center space-y-4">
              <div className="text-6xl">📺</div>
              <div className="text-zinc-500 text-sm">Select a channel to start streaming</div>
              {!showPanel && (
                <button
                  onClick={() => setShowPanel(true)}
                  className="mt-4 px-4 py-2 bg-violet-600 hover:bg-violet-500 rounded text-white text-sm"
                >Show Channel List</button>
              )}
            </div>
          ) : (
            <>
              <video
                ref={videoRef}
                key={selectedChannel.url}
                className="w-full h-full object-contain"
                controls
                autoPlay
                onError={() => setError('Stream unavailable — try another channel')}
              />
              {/* Overlay info */}
              {showInfo && (
                <div className="absolute top-0 left-0 right-0 p-3 bg-gradient-to-b from-black/80 to-transparent pointer-events-none">
                  <div className="flex items-center gap-3 pointer-events-auto">
                    {selectedChannel.logo && (
                      <img src={selectedChannel.logo} alt="" className="w-10 h-10 object-contain" />
                    )}
                    <div>
                      <div className="text-white font-bold">{selectedChannel.name}</div>
                      <div className="text-zinc-400 text-xs">{selectedChannel.group} {selectedChannel.country ? `· ${selectedChannel.country}` : ''}</div>
                    </div>
                    <button
                      onClick={() => setShowInfo(false)}
                      className="ml-auto text-zinc-400 hover:text-white text-sm"
                    >✕</button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Controls bar */}
        {selectedChannel && (
          <div className="h-12 bg-zinc-950 border-t border-zinc-800 flex items-center px-4 gap-4">
            <button
              onClick={() => setShowPanel(p => !p)}
              className="text-zinc-400 hover:text-white text-xs"
            >☰ Channels</button>
            <div className="text-xs text-zinc-500 truncate flex-1">{selectedChannel.name}</div>
            {error && <span className="text-red-400 text-xs">{error}</span>}
            {/* Volume */}
            <div className="flex items-center gap-2">
              <span className="text-zinc-500 text-xs">🔊</span>
              <input
                type="range" min="0" max="1" step="0.05"
                value={volume}
                onChange={e => handleVolumeChange(parseFloat(e.target.value))}
                className="w-20 accent-violet-500"
              />
            </div>
            {/* Next/prev in category */}
            <button
              onClick={() => {
                const cats = filtered.filter(c => c.group === selectedChannel.group);
                const idx = cats.findIndex(c => c.url === selectedChannel.url);
                if (idx < cats.length - 1) playChannel(cats[idx + 1]);
              }}
              className="text-zinc-400 hover:text-white text-xs px-2"
            >▶ Next</button>
          </div>
        )}
      </main>
    </div>
  );
}
