/** What a stored row means. */
export type MeasurementKind =
  /** A full speed test. */
  | 'test'
  /** A light check that reached the server but was not on Wi-Fi (mobile data, no Wi-Fi here). */
  | 'mobile'
  /** No usable connection: a failed test or a manual "No Wi-Fi here" mark. */
  | 'nosignal';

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
  /** Cell kind: a Wi-Fi test, mobile-data only, or no connection. Defaults to 'test'. */
  k?: MeasurementKind;
};

export type RecentTest = {
  id: string | number;
  ts: number;
  q: number;
  d: number;
  l: number;
  mapped: boolean;
  k?: MeasurementKind;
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
  k?: MeasurementKind;
};

export type WifiSpot = {
  id: string;
  ts: number;
  name: string;
  password: string | null;
  place: string | null;
  note?: string | null;
  lat: number;
  lng: number;
  /** Name of the signed-in person who added it; null for older spots. */
  by: string | null;
  reports: number;
  reported: boolean;
  mine: boolean;
  /** True while the spot is only saved on this device and waits to upload. */
  pending?: boolean;
};

export type AuthUser = {
  sub: string;
  name: string;
  email: string;
  picture?: string | null;
};

export type SubscriptionRecord = {
  userSub: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  status: string;
  /** End of the paid period, ms since epoch. */
  currentPeriodEnd: number | null;
};

export type ApiKeyRecord = {
  id: string;
  userSub: string;
  prefix: string;
  createdAt: number;
  revokedAt: number | null;
  /** UTC day (YYYY-MM-DD) and requests used that day. */
  day: string | null;
  dayCount: number;
  lastUsedAt: number | null;
};

/** Pro plan state returned by /api/auth/me. */
export type ProInfo = {
  active: boolean;
  status: string | null;
  currentPeriodEnd: number | null;
  billingConfigured: boolean;
  apiKey: {
    prefix: string;
    createdAt: number;
    usedToday: number;
    dailyLimit: number;
  } | null;
};

export type WifiSpotInput = {
  name: string;
  password?: string | null;
  place?: string | null;
  note?: string | null;
  lat: number;
  lng: number;
  /** Time the spot was logged on the device (ms), for spots synced later. */
  at?: number | null;
};

export type SaveInput = {
  downloadMbps: number;
  latencyMs: number;
  jitterMs: number;
  lat?: number | null;
  lng?: number | null;
  connection?: string | null;
  radiusKm?: number | null;
  kind?: MeasurementKind | string | null;
  note?: string | null;
  /** Time the test ran on the device (ms), for results synced later. */
  at?: number | null;
};

/** One raw stored row, used by the trip export. */
export type MeasurementRow = {
  ts: number;
  lat: number | null;
  lng: number | null;
  downloadMbps: number;
  latencyMs: number;
  jitterMs: number;
  quality: number;
  kind: MeasurementKind;
  connection: string | null;
  note: string | null;
};

export function normalizeKind(value: unknown): MeasurementKind {
  return value === 'mobile' || value === 'nosignal' ? value : 'test';
}

export function emptySnapshot(): Snapshot {
  return {
    points: [],
    recent: [],
    stats: { tests: 0, avgDownload: 0, avgLatency: 0, medianQuality: 0 },
    storage: 'memory',
  };
}
