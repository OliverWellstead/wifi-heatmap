import { getMeasurements, type Range } from '@/lib/store';
import type { MeasurementRow } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function parseRange(url: URL): Range | undefined {
  const parse = (value: string | null): number | null => {
    if (!value) return null;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const from = parse(url.searchParams.get('from'));
  const to = parse(url.searchParams.get('to'));
  if (from == null && to == null) return undefined;
  return { from, to };
}

function iso(ts: number): string {
  return new Date(ts).toISOString();
}

function csvCell(value: string | number | null | undefined): string {
  if (value == null) return '';
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(rows: MeasurementRow[]): string {
  const header = [
    'time',
    'lat',
    'lng',
    'kind',
    'connection',
    'quality',
    'download_mbps',
    'latency_ms',
    'jitter_ms',
    'note',
  ];
  const lines = [header.join(',')];
  for (const row of rows) {
    lines.push(
      [
        csvCell(iso(row.ts)),
        csvCell(row.lat),
        csvCell(row.lng),
        csvCell(row.kind),
        csvCell(row.connection),
        csvCell(row.quality),
        csvCell(row.downloadMbps),
        csvCell(row.latencyMs),
        csvCell(row.jitterMs),
        csvCell(row.note),
      ].join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

function toGeoJson(rows: MeasurementRow[]): string {
  return JSON.stringify(
    {
      type: 'FeatureCollection',
      features: rows
        .filter((row) => row.lat != null && row.lng != null)
        .map((row) => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [row.lng, row.lat] },
          properties: {
            time: iso(row.ts),
            kind: row.kind,
            connection: row.connection,
            quality: row.quality,
            downloadMbps: row.downloadMbps,
            latencyMs: row.latencyMs,
            jitterMs: row.jitterMs,
            note: row.note,
          },
        })),
    },
    null,
    2,
  );
}

function xml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toGpx(rows: MeasurementRow[]): string {
  const located = rows.filter((row) => row.lat != null && row.lng != null);
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="SIGNAL Wi-Fi field atlas" xmlns="http://www.topografix.com/GPX/1/1">',
    '  <metadata><name>SIGNAL trip</name><time>' + iso(Date.now()) + '</time></metadata>',
  ];
  for (const row of located) {
    const label =
      row.kind === 'nosignal'
        ? 'No connection'
        : row.kind === 'mobile'
          ? 'No Wi-Fi (mobile data)'
          : `Wi-Fi ${row.quality}/100`;
    const note = row.note ? ` · ${row.note}` : '';
    parts.push(
      `  <wpt lat="${row.lat}" lon="${row.lng}"><time>${iso(row.ts)}</time><name>${xml(label + note)}</name></wpt>`,
    );
  }
  parts.push('  <trk><name>SIGNAL trip</name><trkseg>');
  for (const row of located) {
    parts.push(`    <trkpt lat="${row.lat}" lon="${row.lng}"><time>${iso(row.ts)}</time></trkpt>`);
  }
  parts.push('  </trkseg></trk>', '</gpx>');
  return parts.join('\n');
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const format = (url.searchParams.get('format') ?? 'csv').toLowerCase();
  if (format !== 'csv' && format !== 'geojson' && format !== 'gpx') {
    return Response.json({ error: 'Unknown format' }, { status: 400 });
  }

  try {
    const rows = await getMeasurements(parseRange(url));
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const base = `signal-trip-${day}`;

    if (format === 'csv') {
      return new Response(toCsv(rows), {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${base}.csv"`,
          'Cache-Control': 'no-store',
        },
      });
    }
    if (format === 'geojson') {
      return new Response(toGeoJson(rows), {
        headers: {
          'Content-Type': 'application/geo+json; charset=utf-8',
          'Content-Disposition': `attachment; filename="${base}.geojson"`,
          'Cache-Control': 'no-store',
        },
      });
    }
    return new Response(toGpx(rows), {
      headers: {
        'Content-Type': 'application/gpx+xml; charset=utf-8',
        'Content-Disposition': `attachment; filename="${base}.gpx"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    console.error('[signal] export failed', error);
    return Response.json({ error: 'Could not export the trip' }, { status: 503 });
  }
}
