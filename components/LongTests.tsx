'use client';

import { useCallback, useEffect, useRef } from 'react';
import {
  measureLatency,
  measureLatencyRun,
  measureSpeedRun,
  measureStabilityRun,
} from '@/lib/measure';
import type { Metrics } from '@/lib/quality';
import type { LiveTestKey } from './LiveGraphs';

type TestKey = LiveTestKey;

const KEYS: TestKey[] = ['speed', 'latency', 'stability'];

const SPEED_DURATION_MS = 8_000;
const LATENCY_SAMPLES = 20;
const LATENCY_GAP_MS = 400;
const STABILITY_STEPS = 20;
const STABILITY_STEP_MS = 1_000;

/**
 * Longer speed, latency and stability tests. Each test plots only its average on the map,
 * and only when location is on. It draws no card of its own: the "Run tests now" button in
 * the This device card starts all three at the same time and the live graphs show samples.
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
    onActiveChange(next);
    onBusyChange(next.length > 0);
  }, [onActiveChange, onBusyChange]);

  const run = useCallback(
    async (key: TestKey) => {
      if (runningRef.current[key] || disabledRef.current) return;
      runningRef.current[key] = true;
      syncActive();
      onGraphStart(key);

      try {
        if (key === 'speed') {
          let latencyMs = 5000;
          let jitterMs = 1500;
          try {
            const ping = await measureLatency(7, { probeTimeoutMs: 3000, totalTimeoutMs: 10_000 });
            latencyMs = ping.latency;
            jitterMs = ping.jitter;
          } catch {
            /* the download still counts; leave the weak-link defaults */
          }
          let lastSampleAt = 0;
          const downloadMbps = await measureSpeedRun(
            (sample) => {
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
          await onPlot(metrics, 'Speed test average');
        } else if (key === 'latency') {
          const result = await measureLatencyRun(
            (_done, _total, sampleMs) => {
              if (sampleMs != null) onGraphSample('latency', sampleMs);
            },
            { samples: LATENCY_SAMPLES, gapMs: LATENCY_GAP_MS },
          );
          let base = lastMetricsRef.current;
          if (!base && runningRef.current.speed) {
            // The speed test started with this one; wait for its average to plot with.
            while (runningRef.current.speed && !lastMetricsRef.current) {
              await new Promise((resolve) => window.setTimeout(resolve, 150));
            }
            base = lastMetricsRef.current;
          }
          if (base) {
            await onPlot(
              { downloadMbps: base.downloadMbps, latencyMs: result.latency, jitterMs: result.jitter },
              'Latency test average',
            );
          }
        } else {
          const result = await measureStabilityRun(
            (sample) => {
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
          await onPlot(metrics, 'Stability test average');
        }
      } catch {
        /* the test stopped; the graphs keep the samples they have */
      } finally {
        runningRef.current[key] = false;
        syncActive();
      }
    },
    [onGraphSample, onGraphStart, onPlot, syncActive],
  );

  useEffect(() => {
    if (runAllSignal === runAllSeenRef.current) return;
    runAllSeenRef.current = runAllSignal;
    if (disabledRef.current) return;
    void Promise.all(KEYS.map((key) => run(key)));
  }, [runAllSignal, run]);

  return null;
}
