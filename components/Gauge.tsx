'use client';

import { qualityColor } from '@/lib/quality';

export default function Gauge({
  value,
  size = 152,
  active = false,
}: {
  value: number | null;
  size?: number;
  active?: boolean;
}) {
  const stroke = 9;
  const radius = size / 2 - stroke / 2 - 4;
  const circumference = 2 * Math.PI * radius;
  const score = value == null ? 0 : Math.max(0, Math.min(100, value));
  const offset = circumference * (1 - score / 100);
  const color = value == null ? 'rgba(16,21,27,.25)' : qualityColor(score);

  return (
    <div className="gauge" style={{ width: size, height: size }}>
      <svg
        viewBox={`0 0 ${size} ${size}`}
        role="img"
        aria-label={value == null ? 'No quality score yet' : `Network quality ${Math.round(score)} out of 100`}
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="rgba(16,21,27,.08)"
          strokeWidth={stroke}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={color}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
          style={{
            transition: 'stroke-dashoffset .9s cubic-bezier(.22,.8,.24,1), stroke .6s ease',
            filter: value == null ? undefined : `drop-shadow(0 0 9px ${color}66)`,
          }}
        />
        {active && (
          <circle
            className="gauge-spin"
            cx={size / 2}
            cy={size / 2}
            r={radius + stroke / 2 + 5}
            fill="none"
            stroke="rgba(16,21,27,.2)"
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeDasharray="2 10"
          />
        )}
        <text
          x="50%"
          y="49%"
          textAnchor="middle"
          dominantBaseline="middle"
          className="gauge-number"
          fill="#10151b"
        >
          {value == null ? '—' : Math.round(score)}
        </text>
        <text x="50%" y="63%" textAnchor="middle" className="gauge-caption" fill="#7e8791">
          SCORE
        </text>
      </svg>
    </div>
  );
}
