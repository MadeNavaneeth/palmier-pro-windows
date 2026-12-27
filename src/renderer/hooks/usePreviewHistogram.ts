import { useEffect, useState } from 'react';
import { useTimelineStore } from '../store/timeline';
import { bindPreviewHistogram } from '../lib/preview-histogram-subscription';
import { isPreviewMirrorReady, subscribePreviewMirrorReady } from './useEditorSync';
import type { PreviewHistogramEvent } from '../../shared/preview/histogram-wire';
import { stampMatchesScopeView } from '../lib/preview-scope-view';

/** One inspector subscriber; detached inspector uses the same session event. */
export function usePreviewHistogram() {
  const [snapshot, setSnapshot] = useState<PreviewHistogramEvent>(null);
  const frameIndex = useTimelineStore(s => s.project.timeline.playheadFrame);
  const width = useTimelineStore(s => s.project.settings.width);
  const height = useTimelineStore(s => s.project.settings.height);
  const createdAt = useTimelineStore(s => s.project.createdAt);
  const updatedAt = useTimelineStore(s => s.project.updatedAt);
  const isPlaying = useTimelineStore(s => s.isPlaying);

  useEffect(() => {
    const api = window.palmier;
    if (typeof api?.preview?.histogramSubscribe !== 'function') return;
    return bindPreviewHistogram({
      subscribe: (enabled, id) => api.preview.histogramSubscribe(enabled, id),
      listen: callback => api.on('preview:histogram', callback),
      isReady: isPreviewMirrorReady,
      onReady: subscribePreviewMirrorReady,
      publish: setSnapshot,
    });
  }, []);

  if (isPlaying || !snapshot || !stampMatchesScopeView(snapshot.stamp,
    { frameIndex, width, height, createdAt, updatedAt })) return null;
  return snapshot.bins;
}
