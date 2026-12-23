import Dashboard from '@/components/Dashboard';
import { getSnapshot } from '@/lib/store';
import { emptySnapshot, type Snapshot } from '@/lib/types';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  let snapshot: Snapshot;

  try {
    snapshot = await getSnapshot();
  } catch (error) {
    console.error('[signal] initial snapshot failed', error);
    snapshot = emptySnapshot();
  }

  return <Dashboard initial={snapshot} />;
}
