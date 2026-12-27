'use client';

import { useEffect, useRef, useState } from 'react';
import { ThinkingOrb } from 'thinking-orbs';

export function PendingReply({ text, working }: { text: string; working: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const [animate, setAnimate] = useState(false);
  useEffect(() => {
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let visible = true;
    let ready = false;
    const sync = () => setAnimate(ready && visible && !document.hidden && !motion.matches);
    const timer = window.setTimeout(() => { ready = true; sync(); }, 2000);
    const observer = typeof IntersectionObserver === 'undefined' ? null :
      new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); });
    if (root.current) observer?.observe(root.current);
    motion.addEventListener('change', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      observer?.disconnect();
      window.clearTimeout(timer);
      motion.removeEventListener('change', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);
  return <div ref={root} className="purp-pending" role="status">
    <span aria-hidden="true">{animate
      ? <ThinkingOrb size={20} theme="dark" state={working ? 'working' : 'breathing'} />
      : <i />}</span>
    {text || (working ? 'Running tools…' : 'Waiting for reply…')}
  </div>;
}
