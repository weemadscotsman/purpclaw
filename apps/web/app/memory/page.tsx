'use client';


import { CognitivePanel } from '../components/CognitivePanel';

export default function MemoryPage() {
  return (
    <>
      <div className="h-full min-h-0 overflow-y-auto p-4">
        <a className="block mb-3 underline" href="http://127.0.0.1:18171/" target="_blank" rel="noreferrer">P.I.M.P. · S25 memory link (open PURP Memory.exe on this PC first)</a>
        <CognitivePanel />
      </div>
    </>
  );
}
