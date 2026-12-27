'use client';

import { useEffect, useState } from 'react';
import styles from './community.module.css';

type Row = Record<string, any>;
interface Page { collection:string; counts:Record<string,number>; total:number; categories:string[]; rows:Row[]; asOf:string }
const names:Record<string,string> = {models:'Models',providers:'Providers',endpoints:'API model IDs',spaces:'Spaces',ollama:'Ollama',playgrounds:'Chat sites',leaderboard:'UGI scores',runners:'Local tools'};
function Info({row}: {row:Row}) {
  return <dl>{Object.entries(row).map(([key,value])=>{
    if(value == null || value === '') return null;
    const link=typeof value==='string' && /^https:\/\/[^\s<>]+$/.test(value);
    return <div key={key}><dt>{key.replace(/_/g,' ').replace(/([a-z])([A-Z])/g,'$1 $2')}</dt>
      <dd>{link ? <a href={value} target="_blank" rel="noopener noreferrer">{value} ↗</a>
        : typeof value==='object' ? JSON.stringify(value) : String(value)}</dd></div>;
  })}</dl>;
}
export function CommunityDirectory() {
  const [collection,select]=useState('models');
  const [q,search]=useState(''), [category,filter]=useState('');
  const [offset,go]=useState(0), [failed,fail]=useState(false);
  const [page,update]=useState<Page|null>(null);
  const [retry,bump]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    fail(false);
    const timer=setTimeout(async()=>{
      try {
        const params=new URLSearchParams({collection,q,category,offset:String(offset)});
        const r=await fetch('/api/providers/community?'+params,{signal:controller.signal});
        if(!r.ok) throw Error();
        const data=await r.json();
        if(!controller.signal.aborted) update(data);
      } catch { if(!controller.signal.aborted) fail(true); }
    },150);
    return ()=>{ clearTimeout(timer);controller.abort(); };
  },[collection,q,category,offset,retry]);
  const data=page?.collection===collection ? page : null;
  return <section className={styles.root} aria-label="Community directory">
    <div className={styles.top}><h2>Community directory</h2><span>Discovery only</span></div>
    <p>Explore local and hosted models. Your active route stays unchanged. Context comes from model configs and can vary by host.</p>
    <div className={styles.controls}>
      <select aria-label="Collection" value={collection} onChange={e=>{select(e.target.value);go(0);search('');filter('')}}>
        {Object.entries(names).map(([id,title])=><option key={id} value={id}>{title}{page ? ' · '+page.counts[id].toLocaleString('en-US'):''}</option>)}
      </select>
      <input type="search" placeholder="Search name, base model or license" aria-label="Search directory" maxLength={160}
        value={q} onChange={e=>{search(e.target.value);go(0)}}/>
      <select aria-label="Category" disabled={!data?.categories.length} value={category} onChange={e=>{filter(e.target.value);go(0)}}>
        <option value="">All categories</option>
        {data?.categories.map(x=><option key={x}>{x}</option>)}
      </select>
    </div>
    {failed ? <p role="alert">Directory unavailable. <button onClick={()=>bump(retry+1)}>Retry</button></p> :
    !data ? <p role="status">Reading the local catalogue…</p> :
    <>
      <div className={styles.nav}><span role="status">{data.total ? (offset+1)+'–'+(offset+data.rows.length)+' of '+data.total : 'No matches'}</span>
      <button disabled={!offset} onClick={()=>go(offset-20)}>Previous</button>
      <button disabled={offset+20>=data.total} onClick={()=>go(offset+20)}>Next</button></div>
      <div className={styles.list} key={[collection,offset,q,category].join('/')}>
      {data.rows.map((r,i)=><details key={i}>
        <summary>
          <span><b>{r.model || r.id || r.name || r.title}</b>
          <small>{[r.provider || r.name || r.base || r.type, r.license].filter(Boolean).join('  ·  ')}</small></span>
          {collection==='models'? <span className={styles.metrics}>
            <span>{r.params_b ? r.params_b+'B' : '—'}</span>
            <span>{r.contextTokens ? r.contextTokens.toLocaleString('en-US')+' ctx' : 'Context unknown'}</span>
            <span>{r.gguf ? 'GGUF' : 'HF'}</span>
          </span>: <span>{r.tier || r.type || r.limit || r.ugi}</span>}
        </summary>
        <Info row={r}/>
      </details>)}</div>
      <footer>Adapted from <a href="https://github.com/RitOnchain/awesome-uncensored-ai-apis" rel="noreferrer" target="_blank">Awesome Uncensored AI APIs by @RitOnchain</a> · {data.asOf} · <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a>. Availability, scores and tiers are source claims.</footer>
    </>}
  </section>;
}
