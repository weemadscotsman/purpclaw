'use client';

/**
 * ShellRouter — wraps non-self-shelled routes in CockpitShell.
 * CockpitShell lives at app/components/CockpitShell.tsx.
 */

import { usePathname } from 'next/navigation';
import { CockpitShell } from './CockpitShell';

const SELF_SHELLED = ['/mission', '/dawn'];

export function ShellRouter({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() || '';
  const ownsShell = SELF_SHELLED.some(r => pathname === r || pathname.startsWith(r + '/'));
  if (ownsShell) return <>{children}</>;
  return <CockpitShell>{children}</CockpitShell>;
}
