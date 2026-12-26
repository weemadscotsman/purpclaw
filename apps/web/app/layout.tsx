import type { Metadata } from 'next';
import './globals.css';
import { CockpitShell } from './components/CockpitShell';

export const metadata: Metadata = {
  title: 'PURPCLAW — Autonomous Governance Bridge',
  description: 'PURPCLAW multi-agent orchestration system with real-time swarm visualization',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600&display=swap"
          rel="stylesheet"
        />
      </head>
      <body><CockpitShell>{children}</CockpitShell>
      <script
        dangerouslySetInnerHTML={{
          __html: `
            if ('serviceWorker' in navigator) {
              window.addEventListener('load', function() {
                navigator.serviceWorker.register('/sw.js').then(
                  function(reg) { console.log('[SW] registered', reg.scope); },
                  function(err) { console.warn('[SW] registration failed', err); }
                );
              });
            }
          `,
        }}
      />
    </body>
    </html>
  );
}
