/**
 * Land shapes for the heat overlay. Shapes are painted as vectors into a
 * canvas, so the heat follows the waterline at the exact map pixel size.
 * Rings are stored as [minX, minY, maxX, maxY, x0, y0, x1, y1, ...] in degrees.
 */
type Ring = number[];

export type HeatView = {
  west: number;
  east: number;
  north: number;
  south: number;
  width: number;
  height: number;
};

export type LandMask = {
  /** Paints land as a white mask on a transparent canvas and cuts out lakes. */
  paint(ctx: CanvasRenderingContext2D, view: HeatView): void;
};

const MAX_LAT = 85.05112878;

function mercatorY(lat: number): number {
  const clamped = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
  const radians = (clamped * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + radians / 2));
}

function paintShapes(
  ctx: CanvasRenderingContext2D,
  polys: Ring[][],
  view: HeatView,
  northY: number,
  spanX: number,
  spanY: number,
): void {
  const { west, east, width, height } = view;
  for (const poly of polys) {
    let minX = Infinity;
    let maxX = -Infinity;
    for (const ring of poly) {
      if (ring[0] < minX) minX = ring[0];
      if (ring[2] > maxX) maxX = ring[2];
    }
    // Draw a copy for each world wrap that touches the view.
    for (let shift = -360; shift <= 360; shift += 360) {
      if (maxX + shift < west || minX + shift > east) continue;
      ctx.beginPath();
      for (const ring of poly) {
        const count = (ring.length - 4) / 2;
        for (let i = 0; i < count; i++) {
          const px = ((ring[4 + i * 2] + shift - west) / spanX) * width;
          const py = ((northY - mercatorY(ring[5 + i * 2])) / spanY) * height;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.closePath();
      }
      ctx.fill('evenodd');
    }
  }
}

export function buildLandMask(data: { land: Ring[][]; water?: Ring[][] }): LandMask {
  const water = data.water ?? [];
  return {
    paint(ctx, view) {
      const northY = mercatorY(view.north);
      const southY = mercatorY(view.south);
      const spanX = view.east - view.west;
      const spanY = northY - southY;
      if (!(spanX > 0) || !(spanY > 0)) return;
      ctx.save();
      ctx.fillStyle = '#ffffff';
      paintShapes(ctx, data.land, view, northY, spanX, spanY);
      if (water.length > 0) {
        ctx.globalCompositeOperation = 'destination-out';
        paintShapes(ctx, water, view, northY, spanX, spanY);
      }
      ctx.restore();
    },
  };
}

let maskPromise: Promise<LandMask | null> | null = null;

export function loadLandMask(): Promise<LandMask | null> {
  if (!maskPromise) {
    maskPromise = fetch('/geo/land-10m-v2.json', { cache: 'force-cache' })
      .then((response) => {
        if (!response.ok) throw new Error(`Land mask failed (${response.status})`);
        return response.json() as Promise<{ land: Ring[][]; water?: Ring[][] }>;
      })
      .then((data) => buildLandMask(data))
      .catch(() => {
        maskPromise = null;
        return null;
      });
  }
  return maskPromise;
}
