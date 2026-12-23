export type SnapshotPoint = {
  lat: number;
  lng: number;
  q: number;
  d: number;
  l: number;
  n: number;
  ts: number;
  /** Heat radius in km (2–10). */
  r: number;
};

export type RecentTest = {
  id: string | number;
  ts: number;
  q: number;
  d: number;
  l: number;
  mapped: boolean;
};

export type SnapshotStats = {
  tests: number;
  avgDownload: number;
  avgLatency: number;
  medianQuality: number;
};

export type Snapshot = {
  points: SnapshotPoint[];
  recent: RecentTest[];
  stats: SnapshotStats;
  storage: 'postgres' | 'd1' | 'memory';
};

export type TestResult = {
  id: string | number;
  ts: number;
  downloadMbps: number;
  latencyMs: number;
  jitterMs: number;
  quality: number;
  lat: number | null;
  lng: number | null;
};

export type WifiSpot = {
  id: string;
  ts: number;
  name: string;
  password: string | null;
  place: string | null;
  lat: number;
  lng: number;
};

export type WifiSpotInput = {
  name: string;
  password?: string | null;
  place?: string | null;
  lat: number;
  lng: number;
};

export type SaveInput = {
  downloadMbps: number;
  latencyMs: number;
  jitterMs: number;
  lat?: number | null;
  lng?: number | null;
  connection?: string | null;
  radiusKm?: number | null;
};

export function emptySnapshot(): Snapshot {
  return {
    points: [],
    recent: [],
    stats: { tests: 0, avgDownload: 0, avgLatency: 0, medianQuality: 0 },
    storage: 'memory',
  };
}
