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

function inAny(polys: Poly[], x: number, y: number): boolean {
  for (const poly of polys) {
    if (inPoly(poly, x, y)) return true;
  }
  return false;
}

/** Wraps a longitude into [-180, 180). */
function wrapLng(lng: number): number {
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

export function buildLandMask(data: { land: Ring[][]; water?: Ring[][] }): LandMask {
  const land = toPolys(data.land);
  const water = toPolys(data.water ?? []);

  return {
    within(bounds) {
      const west = wrapLng(bounds.west);
      const east = wrapLng(bounds.east);
      const crossesDateLine = bounds.east - bounds.west >= 360 || east < west;
      const south = bounds.south;
      const north = bounds.north;

      const pick = (polys: Poly[]) => {
        if (crossesDateLine) return polys;
        return polys.filter(
          (poly) =>
            poly.maxX >= west && poly.minX <= east && poly.maxY >= south && poly.minY <= north,
        );
      };
      const localLand = pick(land);
      const localWater = pick(water);

      return (lat, lng) => {
        const x = wrapLng(lng);
        if (inAny(localWater, x, lat)) return false;
        return inAny(localLand, x, lat);
      };
    },
  };
}

let maskPromise: Promise<LandMask | null> | null = null;

export function loadLandMask(): Promise<LandMask | null> {
  if (!maskPromise) {
    maskPromise = fetch('/geo/land-50m.json', { cache: 'force-cache' })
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
