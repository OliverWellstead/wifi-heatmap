'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import AccountMenu from './AccountMenu';
import AdSlot from './AdSlot';
import Gauge from './Gauge';
import HeatMap from './HeatMap';
import LongTests from './LongTests';
import ProPanel from './ProPanel';
import Sparkline from './Sparkline';
import WifiFinder from './WifiFinder';
import {
  detectLinkState,
  distanceKm,
  geolocationPermission,
  getApproxLocation,
  locationErrorMessage,
  measureDownload,
  measureLatency,
  radiusForMove,
  type Coords,
  type LinkState,
} from '@/lib/measure';
import {
  addQueueItem,
  deleteQueueItems,
  listQueue,
  type QueueItem,
  type QueuedResult,
  type QueuedSpot,
} from '@/lib/offline';
import { computeQuality, gradeOf, roundTo, verdictOf, type Metrics } from '@/lib/quality';
import { formatCount, formatCountdown, timeAgo } from '@/lib/format';
import type {
  AuthUser,
  MeasurementKind,
  ProInfo,
  Snapshot,
  SnapshotPoint,
  TestResult,
  WifiSpot,
} from '@/lib/types';

const TEST_BYTES = 2_000_000;
// Stop the download once this much data and time has passed; the speed is clear by then.
const TEST_MIN_MS = 700;
const TEST_MIN_BYTES = 300_000;
const BATCH_SIZE = 25;
const MAX_HISTORY = 120;
const NO_SIGNAL = { downloadMbps: 0.001, latencyMs: 120_000, jitterMs: 120_000 };

const INTERVALS = [
  { value: 15, label: '15 s' },
  { value: 30, label: '30 s' },
  { value: 60, label: '1 min' },
  { value: 120, label: '2 min' },
  { value: 300, label: '5 min' },
  { value: 600, label: '10 min' },
  { value: 900, label: '15 min' },
  { value: 1800, label: '30 min' },
  { value: 3600, label: '1 hour' },
];

type Phase = 'idle' | 'latency' | 'download' | 'sharing' | 'done' | 'error';
type LiveMetrics = Partial<Pick<TestResult, 'downloadMbps' | 'latencyMs' | 'jitterMs'>>;
type ResultItem = Extract<QueueItem, { type: 'result' }>;
type SpotItem = Extract<QueueItem, { type: 'spot' }>;

/** Connection label from the browser, when it tells us (mostly Android Chrome). */
function connectionTag(): string {
  const link = detectLinkState();
  if (link.offline) return 'none';
  if (link.type === 'wifi') return 'wifi';
  if (link.type === 'mobile') return 'mobile';
  if (link.type === 'other') return 'other';
  return 'unknown';
}

/** Old queued points from Wi-Fi off or no network are never uploaded. */
function isNoWifiQueuedResult(item: QueueItem): boolean {
  return item.type === 'result' && (item.payload.kind === 'nosignal' || item.payload.kind === 'mobile');
}

function pendingResultToPoint(payload: QueuedResult): SnapshotPoint | null {
  if (payload.lat == null || payload.lng == null) return null;
  const isWifi =
    payload.kind === 'test' && payload.connection !== 'mobile' && payload.connection !== 'none';
  return {
    lat: roundTo(payload.lat, 2),
    lng: roundTo(payload.lng, 2),
    q: isWifi ? computeQuality(payload) : 0,
    d: roundTo(payload.downloadMbps, 1),
    l: roundTo(payload.latencyMs, 1),
    n: 1,
    ts: payload.at,
    r: payload.radiusKm ?? 2,
    k: isWifi ? 'test' : payload.kind === 'nosignal' ? 'nosignal' : 'mobile',
  };
}

function pendingSpotToSpot(item: SpotItem, by: string | null): WifiSpot {
  const payload = item.payload;
  return {
    id: `local-${item.id}`,
    ts: payload.at,
    name: payload.name,
    password: payload.password,
    place: payload.place,
    note: payload.note,
    lat: payload.lat,
    lng: payload.lng,
    by,
    reports: 0,
    reported: false,
    mine: false,
    pending: true,
  };
}

export default function Dashboard({ initial }: { initial: Snapshot }) {
  const [snapshot, setSnapshot] = useState<Snapshot>(initial);
  const [loading, setLoading] = useState(false);

  const [phase, setPhase] = useState<Phase>('idle');
  const [progress, setProgress] = useState(0);
  const [live, setLive] = useState<LiveMetrics>({});
  const [reading, setReading] = useState<TestResult | null>(null);
  const [history, setHistory] = useState<TestResult[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [longBusy, setLongBusy] = useState(false);
  const [notPlotted, setNotPlotted] = useState(false);

  const [auto, setAuto] = useState(true);
  const [intervalSec, setIntervalSec] = useState(60);
  const [share, setShare] = useState(true);
  const [locating, setLocating] = useState(false);
  const [geoNote, setGeoNote] = useState('');
  const [me, setMe] = useState<Coords | null>(null);

  const [hydrated, setHydrated] = useState(false);
  const [nextRunAt, setNextRunAt] = useState<number | null>(null);
  const [clock, setClock] = useState(0);

  const [user, setUser] = useState<AuthUser | null>(null);
  const [authConfigured, setAuthConfigured] = useState(false);
  const [authNote, setAuthNote] = useState('');
  const [pro, setPro] = useState<ProInfo | null>(null);
  const [wifiSpots, setWifiSpots] = useState<WifiSpot[]>([]);
  const [spotCoords, setSpotCoords] = useState<Coords | null>(null);
  const [pickingSpot, setPickingSpot] = useState(false);
  const [placeAnchor, setPlaceAnchor] = useState<{ lat: number; lng: number; label: string } | null>(
    null,
  );
  const [focusRequest, setFocusRequest] = useState<{ lat: number; lng: number; id: number } | null>(
    null,
  );

  /* Offline queue and notes for the manual dead-zone marks. */
  const [online, setOnline] = useState(true);
  const [link, setLink] = useState<LinkState>({
    online: true,
    type: 'unknown',
    offline: false,
    mobile: false,
  });
  const [linkNote, setLinkNote] = useState('');
  const [skipReason, setSkipReason] = useState<string | null>(null);
  const [pending, setPending] = useState<QueueItem[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [actionNote, setActionNote] = useState('');
  const [spotFormKey, setSpotFormKey] = useState(0);

  const requestIdRef = useRef(0);
  const runningRef = useRef(false);
  const longBusyRef = useRef(false);
  const autoRef = useRef(auto);
  const intervalRef = useRef(intervalSec);
  const shareRef = useRef(share);
  const nextRunRef = useRef<number | null>(null);
  const geoRef = useRef<{ lat: number; lng: number; at: number } | null>(null);
  const loadRef = useRef<() => Promise<void>>(async () => {});
  const startedRef = useRef(false);
  const focusIdRef = useRef(0);
  const pendingRef = useRef<QueueItem[]>([]);
  const syncingRef = useRef(false);

  /* ---------------------------------------------------------------- */
  /* Shared data                                                       */
  /* ---------------------------------------------------------------- */

  const loadSnapshot = useCallback(
    async (spinner = false) => {
      const requestId = ++requestIdRef.current;
      if (spinner) setLoading(true);

      try {
        const response = await fetch('/api/results', {
          cache: 'no-store',
        });
        if (!response.ok) return;
        const data = (await response.json()) as Snapshot;
        if (requestId !== requestIdRef.current) return;
        setSnapshot(data);
      } catch {
        /* keep the last good snapshot */
      } finally {
        if (spinner && requestId === requestIdRef.current) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    loadRef.current = () => loadSnapshot();
  }, [loadSnapshot]);

  useEffect(() => {
    if (!hydrated) return;
    void loadRef.current();
  }, [hydrated]);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible') void loadRef.current();
    };
    const poll = window.setInterval(refresh, 30_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(poll);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  useEffect(() => {
    const tick = window.setInterval(() => {
      if (document.visibilityState === 'visible') setClock((value) => value + 1);
    }, 60_000);
    return () => window.clearInterval(tick);
  }, []);

  /* Community free Wi-Fi spots. */
  const loadWifi = useCallback(async () => {
    try {
      const response = await fetch('/api/wifi', { cache: 'no-store' });
      if (!response.ok) return;
      const data = (await response.json()) as { spots?: WifiSpot[] };
      if (Array.isArray(data.spots)) setWifiSpots(data.spots);
    } catch {
      /* keep the last list */
    }
  }, []);

  useEffect(() => {
    void loadWifi();
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadWifi();
    }, 120_000);
    return () => window.clearInterval(id);
  }, [loadWifi, user]);

  /* Sign-in state (Google) and Pro plan. */
  const loadAccount = useCallback(async () => {
    try {
      const response = await fetch('/api/auth/me', { cache: 'no-store' });
      if (!response.ok) return;
      const data = (await response.json()) as {
        configured?: boolean;
        user?: AuthUser | null;
        pro?: ProInfo | null;
      };
      setAuthConfigured(Boolean(data.configured));
      setUser(data.user ?? null);
      setPro(data.pro ?? null);
    } catch {
      /* Sign-in state stays off; the rest of the page still works. */
    }
  }, []);

  useEffect(() => {
    void loadAccount();
  }, [loadAccount]);

  /* Notes after the Google sign-in redirect. */
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const state = params.get('auth');
    if (state === 'failed') {
      setAuthNote('Google sign-in did not finish. Please try again.');
    } else if (state === 'unconfigured') {
      setAuthNote(
        'Google sign-in is not set up on this site yet. The owner must add the Google sign-in keys.',
      );
    }
    if (state) {
      params.delete('auth');
      const rest = params.toString();
      window.history.replaceState(
        null,
        '',
        rest ? `${window.location.pathname}?${rest}` : window.location.pathname,
      );
    }
  }, []);

  const signOut = useCallback(async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } catch {
      /* Clear the local state anyway. */
    }
    setUser(null);
    setPro(null);
  }, []);

  /* Service worker: caches the page shell, map tiles and chunks for offline use. */
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    if (!window.isSecureContext) return;
    navigator.serviceWorker
      .register('/sw.js')
      .then(() => navigator.serviceWorker.ready)
      .then((registration) => {
        // Cache this page's own code and styles now, so one online visit is enough offline.
        const urls = performance
          .getEntriesByType('resource')
          .map((entry) => entry.name)
          .filter((name) => {
            try {
              const url = new URL(name);
              return url.origin === window.location.origin && !url.pathname.startsWith('/api/');
            } catch {
              return false;
            }
          });
        if (urls.length > 0) registration.active?.postMessage({ type: 'warm', urls });
      })
      .catch(() => {
        /* offline support is optional; the page still works online */
      });
  }, []);

  /* ---------------------------------------------------------------- */
  /* Preferences                                                       */
  /* ---------------------------------------------------------------- */

  useEffect(() => {
    autoRef.current = auto;
    intervalRef.current = intervalSec;
    shareRef.current = share;
  }, [auto, intervalSec, share]);

  useEffect(() => {
    try {
      const stored = localStorage.getItem('signal.prefs.v1');
      try {
        localStorage.removeItem('signal.trip.v1');
      } catch {
        /* ignore storage errors */
      }
      if (stored) {
        const parsed = JSON.parse(stored) as {
          auto?: unknown;
          interval?: unknown;
          share?: unknown;
        };
        if (typeof parsed.auto === 'boolean') setAuto(parsed.auto);
        if (
          typeof parsed.interval === 'number' &&
          INTERVALS.some((option) => option.value === parsed.interval)
        ) {
          setIntervalSec(parsed.interval);
        }
        if (typeof parsed.share === 'boolean') setShare(parsed.share);
      }

      const storedHistory = localStorage.getItem('signal.history.v1');
      if (storedHistory) {
        const parsed = JSON.parse(storedHistory) as unknown;
        if (Array.isArray(parsed)) setHistory(parsed.filter(isTestResult).slice(-MAX_HISTORY));
      }
    } catch {
      /* storage can be unavailable in private modes */
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem(
        'signal.prefs.v1',
        JSON.stringify({ auto, interval: intervalSec, share }),
      );
    } catch {
      /* ignore quota errors */
    }
  }, [hydrated, auto, intervalSec, share]);

  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem('signal.history.v1', JSON.stringify(history.slice(-MAX_HISTORY)));
    } catch {
      /* ignore quota errors */
    }
  }, [hydrated, history]);

  /* ---------------------------------------------------------------- */
  /* Offline queue                                                     */
  /* ---------------------------------------------------------------- */

  const refreshPending = useCallback(async (): Promise<QueueItem[]> => {
    const items = await listQueue();
    pendingRef.current = items;
    setPending(items);
    return items;
  }, []);

  /** Uploads queued results in batches and queued Wi-Fi spots one by one. */
  const syncQueue = useCallback(async () => {
    if (syncingRef.current) return;
    if (typeof navigator === 'undefined' || !navigator.onLine) return;

    syncingRef.current = true;
    setSyncing(true);
    let progressed = false;
    try {
      let items = await listQueue();
      if (items.length === 0) {
        pendingRef.current = [];
        setPending([]);
        return;
      }

      // Drop old no-network and mobile-data points instead of uploading them.
      const stale = items.filter(isNoWifiQueuedResult);
      if (stale.length > 0) {
        await deleteQueueItems(stale.map((item) => item.id));
        items = items.filter((item) => !isNoWifiQueuedResult(item));
        progressed = true;
      }

      const results = items.filter((item): item is ResultItem => item.type === 'result');
      for (let index = 0; index < results.length; index += BATCH_SIZE) {
        const batch = results.slice(index, index + BATCH_SIZE);
        const response = await fetch('/api/results', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ items: batch.map((item) => item.payload) }),
        });
        if (!response.ok) break;
        await deleteQueueItems(batch.map((item) => item.id));
        progressed = true;
      }

      const spots = items.filter((item): item is SpotItem => item.type === 'spot');
      let spotsSynced = false;
      for (const item of spots) {
        const response = await fetch('/api/wifi', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(item.payload),
        });
        if (!response.ok) break;
        await deleteQueueItems([item.id]);
        progressed = true;
        spotsSynced = true;
      }
      if (spotsSynced) await loadWifi();

      await refreshPending();
      if (progressed) await loadRef.current();
    } catch {
      /* connection dropped again: the queue stays for the next try */
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  }, [loadWifi, refreshPending]);

  useEffect(() => {
    let disposed = false;
    void listQueue().then(async (items) => {
      const stale = items.filter(isNoWifiQueuedResult);
      if (stale.length > 0) {
        await deleteQueueItems(stale.map((item) => item.id));
        items = items.filter((item) => !isNoWifiQueuedResult(item));
      }
      if (disposed) return;
      pendingRef.current = items;
      setPending(items);
    });
    const id = window.setInterval(() => {
      if (navigator.onLine && pendingRef.current.length > 0) void syncQueue();
    }, 30_000);
    return () => {
      disposed = true;
      window.clearInterval(id);
    };
  }, [syncQueue]);

  useEffect(() => {
    const update = () => {
      const now = typeof navigator === 'undefined' ? true : navigator.onLine;
      setOnline(now);
      setLink(detectLinkState());
      if (now) void syncQueue();
    };
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') setLink(detectLinkState());
    }, 15_000);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, [syncQueue]);

  /* ---------------------------------------------------------------- */
  /* Measurement loop                                                  */
  /* ---------------------------------------------------------------- */

  /**
   * Finds the device position.
   * With useGps the browser asks for a real GPS fix, which also works with no internet.
   * With allowStale off, a stored old position is never used (a moving car must not
   * drop dead zones on a previous stop).
   */
  const resolveLocation = useCallback(
    async (useGps = false, allowStale = true): Promise<Coords | null> => {
      // With location blocked, stop at once: basic tests do not need a place.
      if ((await geolocationPermission()) === 'denied') return null;
      const attempts: Array<{ maximumAge: number; timeout: number; highAccuracy?: boolean }> = useGps
        ? [
            { maximumAge: 0, timeout: 15_000, highAccuracy: true },
            { maximumAge: 0, timeout: 8_000, highAccuracy: false },
          ]
        : [
            // Reuse a fix from the last 30 s when the browser has one, so the radio stays off.
            { maximumAge: 30_000, timeout: 10_000 },
            // GPS also works with no internet, so it is the fallback.
            { maximumAge: 0, timeout: 12_000, highAccuracy: true },
            { maximumAge: 1_800_000, timeout: 6_000 },
          ];
      for (const attempt of attempts) {
        try {
          const coords = await getApproxLocation(attempt);
          geoRef.current = { ...coords, at: Date.now() };
          return coords;
        } catch {
          /* try the next way */
        }
      }
      if (useGps && geoRef.current && Date.now() - geoRef.current.at < 60_000) {
        return { lat: geoRef.current.lat, lng: geoRef.current.lng };
      }
      if (!allowStale) return null;
      try {
        const stored = localStorage.getItem('signal.lastpos.v1');
        if (stored) {
          const previous = JSON.parse(stored) as { lat?: unknown; lng?: unknown };
          if (typeof previous.lat === 'number' && typeof previous.lng === 'number') {
            return { lat: previous.lat, lng: previous.lng };
          }
        }
      } catch {
        /* ignore storage errors */
      }
      return null;
    },
    [],
  );

  /** Distance moved since the last shared test, clamped to a 2–10 km radius. */
  const radiusFor = useCallback((coords: Coords): number => {
    // The first test starts at 2 km.
    try {
      const stored = localStorage.getItem('signal.lastpos.v1');
      if (!stored) return 2;
      const previous = JSON.parse(stored) as { lat?: unknown; lng?: unknown };
      if (typeof previous.lat !== 'number' || typeof previous.lng !== 'number') return 2;
      return radiusForMove(distanceKm({ lat: previous.lat, lng: previous.lng }, coords));
    } catch {
      return 2;
    }
  }, []);

  const rememberPosition = useCallback((coords: Coords) => {
    try {
      localStorage.setItem('signal.lastpos.v1', JSON.stringify(coords));
    } catch {
      /* ignore quota errors */
    }
  }, []);

  const runTest = useCallback(async () => {
    if (runningRef.current || longBusyRef.current) return;

    setLinkNote('');
    setSkipReason(null);

    // Wi-Fi off, airplane mode or no network: stop before wasting a test.
    if (detectLinkState().offline) {
      setLinkNote(
        'No network detected. Wi-Fi is off, airplane mode is on, or there is no connection. No point was saved.',
      );
      setPhase('done');
      setProgress(0);
      setLive({});
      setError(null);
      if (autoRef.current) {
        const next = Date.now() + intervalRef.current * 1000;
        nextRunRef.current = next;
        setNextRunAt(next);
      }
      return;
    }

    runningRef.current = true;
    setRunning(true);
    setPhase('latency');
    setProgress(0);
    setLive({});
    setError(null);
    setShareError(null);
    setNotPlotted(false);

    const startedAt = Date.now();

    // Ask for a location while the test runs, so a slow lookup overlaps it.
    const locationPromise: Promise<Coords | null> = shareRef.current
      ? resolveLocation(false, true)
      : Promise.resolve(null);

    try {
      let probeReplied = false;
      let downloadReplied = false;
      let latencyMs = 5000;
      let jitterMs = 1500;
      try {
        const ping = await measureLatency();
        probeReplied = true;
        latencyMs = ping.latency;
        jitterMs = ping.jitter;
      } catch {
        // No probe came back. Keep the test and score it as a weak link.
      }
      setLive({ latencyMs, jitterMs });

      const tag = connectionTag();
      // On mobile data: Wi-Fi is off or not connected. Do a light check only.
      const mobileOnly = probeReplied && tag === 'mobile';
      setPhase(mobileOnly ? 'sharing' : 'download');

      let downloadMbps = 0.01;
      if (mobileOnly) {
        downloadMbps = 0.001;
      } else {
        try {
          downloadMbps = await measureDownload(
            (sample) => {
              setProgress(sample.fraction);
              setLive((current) => ({ ...current, downloadMbps: sample.mbps }));
            },
            latencyMs,
            { bytes: TEST_BYTES, minDurationMs: TEST_MIN_MS, minBytes: TEST_MIN_BYTES },
          );
          downloadReplied = true;
        } catch {
          // Nothing arrived in time.
          downloadMbps = 0.01;
          setLive((current) => ({ ...current, downloadMbps }));
        }
      }

      // No probe reply and no download reply: Wi-Fi is off, airplane mode is on, or no network.
      if (!probeReplied && !downloadReplied) {
        setSkipReason(
          'No network detected. Wi-Fi is off, airplane mode is on, or there is no connection. No point was saved.',
        );
        setPhase('done');
        setProgress(0);
        return;
      }

      const kind: MeasurementKind = mobileOnly ? 'mobile' : 'test';
      const quality = kind === 'test' ? computeQuality({ downloadMbps, latencyMs, jitterMs }) : 0;

      const browserOnline = typeof navigator === 'undefined' || navigator.onLine;
      const connection = tag;

      const result: TestResult = {
        id: `local-${startedAt}`,
        ts: startedAt,
        downloadMbps: roundTo(downloadMbps, 2),
        latencyMs: roundTo(latencyMs, 2),
        jitterMs: roundTo(jitterMs, 2),
        quality,
        lat: null,
        lng: null,
        k: kind,
      };

      setReading(result);
      setHistory((previous) => [...previous, result].slice(-MAX_HISTORY));
      setPhase('sharing');

      // Wi-Fi is off or the device is on mobile data: keep it here, not on the map.
      if (mobileOnly) {
        setSkipReason('Wi-Fi is off or this device is on mobile data. No map point was saved.');
        setPhase('done');
        setProgress(0);
        return;
      }

      let coords: Coords | null = null;
      let radiusKm: number | null = null;
      if (shareRef.current) coords = await locationPromise;
      if (coords) {
        setMe(coords);
        radiusKm = radiusFor(coords);
        result.lat = coords.lat;
        result.lng = coords.lng;
      } else {
        setGeoNote(
          shareRef.current
            ? 'Location is off or not available. The test ran, but it is not on the map.'
            : 'Location sharing is off. The test ran, but it is not on the map.',
        );
      }

      // Tests work without location. Only located results are added to the map.
      if (!coords) {
        setNotPlotted(true);
        setShareError(null);
        setPhase('done');
        setProgress(0);
        return;
      }

      const payload: QueuedResult = {
        downloadMbps: result.downloadMbps,
        latencyMs: result.latencyMs,
        jitterMs: result.jitterMs,
        lat: coords?.lat ?? null,
        lng: coords?.lng ?? null,
        radiusKm,
        connection,
        kind,
        note: null,
        at: startedAt,
      };

      let shared = false;
      let shareFailure: unknown = null;
      if (browserOnline) {
        try {
          const body = JSON.stringify(payload);
          // On a weak link the upload can fail or return 5xx: try twice before queueing.
          let response: Response | null = null;
          let lastError: unknown = null;
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const next = await fetch('/api/results', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
              });
              if (next.status < 500 && next.status !== 429) {
                response = next;
                break;
              }
              lastError = new Error(`Could not share this test (${next.status})`);
            } catch (networkError) {
              lastError = networkError;
            }
            if (attempt < 1) await new Promise((resolve) => setTimeout(resolve, 1200));
          }
          if (!response) {
            throw lastError instanceof Error ? lastError : new Error('Could not reach the server.');
          }
          if (!response.ok) {
            const data = (await response.json().catch(() => null)) as { error?: string } | null;
            throw new Error(data?.error ?? `Could not share this test (${response.status})`);
          }
          shared = true;
        } catch (failure) {
          shareFailure = failure;
        }
      }

      if (shared) {
        setShareError(null);
        if (coords) rememberPosition(coords);
        await loadRef.current();
      } else {
        const rejected =
          shareFailure instanceof Error && /\((400|413|422)\)/.test(shareFailure.message);
        if (rejected) {
          setShareError(
            shareFailure instanceof Error ? shareFailure.message : 'Could not share this test.',
          );
        } else {
          await addQueueItem('result', payload);
          await refreshPending();
          setShareError('Saved on this device. It will upload when you are online.');
        }
        if (coords) rememberPosition(coords);
        if (browserOnline && navigator.onLine) void syncQueue();
      }

      setPhase('done');
      setProgress(0);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The test could not finish.');
      setPhase('error');
    } finally {
      runningRef.current = false;
      setRunning(false);
      setLive({});

      if (autoRef.current) {
        const next = Date.now() + intervalRef.current * 1000;
        nextRunRef.current = next;
        setNextRunAt(next);
      } else {
        nextRunRef.current = null;
        setNextRunAt(null);
      }
    }
  }, [resolveLocation, radiusFor, rememberPosition, refreshPending, syncQueue]);

  useEffect(() => {
    if (!hydrated || startedRef.current) return;
    startedRef.current = true;
    if (autoRef.current) void runTest();
  }, [hydrated, runTest]);

  // Keep testing when the page is hidden, as far as the phone allows. Hidden tabs
  // get slower timers, so also check at once when the page is shown again.
  useEffect(() => {
    if (!hydrated) return;
    const runIfDue = () => {
      if (!autoRef.current || runningRef.current || longBusyRef.current) return;
      const due = nextRunRef.current;
      if (due !== null && Date.now() >= due) void runTest();
    };
    const id = window.setInterval(runIfDue, 1000);
    document.addEventListener('visibilitychange', runIfDue);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', runIfDue);
    };
  }, [hydrated, runTest]);

  /* ---------------------------------------------------------------- */
  /* Actions                                                           */
  /* ---------------------------------------------------------------- */

  const changeAuto = (next: boolean) => {
    setAuto(next);
    autoRef.current = next;
    if (!next) {
      nextRunRef.current = null;
      setNextRunAt(null);
    } else if (!runningRef.current) {
      const at = Date.now() + 600;
      nextRunRef.current = at;
      setNextRunAt(at);
    }
  };

  const changeInterval = (seconds: number) => {
    setIntervalSec(seconds);
    intervalRef.current = seconds;
    if (autoRef.current && !runningRef.current) {
      const at = Date.now() + seconds * 1000;
      nextRunRef.current = at;
      setNextRunAt(at);
    }
  };

  const toggleShare = useCallback(async () => {
    if (shareRef.current) {
      shareRef.current = false;
      setShare(false);
      setMe(null);
      geoRef.current = null;
      setGeoNote('Location sharing is off. Tests still run, but they are not added to the map.');
      return;
    }

    setLocating(true);
    try {
      const coords = await resolveLocation(false, true);
      if (!coords) throw new Error('Location is unavailable on this device.');
      shareRef.current = true;
      setShare(true);
      setMe(coords);
      setGeoNote('Approximate location on — rounded to about 1 km before it is stored.');
      if (!runningRef.current) void runTest();
    } catch (failure) {
      setGeoNote(locationErrorMessage(failure));
    } finally {
      setLocating(false);
    }
  }, [resolveLocation, runTest]);

  const markNoWifi = useCallback(async () => {
    const linkNow = detectLinkState();
    if (linkNow.offline) {
      setActionNote(
        'No network detected. Wi-Fi is off, airplane mode is on, or there is no connection. No point was saved.',
      );
      return;
    }
    if (linkNow.mobile) {
      setActionNote('Wi-Fi is off or this device is on mobile data. No "No Wi-Fi" point was saved.');
      return;
    }
    setActionNote('Getting your location…');
    const coords = await resolveLocation(true, false);
    if (!coords) {
      setActionNote('No location fix yet. Turn location on, or move where the sky is open, then try again.');
      return;
    }
    const at = Date.now();
    const payload: QueuedResult = {
      ...NO_SIGNAL,
      lat: coords.lat,
      lng: coords.lng,
      radiusKm: radiusFor(coords),
      connection: 'none',
      kind: 'nosignal',
      note: null,
      at,
    };
    setMe(coords);
    geoRef.current = { ...coords, at };
    rememberPosition(coords);
    await addQueueItem('result', payload);
    const items = await refreshPending();
    const time = new Date(at).toLocaleTimeString();
    setActionNote(
      typeof navigator !== 'undefined' && navigator.onLine
        ? `Marked "No Wi-Fi here" at ${time}. Uploading…`
        : `Marked "No Wi-Fi here" at ${time}. Saved on this device — ${items.length} waiting to upload.`,
    );
    if (typeof navigator !== 'undefined' && navigator.onLine) void syncQueue();
  }, [resolveLocation, radiusFor, rememberPosition, refreshPending, syncQueue]);

  const logWifi = useCallback(() => {
    if (!authConfigured) {
      setActionNote('Adding Wi-Fi spots needs Google sign-in setup first.');
      return;
    }
    if (!user) {
      setActionNote('Sign in with Google first, then tap Log this Wi-Fi.');
      return;
    }
    setActionNote('Opening the Wi-Fi form and finding your location…');
    setSpotFormKey((value) => value + 1);
  }, [authConfigured, user]);

  const queueSpot = useCallback(
    async (spot: WifiSpot) => {
      const payload: QueuedSpot = {
        name: spot.name,
        password: spot.password,
        place: spot.place,
        note: spot.note ?? null,
        lat: spot.lat,
        lng: spot.lng,
        at: spot.ts,
      };
      await addQueueItem('spot', payload);
      await refreshPending();
      if (typeof navigator !== 'undefined' && navigator.onLine) void syncQueue();
    },
    [refreshPending, syncQueue],
  );

  /* ---------------------------------------------------------------- */
  /* Longer tests                                                      */
  /* ---------------------------------------------------------------- */

  const handleLongBusy = useCallback((busy: boolean) => {
    longBusyRef.current = busy;
    setLongBusy(busy);
  }, []);

  /** Sends one result, or keeps it in the offline queue when the upload fails. */
  const publishResult = useCallback(
    async (payload: QueuedResult): Promise<{ shared: boolean; message: string }> => {
      const browserOnline = typeof navigator === 'undefined' || navigator.onLine;
      if (browserOnline) {
        try {
          const response = await fetch('/api/results', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          if (response.ok) {
            await loadRef.current();
            return { shared: true, message: 'The average is now on the shared map.' };
          }
          const data = (await response.json().catch(() => null)) as { error?: string } | null;
          const message = data?.error ?? `Could not share this result (${response.status})`;
          if (response.status < 500 && response.status !== 429) {
            return { shared: false, message };
          }
          throw new Error(message);
        } catch {
          /* network drop or server error: use the offline queue below */
        }
      }
      await addQueueItem('result', payload);
      await refreshPending();
      if (typeof navigator !== 'undefined' && navigator.onLine) void syncQueue();
      return { shared: false, message: 'Saved on this device. The average will upload when you are online.' };
    },
    [refreshPending, syncQueue],
  );

  /** Plots a long-test average. Without location the result stays on the page only. */
  const plotLongMetrics = useCallback(
    async (metrics: Metrics, label: string): Promise<{ mapped: boolean; message: string }> => {
      const linkNow = detectLinkState();
      if (linkNow.offline || linkNow.mobile) {
        return {
          mapped: false,
          message: `${label} is kept on this page only. Wi-Fi is off, airplane mode is on, or this device is on mobile data.`,
        };
      }
      if (!shareRef.current) {
        return {
          mapped: false,
          message: `${label} is kept on this page only. Turn on "Share approximate location" to plot it on the map.`,
        };
      }
      if ((await geolocationPermission()) === 'denied') {
        return {
          mapped: false,
          message: `${label} is kept on this page only. Location is blocked, so it was not plotted.`,
        };
      }
      const coords = await resolveLocation(false, true);
      if (!coords) {
        return {
          mapped: false,
          message: `${label} is kept on this page only. Location is off, so it was not plotted.`,
        };
      }
      setMe(coords);
      const at = Date.now();
      const payload: QueuedResult = {
        downloadMbps: roundTo(metrics.downloadMbps, 2),
        latencyMs: roundTo(metrics.latencyMs, 2),
        jitterMs: roundTo(metrics.jitterMs, 2),
        lat: coords.lat,
        lng: coords.lng,
        radiusKm: radiusFor(coords),
        connection: connectionTag(),
        kind: 'test',
        note: label,
        at,
      };
      rememberPosition(coords);
      const published = await publishResult(payload);
      return { mapped: published.shared, message: published.message };
    },
    [publishResult, radiusFor, rememberPosition, resolveLocation],
  );

  /* ---------------------------------------------------------------- */
  /* Derived values                                                    */
  /* ---------------------------------------------------------------- */

  const last = reading ?? (history.length > 0 ? history[history.length - 1] : null);

  const qualityValue = last?.quality ?? null;
  const grade = qualityValue == null ? null : gradeOf(qualityValue);

  const pendingResults = pending.filter((item): item is ResultItem => item.type === 'result');
  const pendingSpots = pending
    .filter((item): item is SpotItem => item.type === 'spot')
    .map((item) => pendingSpotToSpot(item, user?.name ?? null));
  const pendingPoints = pendingResults
    .map((item) => pendingResultToPoint(item.payload))
    .filter((point): point is SnapshotPoint => point != null);
  const mapPoints = [...snapshot.points, ...pendingPoints];
  const allSpots = [...pendingSpots, ...wifiSpots];
  const waitingResults = pendingResults.length;

  const phaseText = useMemo(() => {
    void clock;
    if (phase === 'latency') return 'Measuring round-trip latency…';
    if (phase === 'download') return `Streaming the test file · ${Math.round(progress * 100)}%`;
    if (phase === 'sharing') return 'Adding this device to the shared map…';
    if (phase === 'error') return error ?? 'The test could not finish.';
    if (phase === 'done') {
      if (skipReason) return skipReason;
      if (notPlotted) return 'Test complete. Shown here only — turn on location to plot tests.';
      const where = shareError ? 'Saved on this device.' : 'Shared with everyone.';
      if (last?.k === 'mobile') return `Light check done (mobile data, no download). ${where}`;
      if (last?.k === 'nosignal') return `No connection here. ${where}`;
      return `Test complete. ${where}`;
    }
    if (last?.k === 'mobile') return 'Last check: on mobile data, no download ran.';
    if (last) return `Last test ${timeAgo(last.ts)}.`;
    return 'Waiting for the first measurement.';
  }, [phase, progress, error, last, clock, shareError, notPlotted, skipReason]);

  const progressPct =
    phase === 'latency'
      ? 9
      : phase === 'download'
        ? 10 + progress * 85
        : phase === 'sharing'
          ? 97
          : phase === 'done'
            ? 100
            : 0;

  const intervalLabel =
    INTERVALS.find((option) => option.value === intervalSec)?.label.toLowerCase() ?? '1 min';

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-inner">
          <a className="brand" href="#top" aria-label="Signal home">
            <span className="brand-mark" aria-hidden="true">
              <svg viewBox="0 0 32 32">
                <circle cx="16" cy="23" r="2.7" fill="currentColor" />
                <path
                  d="M10.4 17.1a8 8 0 0 1 11.2 0"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                />
                <path
                  d="M5.9 12.3a14.4 14.4 0 0 1 20.2 0"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  opacity=".45"
                />
              </svg>
            </span>
            <span className="brand-name">SIGNAL</span>
            <span className="brand-sub">Wi-Fi field atlas</span>
          </a>

          <div className="topbar-right">
            {(!online || waitingResults > 0) && (
              <span className={`live-pill ${online ? '' : 'offline'}`}>
                <span className="pulse-dot" />
                {online
                  ? `${pending.length} waiting to upload`
                  : `Offline${pending.length > 0 ? ` · ${pending.length} waiting` : ''}`}
              </span>
            )}
            <span className="live-pill">
              <span className="pulse-dot" />
              {formatCount(snapshot.stats.tests)} mapped ·{' '}
              all time
            </span>
            <AccountMenu user={user} pro={pro} onSignOut={() => void signOut()} />
          </div>
        </div>
      </header>

      <main id="top" className="page">
        <section className="hero">
          <div className="hero-copy">
            <p className="eyebrow">Crowd-sourced network survey</p>
            <h1>
              Know where <em>Wi-Fi works.</em>
            </h1>
            <p className="lede">
              Leave this page open while you drive. It tests download speed, latency and jitter,
              then paints each result on a shared heatmap. It also marks the pockets with no
              signal at all.
            </p>
            <div className="hero-notes">
              <span>up to 2 MB per test</span>
              <span>every {intervalLabel}</span>
              <span>logs dead zones offline</span>
              <span>keeps testing when hidden</span>
            </div>
            {authNote && (
              <p className="hero-notice" role="status">
                {authNote}
              </p>
            )}
          </div>
        </section>

        <div className="layout">
          <section className="panel map-panel">
            <header className="panel-head">
              <div className="panel-title">
                <h2>Shared heatmap</h2>
                <p className="panel-sub">
                  All time · {formatCount(snapshot.stats.tests)} mapped
                  {pendingResultCount(pending) > 0 ? ` · ${pendingResultCount(pending)} waiting` : ''}
                </p>
              </div>
              <div className="map-tools">
                <span className="export-links">
                  Export:
                  <a href="/api/results/export?format=csv">CSV</a>
                  <a href="/api/results/export?format=geojson">GeoJSON</a>
                  <a href="/api/results/export?format=gpx">GPX</a>
                </span>
              </div>
            </header>

            <HeatMap
              points={mapPoints}
              me={share ? me : null}
              loading={loading}
              focusKey={snapshot.stats.tests + pendingPoints.length}
              wifiSpots={allSpots}
              focusRequest={focusRequest}
              onPlaceSelect={setPlaceAnchor}
              picking={pickingSpot}
              onMapClick={(coords) => {
                if (!pickingSpot) return;
                setSpotCoords({
                  lat: roundTo(coords.lat, 4),
                  lng: roundTo(coords.lng, 4),
                });
                setPickingSpot(false);
              }}
            />

            <WifiFinder
              spots={allSpots}
              anchor={
                placeAnchor ??
                (share && me ? { lat: me.lat, lng: me.lng, label: 'your location' } : null)
              }
              me={share ? me : null}
              coords={spotCoords}
              onCoords={setSpotCoords}
              picking={pickingSpot}
              onPicking={setPickingSpot}
              onFocus={(spot) => {
                focusIdRef.current += 1;
                setFocusRequest({ lat: spot.lat, lng: spot.lng, id: focusIdRef.current });
              }}
              onAdded={(spot) => {
                setWifiSpots((previous) => [
                  spot,
                  ...previous.filter((item) => item.id !== spot.id),
                ]);
                setSpotCoords(null);
                setPickingSpot(false);
                focusIdRef.current += 1;
                setFocusRequest({ lat: spot.lat, lng: spot.lng, id: focusIdRef.current });
              }}
              onQueued={(spot) => void queueSpot(spot)}
              onRemoved={(id) =>
                setWifiSpots((previous) => previous.filter((item) => item.id !== id))
              }
              onRefresh={() => void loadWifi()}
              user={user}
              authConfigured={authConfigured}
              preferGps={false}
              openFormKey={spotFormKey}
            />

          </section>

          <aside className="panel control">
            <header className="panel-head">
              <div>
                <h2>This device</h2>
                <p className="panel-sub">Continuous check</p>
              </div>
              <span className={`status-chip ${running ? 'is-live' : ''}`}>
                <span /> {running ? 'testing' : auto ? 'auto' : 'manual'}
              </span>
            </header>

            <div className="gauge-block">
              <Gauge value={qualityValue} active={running} />
              <div className="gauge-copy">
                <span
                  className="grade-label"
                  style={{ color: grade?.color ?? 'var(--muted)' }}
                >
                  {grade?.label ?? 'No score yet'}
                </span>
                <p className="verdict">
                  {qualityValue == null
                    ? 'Your first test sets the baseline.'
                                          : last?.k === 'nosignal'
                        ? 'No connection here.'
                        : last?.k === 'mobile'
                          ? 'Mobile data here. No Wi-Fi check ran.'
                          : verdictOf(qualityValue)}
                </p>
                <p className="phase-text" aria-live="polite">
                  {phaseText}
                </p>
              </div>
            </div>

            <div className="progress-track" data-active={running}>
              <i style={{ width: `${progressPct}%` }} />
            </div>

            <button
              type="button"
              className="btn primary"
              onClick={() => void runTest()}
              disabled={running || longBusy}
            >
              {running ? (
                <>
                  <span className="spinner" /> Running test…
                </>
              ) : (
                <>
                  <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                    <path d="M4 2.4v11.2l9-5.6-9-5.6Z" fill="currentColor" />
                  </svg>
                  Run test now
                </>
              )}
            </button>

            <div className="settings">
              <div className="setting">
                <span className="setting-label">Auto-test</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={auto}
                  aria-label="Test automatically on an interval"
                  className={`switch ${auto ? 'on' : ''}`}
                  onClick={() => changeAuto(!auto)}
                >
                  <span />
                </button>
              </div>

              <div className="setting">
                <label className="setting-label" htmlFor="interval">
                  Every
                </label>
                <select
                  id="interval"
                  className="select"
                  value={intervalSec}
                  disabled={!auto}
                  onChange={(event) => changeInterval(Number(event.target.value))}
                >
                  {INTERVALS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="setting setting-tall">
                <div>
                  <span className="setting-label">Share approximate location</span>
                  <p className="setting-hint">
                    {locating
                      ? 'Asking your browser…'
                      : share
                        ? 'On · rounded to about 1 km'
                        : 'Off · tests run but stay off the map'}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={share}
                  aria-label="Share approximate location"
                  className={`switch ${share ? 'on' : ''}`}
                  onClick={() => void toggleShare()}
                  disabled={locating}
                >
                  <span />
                </button>
              </div>
            </div>

            <div className="trip-box">
              <div className="trip-row">
                <span className="setting-label">Dead zones</span>
                <span className={`chip ${online && !link.offline ? 'ok' : 'amber'}`}>
                  {syncing
                    ? 'uploading…'
                    : link.offline
                      ? 'no network'
                      : link.mobile
                        ? 'mobile data'
                        : !online
                          ? 'offline'
                          : pending.length > 0
                            ? `${pending.length} waiting`
                            : 'online'}
                </span>
              </div>
              <p className="setting-hint">
                Points save on this device when there is no signal, then upload when the
                connection comes back. On mobile data, the app saves a light check and skips the
                big download.
              </p>

              <div className="trip-actions">
                <button
                  type="button"
                  className="map-btn"
                  onClick={() => void markNoWifi()}
                  disabled={running}
                >
                  No Wi-Fi here
                </button>
                <button type="button" className="map-btn" onClick={logWifi}>
                  Log this Wi-Fi
                </button>
              </div>

              {link.offline && (
                <p className="notice trip-notice">
                  No network detected. Wi-Fi is off, airplane mode is on, or there is no connection.
                  Tests pause and no points are saved.
                </p>
              )}
              {!link.offline && link.mobile && (
                <p className="notice trip-notice">
                  Mobile data detected. Wi-Fi is off or not connected. No map points are saved.
                </p>
              )}
              {linkNote && <p className="notice trip-notice">{linkNote}</p>}
              {actionNote && <p className="notice trip-notice">{actionNote}</p>}
              {waitingResults > 0 && (
                <p className="setting-hint trip-status">
                  {waitingResults} point{waitingResults === 1 ? '' : 's'} waiting to upload. They
                  join the export after sync.
                </p>
              )}
            </div>

            <div className="panel-meta">
              <span>
                {auto ? (
                  nextRunAt ? (
                    <>
                      Next test <Countdown until={nextRunAt} />
                    </>
                  ) : (
                    'Auto-test on'
                  )
                ) : (
                  'Auto-test off'
                )}
              </span>
              <span>up to 2 MB / test</span>
            </div>

            {geoNote && <p className="notice">{geoNote}</p>}
            {shareError && <p className="notice warn">{shareError}</p>}

            <div className="session">
              <div className="session-head">
                <span>This device · last {history.length}</span>
                <span className="dim">quality trend</span>
              </div>
              <Sparkline values={history.map((item) => item.quality).slice(-28)} />
            </div>
          </aside>
        </div>

        <AdSlot pro={Boolean(pro?.active)} />

        <LongTests
          disabled={running}
          initialMetrics={
            last && (!last.k || last.k === 'test')
              ? {
                  downloadMbps: last.downloadMbps,
                  latencyMs: last.latencyMs,
                  jitterMs: last.jitterMs,
                }
              : null
          }
          onBusyChange={handleLongBusy}
          onPlot={plotLongMetrics}
        />

        <ProPanel
          user={user}
          authConfigured={authConfigured}
          pro={pro}
          onRefresh={loadAccount}
        />

        <footer className="footer">
          <div className="footer-left">
            <span className="brand-name small">SIGNAL</span>
            <span className="dim">
              A crowd-sourced Wi-Fi atlas. Measures the link from this device to the test server,
              not your router’s radio.
            </span>
          </div>
          <div className="footer-right">
            <span className={`chip ${snapshot.storage !== 'memory' ? 'ok' : 'amber'}`}>
              {snapshot.storage === 'postgres'
                ? 'shared postgres'
                : snapshot.storage === 'd1'
                  ? 'shared cloudflare database'
                  : 'memory only'}
            </span>
            <span className="dim">Coordinates rounded to 2 decimals.</span>
          </div>
        </footer>
      </main>
    </div>
  );
}

function pendingResultCount(items: QueueItem[]): number {
  return items.filter((item) => item.type === 'result').length;
}

/* ------------------------------------------------------------------ */
/* Small pieces                                                        */
/* ------------------------------------------------------------------ */

function Countdown({ until }: { until: number | null }) {
  const [label, setLabel] = useState('');

  useEffect(() => {
    if (until == null) {
      setLabel('');
      return;
    }
    const update = () => setLabel(formatCountdown(until - Date.now()));
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [until]);

  if (until == null) return null;
  return <span className="countdown">{label}</span>;
}

function isTestResult(value: unknown): value is TestResult {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<TestResult>;
  return (
    typeof candidate.ts === 'number' &&
    typeof candidate.quality === 'number' &&
    typeof candidate.downloadMbps === 'number' &&
    typeof candidate.latencyMs === 'number' &&
    typeof candidate.jitterMs === 'number'
  );
}
