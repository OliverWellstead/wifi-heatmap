'use client';

import { useId } from 'react';
import { qualityColor } from '@/lib/quality';

export default function Sparkline({
  values,
  height = 52,
}: {
  values: number[];
  height?: number;
}) {
  const rawId = useId();
  const gradientId = `spark-${rawId.replace(/[^a-zA-Z0-9]/g, '')}`;
  const width = 280;

  if (values.length < 2) {
    return (
      <div className="spark-empty" style={{ height }}>
        {values.length === 1
          ? 'One test so far — another one draws the trend.'
          : 'No tests from this device yet.'}
      </div>
    );
  }

  const padX = 4;
  const padY = 6;
  const points = values.map((value, index) => {
    const x = padX + (index / (values.length - 1)) * (width - padX * 2);
    const clamped = Math.max(0, Math.min(100, value));
    const y = height - padY - (clamped / 100) * (height - padY * 2);
    return [x, y] as const;
  });

  const line = points
    .map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`)
    .join(' ');
  const area = `${line} L${width - padX},${height} L${padX},${height} Z`;
  const lastPoint = points[points.length - 1];
  const lastColor = qualityColor(values[values.length - 1]);

  return (
    <svg
      className="sparkline"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      style={{ height }}
      role="img"
      aria-label={`Quality trend across the last ${values.length} tests`}
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={lastColor} stopOpacity="0.32" />
          <stop offset="100%" stopColor={lastColor} stopOpacity="0" />
        </linearGradient>
      </defs>
      <line
        x1={padX}
        y1={height - padY - 0.5 * (height - padY * 2)}
        x2={width - padX}
        y2={height - padY - 0.5 * (height - padY * 2)}
        stroke="rgba(16,21,27,.14)"
        strokeDasharray="3 5"
        vectorEffect="non-scaling-stroke"
      />
      <path d={area} fill={`url(#${gradientId})`} />
      <path
        d={line}
        fill="none"
        stroke={lastColor}
        strokeWidth="1.8"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <circle cx={lastPoint[0]} cy={lastPoint[1]} r="2.6" fill={lastColor} />
    </svg>
  );
}
