import React from 'react';
import { HISTOGRAM_BINS, type PreviewHistogram } from '../../shared/preview/histogram';

export function curveHistogramPath(bins: readonly number[]): string | null {
  if (bins.length !== HISTOGRAM_BINS) return null;
  const points: string[] = ['M0 100'];
  for (let i = 0; i < bins.length; i++) {
    const value = bins[i];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return null;
    points.push(`L${(i * 100 / (HISTOGRAM_BINS - 1)).toFixed(2)} ${((1 - value) * 100).toFixed(2)}`);
  }
  points.push('L100 100 Z');
  return points.join(' ');
}
const channels = [
  { key: 'y', color: 'text-text-muted' },
  { key: 'r', color: 'text-red-400' },
  { key: 'g', color: 'text-green-400' },
  { key: 'b', color: 'text-blue-400' },
] as const;

export function CurveHistogramBackdrop({ histogram }: { histogram: PreviewHistogram | null }) {
  if (!histogram) return null;
  const paths = channels.map(({key,color}) => ({key,color,path:curveHistogramPath(histogram[key])}));
  if (paths.some(({path}) => path === null)) return null;
  return (
    <g data-curve-histogram="true" aria-hidden="true" pointerEvents="none" style={{ isolation:'isolate' }}>
      {paths.map(({key,color,path}) => (
        <path key={key} data-curve-histogram-channel={key} d={path!} className={color}
          fill="currentColor" opacity={key === 'y' ? 0.26 : 0.30}
          style={key === 'y' ? undefined : { mixBlendMode:'screen' }} />
      ))}
    </g>
  );
}
