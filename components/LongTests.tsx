'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  measureLatency,
  measureLatencyRun,
  measureSpeedRun,
  measureStabilityRun,
} from '@/lib/measure';
import { computeQuality, gradeOf, roundTo, type Metrics } from '@/lib/quality';

type TestKey = 'speed' | 'latency' | 'stability';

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

/**
 * Longer speed, latency and stability tests. Each test keeps its result on the page;
 * only the run average is sent to the map, and only when location is on.
 */
export default function LongTests({
  disabled,
  initialMetrics,
  onBusyChange,
  onPlot,
}: {
  disabled: boolean;
  initialMetrics: Metrics | null;
  onBusyChange: (busy: boolean) => void;
  onPlot: (metrics: Metrics, label: string) => Promise<{ mapped: boolean; message: string }>;
}) {
  const [active, setActive] = useState<TestKey | null>(null);
  const [progress, setProgress] = useState(0);
  const [liveText, setLiveText] = useState('');
  const [speed, setSpeed] = useState<SpeedDone | null>(null);
  const [latency, setLatency] = useState<LatencyDone | null>(null);
  const [stability, setStability] = useState<StabilityDone | null>(null);
  const [notes, setNotes] = useState<Partial<Record<TestKey, string>>>({});

  const busyRef = useRef(false);
  const lastMetricsRef = useRef<Metrics | null>(initialMetrics);

  useEffect(() => {
    if (!lastMetricsRef.current && initialMetrics) lastMetricsRef.current = initialMetrics;
  }, [initialMetrics]);

  const setNote = (key: TestKey, message: string) =>
    setNotes((current) => ({ ...current, [key]: message }));

  const run = useCallback(
    async (key: TestKey) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setActive(key);
      setProgress(0);
      setLiveText('');
      setNote(key, '');
      onBusyChange(true);

      try {
        if (key === 'speed') {
          setLiveText('Checking latency first…');
          let latencyMs = 5000;
          let jitterMs = 1500;
          try {
            const ping = await measureLatency(7, { probeTimeoutMs: 3000, totalTimeoutMs: 10_000 });
            latencyMs = ping.latency;
            jitterMs = ping.jitter;
          } catch {
            /* the download still counts; leave the weak-link defaults */
          }
          setLiveText('Streaming test data for 8 s…');
          const downloadMbps = await measureSpeedRun(
            (sample) => {
              setProgress(sample.fraction);
              setLiveText(`Streaming test data for 8 s · ${roundTo(sample.mbps, 1)} Mbps`);
            },
            { durationMs: SPEED_DURATION_MS },
          );
          const metrics = { downloadMbps, latencyMs, jitterMs };
          lastMetricsRef.current = metrics;
          setSpeed({ ...metrics, quality: computeQuality(metrics) });
          setProgress(1);
          setLiveText('Saving the average…');
          const plotted = await onPlot(metrics, 'Speed test average');
          setNote('speed', plotted.message);
        } else if (key === 'latency') {
          setLiveText('Sending latency probes for about 10 s…');
          const result = await measureLatencyRun(
            (done, total) => {
              setProgress(done / total);
              setLiveText(`Sending latency probes · ${done}/${total}`);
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
          setProgress(1);
          const base = lastMetricsRef.current;
          if (!base) {
            setNote(
              'latency',
              'Kept here only. Run a speed test first so latency can be plotted with a download speed.',
            );
          } else {
            setLiveText('Saving the average…');
            const plotted = await onPlot(
              { downloadMbps: base.downloadMbps, latencyMs: result.latency, jitterMs: result.jitter },
              'Latency test average',
            );
            setNote('latency', plotted.message);
          }
        } else {
          setLiveText('Testing the link for 20 s…');
          const result = await measureStabilityRun(
            (sample) => {
              setProgress(sample.fraction);
              const parts: string[] = [];
              if (sample.mbps != null) parts.push(`${roundTo(sample.mbps, 1)} Mbps`);
              if (sample.latencyMs != null) parts.push(`${Math.round(sample.latencyMs)} ms`);
              if (sample.stability != null) parts.push(`stability ${sample.stability}%`);
              if (parts.length > 0) setLiveText(`Testing the link for 20 s · ${parts.join(' · ')}`);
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
          setProgress(1);
          setLiveText('Saving the average…');
          const plotted = await onPlot(metrics, 'Stability test average');
          setNote('stability', plotted.message);
        }
      } catch (failure) {
        setNote(key, failure instanceof Error ? failure.message : 'The test could not finish.');
      } finally {
        busyRef.current = false;
        setActive(null);
        setLiveText('');
        onBusyChange(false);
      }
    },
    [onBusyChange, onPlot],
  );

  const locked = disabled || active !== null;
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
            the average.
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
              disabled={locked}
            >
              {active === 'speed' ? 'Running…' : 'Run speed test'}
            </button>
          </header>
          {active === 'speed' && (
            <div className="long-progress" data-active="true">
              <i style={{ width: `${Math.round(progress * 100)}%` }} />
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
          {active === 'speed' && liveText && (
            <p className="long-live" aria-live="polite">
              {liveText}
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
              disabled={locked}
            >
              {active === 'latency' ? 'Running…' : 'Run latency test'}
            </button>
          </header>
          {active === 'latency' && (
            <div className="long-progress" data-active="true">
              <i style={{ width: `${Math.round(progress * 100)}%` }} />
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
          {active === 'latency' && liveText && (
            <p className="long-live" aria-live="polite">
              {liveText}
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
              disabled={locked}
            >
              {active === 'stability' ? 'Running…' : 'Run stability test'}
            </button>
          </header>
          {active === 'stability' && (
            <div className="long-progress" data-active="true">
              <i style={{ width: `${Math.round(progress * 100)}%` }} />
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
          {active === 'stability' && liveText && (
            <p className="long-live" aria-live="polite">
              {liveText}
            </p>
          )}
          {notes.stability && <p className="notice trip-notice long-note">{notes.stability}</p>}
        </article>
      </div>
    </section>
  );
}
