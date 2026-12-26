'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  measureLatency,
  measureLatencyRun,
  measureSpeedRun,
  measureStabilityRun,
} from '@/lib/measure';
import { computeQuality, gradeOf, roundTo, type Metrics } from '@/lib/quality';
import type { LiveTestKey } from './LiveGraphs';

type TestKey = LiveTestKey;

const KEYS: TestKey[] = ['speed', 'latency', 'stability'];

type SpeedDone = {
  downloadMbps: number;
  latencyMs: number;
  jitterMs: number;
  quality: number;
};

type LatencyDone = {
  latencyMs: number;
  jitterMs: number;
  loss: number;
  min: number;
  max: number;
};

type StabilityDone = {
  downloadMbps: number;
  latencyMs: number;
  jitterMs: number;
  stability: number;
  loss: number;
  steps: number;
  quality: number;
};

type KeyNumbers = Record<TestKey, number>;
type KeyText = Record<TestKey, string>;

const SPEED_DURATION_MS = 8_000;
const LATENCY_SAMPLES = 20;
const LATENCY_GAP_MS = 400;
const STABILITY_STEPS = 20;
const STABILITY_STEP_MS = 1_000;

function mbpsText(value: number): string {
  return value >= 100 ? String(Math.round(value)) : value.toFixed(1);
}

function msText(value: number): string {
  return value >= 100 ? String(Math.round(value)) : value.toFixed(1);
}

const NO_PROGRESS: KeyNumbers = { speed: 0, latency: 0, stability: 0 };
const NO_LIVE_TEXT: KeyText = { speed: '', latency: '', stability: '' };

/**
 * Longer speed, latency and stability tests. Each test keeps its result on the page;
 * only the run average is sent to the map, and only when location is on.
 * Tests can run on their own or all at the same time from "Run tests now".
 */
export default function LongTests({
  disabled,
  runAllSignal,
  initialMetrics,
  onBusyChange,
  onActiveChange,
  onPlot,
  onGraphStart,
  onGraphSample,
}: {
  disabled: boolean;
  /** Bump this number to start speed, latency and stability together. */
  runAllSignal: number;
  initialMetrics: Metrics | null;
  onBusyChange: (busy: boolean) => void;
  onActiveChange: (active: TestKey[]) => void;
  onPlot: (metrics: Metrics, label: string) => Promise<{ mapped: boolean; message: string }>;
  onGraphStart: (key: TestKey) => void;
  onGraphSample: (key: TestKey, value: number) => void;
}) {
  const [active, setActive] = useState<TestKey[]>([]);
  const [progress, setProgress] = useState<KeyNumbers>(NO_PROGRESS);
  const [liveText, setLiveText] = useState<KeyText>(NO_LIVE_TEXT);
  const [speed, setSpeed] = useState<SpeedDone | null>(null);
  const [latency, setLatency] = useState<LatencyDone | null>(null);
  const [stability, setStability] = useState<StabilityDone | null>(null);
  const [notes, setNotes] = useState<Partial<Record<TestKey, string>>>({});

  const runningRef = useRef<Record<TestKey, boolean>>({
    speed: false,
    latency: false,
    stability: false,
  });
  const disabledRef = useRef(disabled);
  const runAllSeenRef = useRef(runAllSignal);
  const lastMetricsRef = useRef<Metrics | null>(initialMetrics);

  useEffect(() => {
    disabledRef.current = disabled;
  }, [disabled]);

  useEffect(() => {
    if (!lastMetricsRef.current && initialMetrics) lastMetricsRef.current = initialMetrics;
  }, [initialMetrics]);

  const syncActive = useCallback(() => {
    const next = KEYS.filter((key) => runningRef.current[key]);
    setActive(next);
    onActiveChange(next);
    onBusyChange(next.length > 0);
  }, [onActiveChange, onBusyChange]);

  const setProgressFor = useCallback((key: TestKey, value: number) => {
    setProgress((current) => ({ ...current, [key]: value }));
  }, []);

  const setLiveFor = useCallback((key: TestKey, value: string) => {
    setLiveText((current) => ({ ...current, [key]: value }));
  }, []);

  const setNote = useCallback((key: TestKey, message: string) => {
    setNotes((current) => ({ ...current, [key]: message }));
  }, []);

  const run = useCallback(
    async (key: TestKey) => {
      if (runningRef.current[key] || disabledRef.current) return;
      runningRef.current[key] = true;
      syncActive();
      setProgressFor(key, 0);
      setLiveFor(key, '');
      setNote(key, '');
      onGraphStart(key);

      try {
        if (key === 'speed') {
          setLiveFor('speed', 'Checking latency first…');
          let latencyMs = 5000;
          let jitterMs = 1500;
          try {
            const ping = await measureLatency(7, { probeTimeoutMs: 3000, totalTimeoutMs: 10_000 });
            latencyMs = ping.latency;
            jitterMs = ping.jitter;
          } catch {
            /* the download still counts; leave the weak-link defaults */
          }
          setLiveFor('speed', 'Streaming test data for 8 s…');
          let lastSampleAt = 0;
          const downloadMbps = await measureSpeedRun(
            (sample) => {
              setProgressFor('speed', sample.fraction);
              setLiveFor('speed', `Streaming test data for 8 s · ${roundTo(sample.mbps, 1)} Mbps`);
              const now = performance.now();
              if (now - lastSampleAt >= 100 || sample.fraction >= 1) {
                lastSampleAt = now;
                onGraphSample('speed', sample.mbps);
              }
            },
            { durationMs: SPEED_DURATION_MS },
          );
          const metrics = { downloadMbps, latencyMs, jitterMs };
          lastMetricsRef.current = metrics;
          setSpeed({ ...metrics, quality: computeQuality(metrics) });
          setProgressFor('speed', 1);
          setLiveFor('speed', 'Saving the average…');
          const plotted = await onPlot(metrics, 'Speed test average');
          setNote('speed', plotted.message);
        } else if (key === 'latency') {
          setLiveFor('latency', 'Sending latency probes for about 10 s…');
          const result = await measureLatencyRun(
            (done, total, sampleMs) => {
              setProgressFor('latency', done / total);
              setLiveFor('latency', `Sending latency probes · ${done}/${total}`);
              if (sampleMs != null) onGraphSample('latency', sampleMs);
            },
            { samples: LATENCY_SAMPLES, gapMs: LATENCY_GAP_MS },
          );
          setLatency({
            latencyMs: result.latency,
            jitterMs: result.jitter,
            loss: result.loss,
            min: result.min,
            max: result.max,
          });
          setProgressFor('latency', 1);
          let base = lastMetricsRef.current;
          if (!base && runningRef.current.speed) {
            // The speed test started with this one; wait for its average to plot with.
            setLiveFor('latency', 'Waiting for the speed test to finish…');
            while (runningRef.current.speed && !lastMetricsRef.current) {
              await new Promise((resolve) => window.setTimeout(resolve, 150));
            }
            base = lastMetricsRef.current;
          }
          if (!base) {
            setNote(
              'latency',
              'Kept here only. Run a speed test first so latency can be plotted with a download speed.',
            );
          } else {
            setLiveFor('latency', 'Saving the average…');
            const plotted = await onPlot(
              { downloadMbps: base.downloadMbps, latencyMs: result.latency, jitterMs: result.jitter },
              'Latency test average',
            );
            setNote('latency', plotted.message);
          }
        } else {
          setLiveFor('stability', 'Testing the link for 20 s…');
          const result = await measureStabilityRun(
            (sample) => {
              setProgressFor('stability', sample.fraction);
              const parts: string[] = [];
              if (sample.mbps != null) parts.push(`${roundTo(sample.mbps, 1)} Mbps`);
              if (sample.latencyMs != null) parts.push(`${Math.round(sample.latencyMs)} ms`);
              if (sample.stability != null) parts.push(`stability ${sample.stability}%`);
              if (parts.length > 0) setLiveFor('stability', `Testing the link for 20 s · ${parts.join(' · ')}`);
              if (sample.stability != null) onGraphSample('stability', sample.stability);
            },
            { steps: STABILITY_STEPS, stepMs: STABILITY_STEP_MS },
          );
          const metrics = {
            downloadMbps: result.downloadMbps,
            latencyMs: result.latencyMs,
            jitterMs: result.jitterMs,
          };
          lastMetricsRef.current = metrics;
          setStability({ ...result, quality: computeQuality(metrics) });
          setProgressFor('stability', 1);
          setLiveFor('stability', 'Saving the average…');
          const plotted = await onPlot(metrics, 'Stability test average');
          setNote('stability', plotted.message);
        }
      } catch (failure) {
        setNote(key, failure instanceof Error ? failure.message : 'The test could not finish.');
      } finally {
        runningRef.current[key] = false;
        setProgressFor(key, 0);
        setLiveFor(key, '');
        syncActive();
      }
    },
    [
      onGraphSample,
      onGraphStart,
      onPlot,
      setLiveFor,
      setNote,
      setProgressFor,
      syncActive,
    ],
  );

  useEffect(() => {
    if (runAllSignal === runAllSeenRef.current) return;
    runAllSeenRef.current = runAllSignal;
    if (disabledRef.current) return;
    void Promise.all(KEYS.map((key) => run(key)));
  }, [runAllSignal, run]);

  const speedRunning = active.includes('speed');
  const latencyRunning = active.includes('latency');
  const stabilityRunning = active.includes('stability');
  const speedGrade = speed ? gradeOf(speed.quality) : null;
  const stabilityGrade = stability ? gradeOf(stability.quality) : null;
  const missedSteps = stability ? Math.round(stability.loss * stability.steps) : 0;

  return (
    <section className="panel long-panel" aria-labelledby="long-tests-title">
      <header className="panel-head">
        <div className="panel-title">
          <h2 id="long-tests-title">Normal tests</h2>
          <p className="panel-sub">
            Longer runs for a proper reading. Each test keeps its result here and adds only the
            average to the map. Location is not needed to run a test; it is only needed to plot
            the average. Run tests now in the This device card starts all three at the same time.
          </p>
        </div>
      </header>

      <div className="long-grid">
        <article className="long-card">
          <header className="long-head">
            <div>
              <h3>Speed test</h3>
              <p className="long-sub">8 s download plus latency probes.</p>
            </div>
            <button
              type="button"
              className="map-btn accent"
              onClick={() => void run('speed')}
              disabled={disabled || speedRunning}
            >
              {speedRunning ? 'Running…' : 'Run speed test'}
            </button>
          </header>
          {speedRunning && (
            <div className="long-progress" data-active="true">
              <i style={{ width: `${Math.round(progress.speed * 100)}%` }} />
            </div>
          )}
          {speed ? (
            <div className="long-result">
              <div className="long-metric">
                <span className="long-value">{mbpsText(speed.downloadMbps)}</span>
                <span className="long-unit">Mbps average</span>
              </div>
              <p className="long-detail">
                {msText(speed.latencyMs)} ms latency · {speed.jitterMs.toFixed(1)} ms jitter
                {speedGrade ? ` · ${speedGrade.label}` : ''}
              </p>
            </div>
          ) : (
            <p className="long-empty">Not run yet.</p>
          )}
          {speedRunning && liveText.speed && (
            <p className="long-live" aria-live="polite">
              {liveText.speed}
            </p>
          )}
          {notes.speed && <p className="notice trip-notice long-note">{notes.speed}</p>}
        </article>

        <article className="long-card">
          <header className="long-head">
            <div>
              <h3>Latency test</h3>
              <p className="long-sub">20 round trips over about 10 s.</p>
            </div>
            <button
              type="button"
              className="map-btn accent"
              onClick={() => void run('latency')}
              disabled={disabled || latencyRunning}
            >
              {latencyRunning ? 'Running…' : 'Run latency test'}
            </button>
          </header>
          {latencyRunning && (
            <div className="long-progress" data-active="true">
              <i style={{ width: `${Math.round(progress.latency * 100)}%` }} />
            </div>
          )}
          {latency ? (
            <div className="long-result">
              <div className="long-metric">
                <span className="long-value">{msText(latency.latencyMs)}</span>
                <span className="long-unit">ms average</span>
              </div>
              <p className="long-detail">
                {latency.jitterMs.toFixed(1)} ms jitter ·{' '}
                {Math.round(latency.loss * 100)}% lost · {Math.round(latency.min)}–
                {Math.round(latency.max)} ms
              </p>
            </div>
          ) : (
            <p className="long-empty">Not run yet.</p>
          )}
          {latencyRunning && liveText.latency && (
            <p className="long-live" aria-live="polite">
              {liveText.latency}
            </p>
          )}
          {notes.latency && <p className="notice trip-notice long-note">{notes.latency}</p>}
        </article>

        <article className="long-card">
          <header className="long-head">
            <div>
              <h3>Stability test</h3>
              <p className="long-sub">Speed and latency checked every second for 20 s.</p>
            </div>
            <button
              type="button"
              className="map-btn accent"
              onClick={() => void run('stability')}
              disabled={disabled || stabilityRunning}
            >
              {stabilityRunning ? 'Running…' : 'Run stability test'}
            </button>
          </header>
          {stabilityRunning && (
            <div className="long-progress" data-active="true">
              <i style={{ width: `${Math.round(progress.stability * 100)}%` }} />
            </div>
          )}
          {stability ? (
            <div className="long-result">
              <div className="long-metric">
                <span className="long-value">{stability.stability}%</span>
                <span className="long-unit">stability</span>
              </div>
              <p className="long-detail">
                {mbpsText(stability.downloadMbps)} Mbps avg · {msText(stability.latencyMs)} ms avg
                {' · '}
                {missedSteps === 0 ? 'no missed steps' : `${missedSteps} missed step${missedSteps === 1 ? '' : 's'}`}
                {stabilityGrade ? ` · ${stabilityGrade.label}` : ''}
              </p>
            </div>
          ) : (
            <p className="long-empty">Not run yet.</p>
          )}
          {stabilityRunning && liveText.stability && (
            <p className="long-live" aria-live="polite">
              {liveText.stability}
            </p>
          )}
          {notes.stability && <p className="notice trip-notice long-note">{notes.stability}</p>}
        </article>
      </div>
    </section>
  );
}
