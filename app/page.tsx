import Dashboard from '@/components/Dashboard';
import { getSnapshot } from '@/lib/store';
import { emptySnapshot, type Snapshot } from '@/lib/types';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const start = Math.floor(new Date().getHours() / 4) * 4;
  let snapshot: Snapshot;

  try {
    snapshot = await getSnapshot(start);
  } catch (error) {
    console.error('[signal] initial snapshot failed', error);
    snapshot = emptySnapshot(start);
  }

  return <Dashboard initial={snapshot} />;
}
