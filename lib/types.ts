export const BUCKET_HOURS = 4;

/** Start hours of the six 4-hour windows in a day. */
export const TIME_STARTS: number[] = [0, 4, 8, 12, 16, 20];

export type TimeBucket = {
  start: number;
  tests: number;
};

export type SnapshotPoint = {
  lat: number;
  lng: number;
  q: number;
  d: number;
  l: number;
  n: number;
  ts: number;
  /** Heat radius in km (1–5). */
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
  requestedStart: number;
  usedStart: number | null;
  filledFrom: number | null;
  buckets: TimeBucket[];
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

export function emptySnapshot(requestedStart: number): Snapshot {
  return {
    requestedStart,
    usedStart: null,
    filledFrom: null,
    buckets: TIME_STARTS.map((start) => ({ start, tests: 0 })),
    points: [],
    recent: [],
    stats: { tests: 0, avgDownload: 0, avgLatency: 0, medianQuality: 0 },
    storage: 'memory',
  };
}
