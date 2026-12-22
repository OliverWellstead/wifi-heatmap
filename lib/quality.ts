export type Metrics = {
  downloadMbps: number;
  latencyMs: number;
  jitterMs: number;
};

export type Grade = {
  key: 'excellent' | 'good' | 'fair' | 'poor' | 'bad';
  label: string;
  color: string;
};

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** 1 Mbps scores 0, 200 Mbps and up scores 100 (log scale). */
export function scoreDownload(mbps: number): number {
  if (!Number.isFinite(mbps) || mbps <= 0) return 0;
  const s = (Math.log10(mbps) / Math.log10(200)) * 100;
  return clamp(Math.round(s), 0, 100);
}

/** 15 ms and under scores 100, 600 ms scores 0 (log scale). */
export function scoreLatency(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  const hi = Math.log10(600);
  const lo = Math.log10(15);
  const s = ((hi - Math.log10(Math.max(ms, 15))) / (hi - lo)) * 100;
  return clamp(Math.round(s), 0, 100);
}

/** 0 ms scores 100, 80 ms of variation scores 0. */
export function scoreJitter(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 100;
  const s = 100 - (Math.log10(1 + ms / 1.5) / Math.log10(1 + 80 / 1.5)) * 100;
  return clamp(Math.round(s), 0, 100);
}

/** Composite 0-100 score: speed 45%, latency 35%, jitter 20%. */
export function computeQuality(m: Metrics): number {
  const value =
    scoreDownload(m.downloadMbps) * 0.45 +
    scoreLatency(m.latencyMs) * 0.35 +
    scoreJitter(m.jitterMs) * 0.2;
  return clamp(Math.round(value), 0, 100);
}

const RAMP: Array<[number, [number, number, number]]> = [
  [0, [199, 36, 58]],
  [22, [235, 94, 20]],
  [42, [237, 164, 26]],
  [58, [214, 194, 46]],
  [72, [116, 185, 62]],
  [86, [17, 158, 120]],
  [100, [13, 118, 176]],
];

export function qualityRgb(q: number): [number, number, number] {
  const value = clamp(Number.isFinite(q) ? q : 0, 0, 100);
  for (let i = 0; i < RAMP.length - 1; i++) {
    const [from, a] = RAMP[i];
    const [to, b] = RAMP[i + 1];
    if (value >= from && value <= to) {
      const t = to === from ? 0 : (value - from) / (to - from);
      return [
        Math.round(a[0] + (b[0] - a[0]) * t),
        Math.round(a[1] + (b[1] - a[1]) * t),
        Math.round(a[2] + (b[2] - a[2]) * t),
      ];
    }
  }
  return RAMP[RAMP.length - 1][1];
}

export function qualityColor(q: number): string {
  const [r, g, b] = qualityRgb(q);
  return `rgb(${r}, ${g}, ${b})`;
}

export function qualityGradient(stops = 8): string {
  const parts: string[] = [];
  for (let i = 0; i <= stops; i++) {
    const q = (i / stops) * 100;
    parts.push(`${qualityColor(q)} ${((i / stops) * 100).toFixed(0)}%`);
  }
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}

export function gradeOf(q: number): Grade {
  if (q >= 85) return { key: 'excellent', label: 'Excellent', color: '#0f8f72' };
  if (q >= 70) return { key: 'good', label: 'Good', color: '#4f8f2a' };
  if (q >= 55) return { key: 'fair', label: 'Fair', color: '#9a7a0c' };
  if (q >= 40) return { key: 'poor', label: 'Poor', color: '#c25a10' };
  return { key: 'bad', label: 'Bad', color: '#b3202f' };
}

/** Short, human-friendly verdict for the live meter. */
export function verdictOf(q: number): string {
  if (q >= 85) return 'Great for calls and 4K';
  if (q >= 70) return 'Solid for streaming';
  if (q >= 55) return 'Workable, a little uneven';
  if (q >= 40) return 'Calls may stutter';
  return 'Struggling to keep up';
}

export function roundTo(n: number, places: number): number {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}
