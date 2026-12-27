'use strict';
// Discovery only. The agent's provider pin and approved connections stay in the registry.
const load = () => require('./community-catalogue.json');
const collections = ['models','providers','endpoints','spaces','ollama','playgrounds','leaderboard','runners'];
function browse({collection='models', q='', category='', offset=0, limit=24}={}) {
  if (!collections.includes(collection)) throw new Error('Unknown collection');
  const data=load();
  const query=String(q).trim().toLowerCase().slice(0,160).split(/\s+/);
  const rows=data[collection];
  const kind=r=>r.tier || r.type || '';
  const categories=[...new Set(rows.map(kind).filter(Boolean))].sort();
  const filtered=rows.filter(row=>{
    if (category && category!==kind(row)) return false;
    const s=[row.id,row.name,row.title,row.model,row.provider,row.base,row.license,row.family,kind(row)].join(' ').toLowerCase();
    return query.every(word=>s.includes(word));
  });
  const start=Math.max(0,Math.trunc(+offset)||0), count=Math.max(1,Math.min(50,Math.trunc(+limit)||24));
  return {source:data.source,revision:data.revision,asOf:data.asOf,counts:Object.fromEntries(collections.map(k=>[k,data[k].length])),
    collection, categories, total:filtered.length, offset:start, rows:filtered.slice(start,start+count)};
}
function describe(id) {
  return load().models.find(row=>row.id===id) || null;
}
module.exports={browse,describe,collections};
