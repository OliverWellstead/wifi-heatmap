import { readSessionUser } from '@/lib/auth';
import { deleteWifiSpot, reportWifiSpot } from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** Removes (hides) a spot. Only the person who added it may do this. */
export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const user = await readSessionUser();
  if (!user) {
    return Response.json(
      { error: 'Sign in with Google to manage Wi-Fi spots.' },
      { status: 401, headers: NO_STORE },
    );
  }

  const { id } = await context.params;
  if (!/^\d+$/.test(id)) {
    return Response.json({ error: 'Invalid spot' }, { status: 400, headers: NO_STORE });
  }

  try {
    const removed = await deleteWifiSpot(id, user.sub);
    if (!removed) {
      return Response.json(
        { error: 'Only the person who added this spot can remove it.' },
        { status: 403, headers: NO_STORE },
      );
    }
    return Response.json({ ok: true }, { headers: NO_STORE });
  } catch (error) {
    console.error('[signal] DELETE /api/wifi/[id] failed', error);
    return Response.json({ error: 'Could not remove this spot' }, { status: 503, headers: NO_STORE });
  }
}

/** Reports a spot. After enough reports it is hidden from the list. */
export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const user = await readSessionUser();
  if (!user) {
    return Response.json(
      { error: 'Sign in with Google to report a Wi-Fi spot.' },
      { status: 401, headers: NO_STORE },
    );
  }

  const { id } = await context.params;
  if (!/^\d+$/.test(id)) {
    return Response.json({ error: 'Invalid spot' }, { status: 400, headers: NO_STORE });
  }

  try {
    const result = await reportWifiSpot(id, user.sub);
    if (!result) {
      return Response.json({ error: 'This spot is no longer listed.' }, { status: 404, headers: NO_STORE });
    }
    return Response.json({ ok: true, ...result, threshold: 3 }, { headers: NO_STORE });
  } catch (error) {
    console.error('[signal] POST /api/wifi/[id] failed', error);
    return Response.json({ error: 'Could not report this spot' }, { status: 503, headers: NO_STORE });
  }
}
