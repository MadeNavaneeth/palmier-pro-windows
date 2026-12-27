import React, { useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { EditorController } from '../../../shared/editor/controller';
import type { MediaAsset, Project } from '../../../shared/types/project';
import {
  closeLiveSourcePreview,
  selectLiveSourcePreview,
  registerSourcePreviewTransport,
  rememberLiveSourcePreviewTime,
  sourcePreviewFileUrl,
  sourceVideoAsset,
  useSourcePreviewStore,
  type SourcePreviewState,
  type SourcePreviewTab,
} from '../../lib/source-preview';
import { useTranslation } from '../../lib/localization';

const tabId = (serial: number | null) => serial === null ? 'preview-tab-timeline' : 'preview-tab-source-' + serial;
export const previewPanelId = (serial: number | null) =>
  serial === null ? 'preview-panel-timeline' : 'preview-panel-source-' + serial;

export function PreviewTabBar({ state, project }: { state: SourcePreviewState; project: Project }) {
  const t = useTranslation();
  const tabs = [{ serial: null, name: t('Timeline') }, ...state.tabs.map((tab) => ({
    serial: tab.serial, name: sourceVideoAsset(project, tab.assetId)?.filename ?? tab.assetId,
  }))];

  function focusTab(serial: number | null) {
    // The permanent Timeline tab always exists, even when a source was closed.
    document.getElementById(tabId(serial))?.focus();
  }

  function keyDown(event: React.KeyboardEvent<HTMLButtonElement>, serial: number | null) {
    const at = tabs.findIndex((tab) => tab.serial === serial);
    let next: number | null | undefined;
    switch (event.key) {
      case 'ArrowLeft': next = tabs[(at - 1 + tabs.length) % tabs.length]?.serial; break;
      case 'ArrowRight': next = tabs[(at + 1) % tabs.length]?.serial; break;
      case 'Home': next = null; break;
      case 'End': next = tabs.at(-1)?.serial; break;
      case 'Delete':
        if (serial === null) return;
        event.preventDefault();
        event.stopPropagation();
        closeLiveSourcePreview(serial);
        focusTab(useSourcePreviewStore.getState().activeSerial);
        return;
      default: return;
    }
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    selectLiveSourcePreview(next);
    focusTab(next);
  }

  return (
    <div role="tablist" aria-label={t('Preview tabs')}
      data-preview-tabs
      onKeyDown={(event) => event.stopPropagation()}
      className="panel-header flex min-w-0 items-center gap-1 overflow-x-auto px-2">
      {tabs.map(({ serial, name }) => (
        <div role="presentation" key={serial ?? 'timeline'} className="flex h-full shrink-0 items-center">
          <button
            type="button" role="tab" id={tabId(serial)} aria-controls={previewPanelId(serial)}
            aria-selected={state.activeSerial === serial} tabIndex={state.activeSerial === serial ? 0 : -1}
            title={name}
            onClick={() => selectLiveSourcePreview(serial)}
            onKeyDown={(event) => keyDown(event, serial)}
            className={'h-full max-w-36 truncate border-b px-2 text-[10px] font-medium outline-none focus-visible:ring-1 focus-visible:ring-accent ' +
              (state.activeSerial === serial ? 'border-white/80 text-text-primary' : 'border-transparent text-text-muted hover:text-text-primary')}
          >{name}</button>
          {serial !== null && (
            <button
              type="button" aria-label={t('Close source tab {name}', { name })}
              title={t('Close source tab {name}', { name })}
              className="mr-1 flex h-4 w-4 shrink-0 items-center justify-center rounded text-text-muted hover:bg-white/10 hover:text-text-primary"
              onClick={() => { closeLiveSourcePreview(serial); focusTab(useSourcePreviewStore.getState().activeSerial); }}
            ><X size={10} /></button>
          )}
        </div>
      ))}
    </div>
  );
}

/** Exactly one mounted central native video. Its clock is source-relative. */
export function SourceVideoPreview({
  controller, tab, asset,
}: { controller: EditorController; tab: SourcePreviewTab; asset: MediaAsset }) {
  const t = useTranslation();
  const videoRef = useRef<HTMLVideoElement>(null);
  const initialSeconds = useRef(tab.seconds);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    // Registration cleanup parks this exact element's last native time.
    // Older visits cannot overwrite the replacement or unregister it.
    return registerSourcePreviewTransport(controller, tab.serial, video);
  }, [controller, tab.serial]);

  return (
    <div id={previewPanelId(tab.serial)} role="tabpanel" aria-labelledby={tabId(tab.serial)}
      data-central-source-preview
      className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center overflow-hidden bg-black p-2"
      onKeyDown={(event) => {
        // Let Chromium's native media controls consume their own keyboard
        // input; the global editor shortcuts must not also move the root.
        event.stopPropagation();
      }}>
      <video ref={videoRef} data-source-preview-video aria-label={t('Source video preview')}
        src={sourcePreviewFileUrl(asset.path)} controls preload="auto"
        className="h-full min-h-0 w-full min-w-0 object-contain"
        onLoadedMetadata={(event) => {
          const video = event.currentTarget;
          if (Number.isFinite(video.duration) && video.duration > 0 && initialSeconds.current > 0) {
            video.currentTime = Math.min(initialSeconds.current, video.duration);
          }
        }}
        onError={() => setFailed(true)}
        onTimeUpdate={(event) => rememberLiveSourcePreviewTime(tab.serial, event.currentTarget.currentTime, event.currentTarget)}
        onSeeked={(event) => rememberLiveSourcePreviewTime(tab.serial, event.currentTarget.currentTime, event.currentTarget)}
      />
      {failed && <p role="status" className="shrink-0 text-[10px] text-text-secondary">{t('Could not preview source video.')}</p>}
    </div>
  );
}
