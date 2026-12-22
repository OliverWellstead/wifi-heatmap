import { randomBytes } from 'node:crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DEFAULT_BYTES = 3_000_000;
const MAX_BYTES = 8 * 1024 * 1024;

let chunk: Buffer | null = null;

/** Random bytes are incompressible, so compression cannot distort the measurement. */
function payloadChunk(): Buffer {
  if (!chunk) chunk = randomBytes(64 * 1024);
  return chunk;
}

export function GET(request: Request) {
  const url = new URL(request.url);
  const requested = Number(url.searchParams.get('bytes') ?? DEFAULT_BYTES);
  const total = Math.min(
    Math.max(Number.isFinite(requested) ? Math.round(requested) : DEFAULT_BYTES, 32 * 1024),
    MAX_BYTES,
  );

  const data = payloadChunk();
  let sent = 0;

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) {
        controller.close();
        return;
      }
      const size = Math.min(data.length, total - sent);
      controller.enqueue(size === data.length ? data : data.subarray(0, size));
      sent += size;
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(total),
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      'X-Signal-Test': 'throughput',
    },
  });
}
