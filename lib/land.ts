/**
 * Coarse land mask used to keep the heat overlay off the sea and large lakes.
 * Rings are stored as [minX, minY, maxX, maxY, x0, y0, x1, y1, ...] in degrees.
 */
type Ring = number[];
type Poly = { rings: Ring[]; minX: number; minY: number; maxX: number; maxY: number };

export type LandTester = (lat: number, lng: number) => boolean;

export type LandMask = {
  /** Returns a faster tester pre-filtered to polygons near these bounds. */
  within(bounds: { west: number; east: number; north: number; south: number }): LandTester;
};

function toPolys(polys: Ring[][]): Poly[] {
  return polys.map((rings) => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const ring of rings) {
      if (ring[0] < minX) minX = ring[0];
      if (ring[1] < minY) minY = ring[1];
      if (ring[2] > maxX) maxX = ring[2];
      if (ring[3] > maxY) maxY = ring[3];
    }
    return { rings, minX, minY, maxX, maxY };
  });
}

function inRing(ring: Ring, x: number, y: number): boolean {
  let inside = false;
  const count = (ring.length - 4) / 2;
  for (let i = 0, j = count - 1; i < count; j = i++) {
    const xi = ring[4 + i * 2];
    const yi = ring[5 + i * 2];
    const xj = ring[4 + j * 2];
    const yj = ring[5 + j * 2];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function inPoly(poly: Poly, x: number, y: number): boolean {
  if (x < poly.minX || x > poly.maxX || y < poly.minY || y > poly.maxY) return false;
  let inside = false;
  for (const ring of poly.rings) {
    if (x < ring[0] || x > ring[2] || y < ring[1] || y > ring[3]) continue;
    if (inRing(ring, x, y)) inside = !inside;
  }
  return inside;
}

/** Wraps a longitude into [-180, 180). */
function wrapLng(lng: number): number {
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

/** Polygons are bucketed into 5° cells so lookups stay fast with detailed coastlines. */
const CELL_DEG = 5;
const CELLS_X = 360 / CELL_DEG;
const CELLS_Y = 180 / CELL_DEG;

type CellIndex = Map<string, Poly[]>;

function cellKey(x: number, y: number): string {
  const cx = Math.max(0, Math.min(CELLS_X - 1, Math.floor((x + 180) / CELL_DEG)));
  const cy = Math.max(0, Math.min(CELLS_Y - 1, Math.floor((y + 90) / CELL_DEG)));
  return `${cx}:${cy}`;
}

function buildIndex(polys: Poly[]): CellIndex {
  const index: CellIndex = new Map();
  for (const poly of polys) {
    const x0 = Math.max(0, Math.floor((poly.minX + 180) / CELL_DEG));
    const x1 = Math.min(CELLS_X - 1, Math.floor((poly.maxX + 180) / CELL_DEG));
    const y0 = Math.max(0, Math.floor((poly.minY + 90) / CELL_DEG));
    const y1 = Math.min(CELLS_Y - 1, Math.floor((poly.maxY + 90) / CELL_DEG));
    for (let cy = y0; cy <= y1; cy++) {
      for (let cx = x0; cx <= x1; cx++) {
        const key = `${cx}:${cy}`;
        const bundle = index.get(key);
        if (bundle) bundle.push(poly);
        else index.set(key, [poly]);
      }
    }
  }
  return index;
}

function makeTester(index: CellIndex): (x: number, y: number) => boolean {
  return (x, y) => {
    const cell = index.get(cellKey(x, y));
    if (!cell) return false;
    for (const poly of cell) {
      if (inPoly(poly, x, y)) return true;
    }
    return false;
  };
}

export function buildLandMask(data: { land: Ring[][]; water?: Ring[][] }): LandMask {
  const land = makeTester(buildIndex(toPolys(data.land)));
  const water = makeTester(buildIndex(toPolys(data.water ?? [])));

  return {
    within() {
      return (lat, lng) => {
        const x = wrapLng(lng);
        if (water(x, lat)) return false;
        return land(x, lat);
      };
    },
  };
}

let maskPromise: Promise<LandMask | null> | null = null;

export function loadLandMask(): Promise<LandMask | null> {
  if (!maskPromise) {
    maskPromise = fetch('/geo/land-10m.json', { cache: 'force-cache' })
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
