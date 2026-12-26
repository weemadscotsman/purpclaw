'use client';

// Direct URL for the Purple Dawn React shell (ui-shells/03-purple-dawn).
// /mission?ui=dawn also works — this is a clean alias for the gallery.
import { DawnControlRoom } from '../ui-shells/03-purple-dawn/DawnControlRoom';
import { useMissionData } from '../hooks/useMissionData';

export default function DawnPage() {
  const data = useMissionData();
  return <DawnControlRoom data={data} />;
}
