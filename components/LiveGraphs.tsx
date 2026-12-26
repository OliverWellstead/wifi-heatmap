'use client';

import { useId } from 'react';

export type LiveTestKey = 'speed' | 'latency' | 'stability';

export type LiveSeries = Record<LiveTestKey, number[]>;

type GraphCard = {
  key: LiveTestKey;
  title: string;
  unit: string;
  color: string;
  /** Number of slots across the graph while the run fills it from the left. */
  slots: number;
  /** Fixed top of the y axis, or null to scale to the largest sample. */
  fixedMax: number | null;
  format: (value: number) => string;
};

const CARDS: GraphCard[] = [
  {
    key: 'speed',
    title: 'Speed',
    unit: 'Mbps',
    color: '#0a7c5f',
    slots: 60,
    fixedMax: null,
    format: (value) => (value >= 100 ? String(Math.round(value)) : value.toFixed(1)),
  },
  {
    key: 'latency',
    title: 'Latency',
    unit: 'ms',
    color: '#2f5fe0',
    slots: 20,
    fixedMax: null,
    format: (value) => (value >= 100 ? String(Math.round(value)) : value.toFixed(1)),
  },
  {
    key: 'stability',
    title: 'Stability',
    unit: '%',
    color: '#b46a06',
    slots: 20,
    fixedMax: 100,
    format: (value) => String(Math.round(value)),
  },
];

const WIDTH = 300;
const HEIGHT = 58;
const PAD_X = 3;
const PAD_Y = 7;
const INNER_W = WIDTH - PAD_X * 2;
const INNER_H = HEIGHT - PAD_Y * 2;
const BASE_Y = HEIGHT - PAD_Y;

function LiveGraph({
  card,
  values,
  active,
}: {
  card: GraphCard;
  values: number[];
  active: boolean;
}) {
  const rawId = useId();
  const gradientId = `live-${rawId.replace(/[^a-zA-Z0-9]/g, '')}`;
  const latest = values.length > 0 ? values[values.length - 1] : null;
  const top = card.fixedMax ?? Math.max(1, ...(values.length > 0 ? values : [1])) * 1.15;
  // While the test runs the line fills the slots from the left; after it ends it spans the graph.
  const span = active
    ? Math.max(card.slots - 1, values.length - 1, 1)
    : Math.max(values.length - 1, 1);
  const points = values.map((value, index) => {
    const x =
      values.length === 1 && !active
        ? WIDTH - PAD_X
        : PAD_X + (index / span) * INNER_W;
    const clamped = Math.max(0, Math.min(card.fixedMax ?? top, value));
    const y = BASE_Y - (clamped / top) * INNER_H;
    return [x, y] as const;
  });
  const line = points
    .map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`)
    .join(' ');
  const area =
    points.length > 1
      ? `${line} L${points[points.length - 1][0].toFixed(1)},${BASE_Y} L${PAD_X},${BASE_Y} Z`
      : '';
  const lastPoint = points[points.length - 1];

  return (
    <article className={`live-graph ${active ? 'is-live' : ''}`}>
      <header className="live-graph-head">
        <span className="live-graph-title">
          {active && <i className="live-graph-dot" aria-hidden="true" />}
          {card.title}
        </span>
        <span className="live-graph-value">
          {latest == null ? '—' : card.format(latest)} <small>{card.unit}</small>
        </span>
      </header>
      {values.length === 0 ? (
        <p className="live-graph-empty">
          {active ? 'Waiting for samples…' : 'Run tests now to draw this graph.'}
        </p>
      ) : (
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`Live ${card.title} graph with ${values.length} ${
            values.length === 1 ? 'sample' : 'samples'
          }`}
        >
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={card.color} stopOpacity="0.28" />
              <stop offset="100%" stopColor={card.color} stopOpacity="0" />
            </linearGradient>
          </defs>
          <line
            x1={PAD_X}
            y1={BASE_Y + 0.5}
            x2={WIDTH - PAD_X}
            y2={BASE_Y + 0.5}
            stroke="rgba(11,19,32,.12)"
            strokeDasharray="3 5"
            vectorEffect="non-scaling-stroke"
          />
          {area && <path d={area} fill={`url(#${gradientId})`} />}
          {points.length > 1 && (
            <path
              d={line}
              fill="none"
              stroke={card.color}
              strokeWidth="1.8"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {lastPoint && (
            <circle
              cx={lastPoint[0]}
              cy={lastPoint[1]}
              r="2.6"
              fill={card.color}
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
      )}
    </article>
  );
}

/**
 * Live graphs below the map. They fill as the normal tests run and keep the last run.
 */
export default function LiveGraphs({
  series,
  active,
}: {
  series: LiveSeries;
  active: LiveTestKey[];
}) {
  return (
    <section className="live-graphs-wrap" aria-label="Live test graphs">
      <div className="live-graphs-head">
        <h3>Live test graphs</h3>
        <span>They draw while the normal tests run and keep the last run.</span>
      </div>
      <div className="live-graphs">
        {CARDS.map((card) => (
          <LiveGraph
            key={card.key}
            card={card}
            values={series[card.key]}
            active={active.includes(card.key)}
          />
        ))}
      </div>
    </section>
  );
}
