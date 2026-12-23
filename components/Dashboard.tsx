'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Gauge from './Gauge';
import HeatMap from './HeatMap';
import Sparkline from './Sparkline';
import WifiFinder from './WifiFinder';
import {
  distanceKm,
  getApproxLocation,
  locationErrorMessage,
  measureDownload,
  measureLatency,
  radiusForMove,
  type Coords,
} from '@/lib/measure';
import { computeQuality, gradeOf, roundTo, verdictOf } from '@/lib/quality';
import {
  formatCount,
  formatCountdown,
  timeAgo,
  timeTabLabel,
  timeWindowLabel,
} from '@/lib/format';
import { TIME_STARTS } from '@/lib/types';
import type { Snapshot, TestResult, TimeBucket, WifiSpot } from '@/lib/types';

const TEST_BYTES = 3_000_000;

const INTERVALS = [
  { value: 60, label: '1 min' },
  { value: 300, label: '5 min' },
  { value: 900, label: '15 min' },
  { value: 3600, label: '1 hour' },
];

type Phase = 'idle' | 'latency' | 'download' | 'sharing' | 'done' | 'error';
type LiveMetrics = Partial<Pick<TestResult, 'downloadMbps' | 'latencyMs' | 'jitterMs'>>;

export default function Dashboard({ initial }: { initial: Snapshot }) {
  const [snapshot, setSnapshot] = useState<Snapshot>(initial);
  const [timeStart, setTimeStart] = useState<number>(initial.requestedStart);
  const [loading, setLoading] = useState(false);

  const [phase, setPhase] = useState<Phase>('idle');
  const [progress, setProgress] = useState(0);
  const [live, setLive] = useState<LiveMetrics>({});
  const [reading, setReading] = useState<TestResult | null>(null);
  const [history, setHistory] = useState<TestResult[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  const [auto, setAuto] = useState(true);
  const [intervalSec, setIntervalSec] = useState(60);
  const [share, setShare] = useState(true);
  const [locating, setLocating] = useState(false);
  const [geoNote, setGeoNote] = useState('');
  const [me, setMe] = useState<Coords | null>(null);

  const [hydrated, setHydrated] = useState(false);
  const [nextRunAt, setNextRunAt] = useState<number | null>(null);
  const [clock, setClock] = useState(0);

  const [wifiSpots, setWifiSpots] = useState<WifiSpot[]>([]);
  const [spotCoords, setSpotCoords] = useState<Coords | null>(null);
  const [pickingSpot, setPickingSpot] = useState(false);
  const [placeAnchor, setPlaceAnchor] = useState<{ lat: number; lng: number; label: string } | null>(
    null,
  );
  const [focusRequest, setFocusRequest] = useState<{ lat: number; lng: number; id: number } | null>(
    null,
  );

  const timeRef = useRef<number>(initial.requestedStart);
  const requestIdRef = useRef(0);
  const runningRef = useRef(false);
  const autoRef = useRef(auto);
  const intervalRef = useRef(intervalSec);
  const shareRef = useRef(share);
  const nextRunRef = useRef<number | null>(null);
  const geoRef = useRef<{ lat: number; lng: number; at: number } | null>(null);
  const loadRef = useRef<() => Promise<void>>(async () => {});
  const startedRef = useRef(false);
  const alignedRef = useRef(false);
  const focusIdRef = useRef(0);

  /* ---------------------------------------------------------------- */
  /* Shared data                                                       */
  /* ---------------------------------------------------------------- */

  const loadSnapshot = useCallback(async (spinner = false) => {
    const requestId = ++requestIdRef.current;
    if (spinner) setLoading(true);

    try {
      const response = await fetch(`/api/results?time=${timeRef.current}`, {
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
  }, []);

  useEffect(() => {
    loadRef.current = () => loadSnapshot();
  }, [loadSnapshot]);

  /* Start on the viewer's own local window, which can differ from the server. */
  useEffect(() => {
    if (alignedRef.current) return;
    alignedRef.current = true;
    const localStart = Math.floor(new Date().getHours() / 4) * 4;
    if (localStart !== timeRef.current) {
      timeRef.current = localStart;
      setTimeStart(localStart);
      void loadSnapshot(true);
    }
  }, [loadSnapshot]);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible') void loadRef.current();
    };
    const poll = window.setInterval(refresh, 15_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(poll);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  useEffect(() => {
    const tick = window.setInterval(() => setClock((value) => value + 1), 20_000);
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
    }, 60_000);
    return () => window.clearInterval(id);
  }, [loadWifi]);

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
        if (Array.isArray(parsed)) setHistory(parsed.filter(isTestResult).slice(-40));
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
      localStorage.setItem('signal.history.v1', JSON.stringify(history.slice(-40)));
    } catch {
      /* ignore quota errors */
    }
  }, [hydrated, history]);

  /* ---------------------------------------------------------------- */
  /* Measurement loop                                                  */
  /* ---------------------------------------------------------------- */

  const resolveLocation = useCallback(async (): Promise<Coords | null> => {
    // Always try a fresh position first: the heat radius depends on movement.
    try {
      const coords = await getApproxLocation({ maximumAge: 0, timeout: 10_000 });
      geoRef.current = { ...coords, at: Date.now() };
      return coords;
    } catch {
      /* A weak link can fail the network lookup; try a cached position next. */
    }
    try {
      const coords = await getApproxLocation({ maximumAge: 1_800_000, timeout: 6_000 });
      geoRef.current = { ...coords, at: Date.now() };
      return coords;
    } catch {
      /* Fall back to the last place this device shared. */
    }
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
  }, []);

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
    if (runningRef.current) return;

    runningRef.current = true;
    setRunning(true);
    setPhase('latency');
    setProgress(0);
    setLive({});
    setError(null);
    setShareError(null);

    const startedAt = Date.now();

    // Ask for a location while the test runs, so a slow lookup overlaps it.
    const locationPromise: Promise<Coords | null> = shareRef.current
      ? resolveLocation()
      : Promise.resolve(null);

    try {
      let latencyMs = 5000;
      let jitterMs = 1500;
      try {
        const ping = await measureLatency();
        latencyMs = ping.latency;
        jitterMs = ping.jitter;
      } catch {
        // No probe came back. Keep the test and score it as a weak link.
      }
      setLive({ latencyMs, jitterMs });
      setPhase('download');

      let downloadMbps = 0.01;
      try {
        downloadMbps = await measureDownload(
          (sample) => {
            setProgress(sample.fraction);
            setLive((current) => ({ ...current, downloadMbps: sample.mbps }));
          },
          latencyMs,
          { bytes: TEST_BYTES },
        );
      } catch {
        // Nothing arrived in time. Still add a very low result for this place.
        downloadMbps = 0.01;
        setLive((current) => ({ ...current, downloadMbps }));
      }

      const quality = computeQuality({ downloadMbps, latencyMs, jitterMs });

      const result: TestResult = {
        id: `local-${startedAt}`,
        ts: Date.now(),
        downloadMbps: roundTo(downloadMbps, 2),
        latencyMs: roundTo(latencyMs, 2),
        jitterMs: roundTo(jitterMs, 2),
        quality,
        lat: null,
        lng: null,
      };

      setReading(result);
      setHistory((previous) => [...previous, result].slice(-40));
      setPhase('sharing');

      let coords: Coords | null = null;
      let radiusKm: number | null = null;
      if (shareRef.current) coords = await locationPromise;
      if (coords) {
        setMe(coords);
        radiusKm = radiusFor(coords);
      } else if (shareRef.current) {
        setGeoNote('Location is not available. This test is shared without a place.');
      }

      try {
        const body = JSON.stringify({
          downloadMbps: result.downloadMbps,
          latencyMs: result.latencyMs,
          jitterMs: result.jitterMs,
          lat: coords?.lat ?? null,
          lng: coords?.lng ?? null,
          radiusKm,
          connection: 'browser',
        });

        // On a weak link the upload can fail or return 5xx: try a few times before giving up.
        let response: Response | null = null;
        let lastError: unknown = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const next = await fetch('/api/results', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body,
            });
            if (next.status < 500) {
              response = next;
              break;
            }
            lastError = new Error(`Could not share this test (${next.status})`);
          } catch (networkError) {
            lastError = networkError;
          }
          if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
        }
        if (!response) {
          throw lastError instanceof Error ? lastError : new Error('Could not reach the server.');
        }

        if (!response.ok) {
          const payload = (await response.json().catch(() => null)) as { error?: string } | null;
          throw new Error(payload?.error ?? `Could not share this test (${response.status})`);
        }

        setShareError(null);
        if (coords) rememberPosition(coords);
        await loadRef.current();
      } catch (shareFailure) {
        setShareError(
          shareFailure instanceof Error ? shareFailure.message : 'Could not share this test.',
        );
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
  }, [resolveLocation, radiusFor, rememberPosition]);

  useEffect(() => {
    if (!hydrated || startedRef.current) return;
    startedRef.current = true;
    if (autoRef.current) void runTest();
  }, [hydrated, runTest]);

  useEffect(() => {
    if (!hydrated) return;
    const id = window.setInterval(() => {
      if (!autoRef.current || runningRef.current) return;
      if (document.visibilityState !== 'visible') return;
      const due = nextRunRef.current;
      if (due !== null && Date.now() >= due) void runTest();
    }, 1000);
    return () => window.clearInterval(id);
  }, [hydrated, runTest]);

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

  const changeTime = (start: number) => {
    if (start === timeStart) return;
    setTimeStart(start);
    timeRef.current = start;
    void loadSnapshot(true);
  };

  const toggleShare = useCallback(async () => {
    if (shareRef.current) {
      shareRef.current = false;
      setShare(false);
      setMe(null);
      geoRef.current = null;
      setGeoNote('Location sharing is off. Tests still count, but stay anonymous.');
      return;
    }

    setLocating(true);
    try {
      const coords = await getApproxLocation({ maximumAge: 0 });
      geoRef.current = { ...coords, at: Date.now() };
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
  }, [runTest]);

  /* ---------------------------------------------------------------- */
  /* Derived values                                                    */
  /* ---------------------------------------------------------------- */

  const last = reading ?? (history.length > 0 ? history[history.length - 1] : null);

  const qualityValue = last?.quality ?? null;
  const grade = qualityValue == null ? null : gradeOf(qualityValue);

  const displayedStart = snapshot.usedStart ?? snapshot.requestedStart;

  const phaseText = useMemo(() => {
    void clock;
    if (phase === 'latency') return 'Measuring round-trip latency…';
    if (phase === 'download') return `Streaming the test file · ${Math.round(progress * 100)}%`;
    if (phase === 'sharing') return 'Adding this device to the shared map…';
    if (phase === 'error') return error ?? 'The test could not finish.';
    if (phase === 'done') return 'Test complete. Shared with everyone.';
    if (last) return `Last test ${timeAgo(last.ts)}.`;
    return 'Waiting for the first measurement.';
  }, [phase, progress, error, last, clock]);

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
            <span className="live-pill">
              <span className="pulse-dot" />
              {formatCount(snapshot.stats.tests)} mapped · {timeTabLabel(displayedStart)}
            </span>
          </div>
        </div>
      </header>

      <main id="top" className="page">
        <section className="hero">
          <div className="hero-copy">
            <p className="eyebrow">Crowd-sourced network survey</p>
            <h1>
              A map... for <em>wifi?</em>
            </h1>
            <p className="lede">
              Leave this page open. It measures download speed, latency and jitter, then paints
              each result onto a shared heatmap. Pick a four-hour window to see how the network
              changes across the day.
            </p>
            <div className="hero-notes">
              <span>~3 MB per test</span>
              <span>every {intervalLabel}</span>
              <span>4-hour local windows</span>
              <span>pauses in background tabs</span>
            </div>
          </div>
        </section>

        <div className="layout">
          <section className="panel map-panel">
            <header className="panel-head">
              <div className="panel-title">
                <h2>Shared heatmap</h2>
                <p className="panel-sub">
                  {timeWindowLabel(displayedStart)} local time · last 7 days ·{' '}
                  {formatCount(snapshot.stats.tests)} mapped
                </p>
              </div>
              <div className="panel-tools">
                {snapshot.filledFrom !== null && (
                  <span
                    className="chip amber"
                    title={`No mapped tests in ${timeWindowLabel(
                      snapshot.requestedStart,
                    )} — using the nearest window that has data.`}
                  >
                    filled · {timeTabLabel(snapshot.filledFrom)}
                  </span>
                )}
                <TimeTabs value={timeStart} buckets={snapshot.buckets} onChange={changeTime} />
              </div>
            </header>

            <HeatMap
              points={snapshot.points}
              me={share ? me : null}
              loading={loading}
              focusKey={snapshot.usedStart ?? timeStart}
              wifiSpots={wifiSpots}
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
              spots={wifiSpots}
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
              disabled={running}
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
                        : 'Off · tests stay anonymous'}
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
              <span>~3 MB / test</span>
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

/* ------------------------------------------------------------------ */
/* Small pieces                                                        */
/* ------------------------------------------------------------------ */

function TimeTabs({
  value,
  buckets,
  onChange,
}: {
  value: number;
  buckets: TimeBucket[];
  onChange: (start: number) => void;
}) {
  const counts = new Map(buckets.map((bucket) => [bucket.start, bucket.tests]));

  return (
    <div className="time-tabs" role="tablist" aria-label="Time of day">
      {TIME_STARTS.map((start) => {
        const count = counts.get(start) ?? 0;
        return (
          <button
            key={start}
            type="button"
            role="tab"
            aria-selected={value === start}
            className={`time-tab ${value === start ? 'is-active' : ''}`}
            onClick={() => onChange(start)}
            title={`${timeWindowLabel(start)} local time — ${count} mapped test${
              count === 1 ? '' : 's'
            }`}
          >
            {timeTabLabel(start)}
            <i className={count > 0 ? 'has-data' : ''} aria-hidden="true" />
          </button>
        );
      })}
    </div>
  );
}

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
