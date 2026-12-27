import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownUp,
  AudioLines,
  Check,
  Eye,
  EyeOff,
  FileInput,
  Film,
  List,
  Folder,
  Grid2X2,
  Image as ImageIcon,
  ListFilter,
  Loader2,
  MoreHorizontal,
  Music2,
  Plus,
  Search,
  Sparkles,
  Subtitles,
  Upload,
} from 'lucide-react';
import { useProjectStore } from '../store/project';
import { useTimelineStore } from '../store/timeline';
import { useUiStore } from '../store/ui';
import { canExtractAudio, useMediaPanelStore } from '../store/media-panel';
import { TimelineIndexBrowser } from './timeline/TimelineIndexBrowser';
import { deriveTags } from '../../shared/media/tags';
import {
  MEDIA_FOLDER_NAME_MAX_LENGTH,
  filterLibraryAssets,
  folderAssetCount,
} from '../../shared/media/folders';
import { selectionModeFromModifiers } from '../../shared/media-panel/selection';
import type { MediaAsset, MediaFolder } from '../../shared/types/project';
import type { EditorController } from '../../shared/editor/controller';
import { isMediaCompatibleWithTrack } from '../../shared/editor/placement';
import { assetDurationSeconds } from '../../shared/media/source-time';
import {
  sourcePlacementDocumentKey,
  sourcePlacementIdentity,
  resolveSourcePlacementWindow,
} from '../lib/source-placement';
import {
  activeSourcePreviewTab, openLiveSourcePreview, readLiveSourcePreviewTime,
  reconcileSourcePreview, sourcePreviewFileUrl, useSourcePreviewStore,
} from '../lib/source-preview';
import { formatImportErrors } from '../../shared/media/import-summary';
import { formatDuration } from '../../shared/utils/time';
import { ASSET_DND_MIME, getDroppedFilePath, setDraggingAsset } from '../lib/dnd';
import { GeneratePanel, useGeneratePanel } from './GeneratePanel';
import { applyFcpxmlPlan, type ApplyFcpxmlResult } from '../../shared/fcpxml/apply';
import { applyCaptionCues } from '../../shared/captions/apply';
import { CaptionPrepQueue } from '../../shared/captions/prep';
import { titleTextAnimationUsesHighlight } from '../../shared/editor/title';
import { TitleAnimationGallery } from './TitleAnimationGallery';
import {
  CAPTION_CLOSE_GAP_DEFAULT_SEC,
  CAPTION_PLAN_LIMITS,
  normalizeCaptionPlanOptions,
  type CaptionPlanOptions,
} from '../../shared/captions/planner';
import { WHISPER_LANGUAGES } from '../../shared/stt/languages';
import {
  DEFAULT_AUDIO_TRACK_VALUE,
  audioTrackSelectOptions,
  narrowAudioTracks,
  selectedAudioTrackIndex,
  trackSelectionStillValid,
  type AudioTrackChoice,
} from '../lib/audio-track-picker';
import {
  beginTranscription,
  endTranscription,
  isTranscriptionRunning,
  useTranscriptionRunning,
} from '../lib/transcription-busy';
import { useTranslation, type TranslateFn } from '../lib/localization';
import { translate } from '../../shared/localization/localization';
import { MESSAGES, type MessageKey } from '../../shared/localization/messages';

/** Minimum tile width in the media grid; must match the grid template below. */
const MEDIA_TILE_MIN_WIDTH = 112;
const MEDIA_GRID_GAP = 8;

/** Stable DOM id for a media tile, used for aria-activedescendant. */
function mediaOptionId(assetId: string): string {
  return `media-option-${assetId}`;
}

type PanelTab = 'media' | 'index' | 'captions' | 'audio';

const panelTabs = [
  { id: 'media' as const, label: 'Media' as MessageKey, Icon: Folder },
  { id: 'index' as const, label: 'Index' as MessageKey, Icon: List },
  { id: 'captions' as const, label: 'Captions' as MessageKey, Icon: Subtitles },
  { id: 'audio' as const, label: 'Audio' as MessageKey, Icon: AudioLines },
];

/**
 * Everything an import can leave on the panel, in one value: the failure text,
 * the success line, and the format's own omission notes.
 *
 * One object with one setter, replaced whole on every import, is what keeps the
 * three honest: a failing import cannot leave the last run's success line
 * showing, and a succeeding one cannot leave the last run's error up. Separate
 * state per field would have to be cleared by hand in every path and would drift
 * the first time somebody added one.
 */
export interface ImportResultState {
  error: string;
  summary: string;
  notes: readonly string[];
}

const NO_IMPORT_RESULT: ImportResultState = { error: '', summary: '', notes: [] };

/** "1 clip", "0 titles" — a count that reads as English. */
function countOf(
  count: number,
  singularKey: MessageKey,
  pluralKey: MessageKey,
  t: TranslateFn,
): string {
  return t(count === 1 ? singularKey : pluralKey, { count });
}

/**
 * The counts line for a finished import: what arrived, then the assets the
 * document referenced that the panel could not resolve. Every counted noun takes
 * a singular form so one clip does not read "1 clips"; `offline` stays the
 * label it has always been ("2 offline", "1 offline") rather than a pluralised
 * noun, and stays out of the sentence entirely when it is zero. The optional
 * translator defaults to English so pure callers and tests keep the exact
 * pre-localization wording; the panel passes its bound t().
 */
export function formatImportSummary(
  result: ApplyFcpxmlResult,
  offline: number,
  t: TranslateFn = (key, params) => translate(MESSAGES, 'en', key, params),
): string {
  const parts = [
    countOf(result.placedClips, '{count} clip', '{count} clips', t),
    countOf(result.titles, '{count} title', '{count} titles', t),
    countOf(result.tracksCreated, '{count} track', '{count} tracks', t),
  ];
  if (offline > 0) parts.push(t('{count} offline', { count: offline }));
  return t('Imported: {parts}.', { parts: parts.join(', ') });
}

export function MediaBin({
  panelVisible = true,
  centralPreviewAvailable = false,
}: { panelVisible?: boolean; centralPreviewAvailable?: boolean } = {}) {
  const t = useTranslation();
  const project = useTimelineStore((state) => state.project);
  const controller = useTimelineStore((state) => state.controller);
  const offlinePaths = useTimelineStore((state) => state.offlinePaths);
  const refreshOfflineStatus = useTimelineStore((state) => state.refreshOfflineStatus);
  const offlineAssets = useMemo(
    () => project.media.filter((asset) => offlinePaths.has(asset.path)),
    [project.media, offlinePaths],
  );
  const [scanning, setScanning] = useState(false);

  async function handleScanRelink() {
    if (offlineAssets.length === 0) return;
    setScanning(true);
    try {
      const folderRes = await window.palmier.media.chooseFolder();
      if (!folderRes.success || !folderRes.folder) return;
      const scan = await window.palmier.media.scanRelink(
        offlineAssets.map((a) => a.filename),
        folderRes.folder,
      );
      const byId: Record<string, string> = {};
      for (const asset of offlineAssets) {
        const found = scan.matches[asset.filename];
        if (found) byId[asset.id] = found;
      }
      const matched = Object.keys(byId).length;
      if (matched === 0) {
        useMediaPanelStore.getState().setNotice(t('No matching files found in that folder.'));
        return;
      }
      controller.relinkAssetsBatch(byId);
      await refreshOfflineStatus();
      useMediaPanelStore
        .getState()
        .setNotice(t('Relinked {matched} of {total} offline items.', { matched, total: offlineAssets.length }));
    } finally {
      setScanning(false);
    }
  }

  const importAssets = useTimelineStore((state) => state.importAssets);
  const fps = project.settings.fps;
  const [activeTab, setActiveTab] = useState<PanelTab>('media');
  const [query, setQuery] = useState('');
  const [isFileDragActive, setIsFileDragActive] = useState(false);
  const [importResult, setImportResult] = useState<ImportResultState>(NO_IMPORT_RESULT);
  const generateOpen = useMediaPanelStore((state) => state.generatePanelOpen);
  const setGenerateOpen = useMediaPanelStore((state) => state.setGeneratePanelOpen);

  // Generation state lives here, above the tab switch: switching media
  // tabs unmounts the panel view, and an in-flight generation (draft,
  // progress, cancel control) must survive that remount. The hook's
  // submit owns close-on-success for the one logical panel.
  const generation = useGeneratePanel({
    open: generateOpen,
    projectFps: fps,
    onClose: () => setGenerateOpen(false),
    onImported: (asset) => {
      controller.importMediaAssets([asset]);
      useProjectStore.getState().markDirty();
    },
  });

  // Folder layer (#156): which folder scopes the grid; null = library root
  // (unfiled). A folder id that no longer exists (deleted, or undone while a
  // rename/delete was pending) falls back to root instead of stranding the
  // view on a filter that can never match.
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  const folders = project.mediaFolders ?? [];
  const activeFolderId = folders.some((folder) => folder.id === selectedFolderId)
    ? selectedFolderId
    : null;

  const mediaItems = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return filterLibraryAssets(project.media, normalized, activeFolderId);
  }, [project.media, query, activeFolderId]);

  function addImportedFiles(result: {
    success: boolean;
    files: Parameters<typeof importAssets>[0];
    errors?: string[];
  }) {
    if (result.success && result.files.length > 0) {
      importAssets(result.files);
      useProjectStore.getState().markDirty();
    }
    // A plain import replaces the whole outcome, so the last XML run's success
    // line and omission notes do not outlive it.
    setImportResult({
      ...NO_IMPORT_RESULT,
      error: formatImportErrors(result.errors) || (result.success ? '' : t('No supported media files found.')),
    });
  }

  async function handleImport() {
    addImportedFiles(await window.palmier.media.import());
  }

  /** FCPXML import (#154): main parses+probes; we materialize the plan. */
  const handleImportXml = useCallback(async () => {
    setImportResult(NO_IMPORT_RESULT);
    const res = await window.palmier.media.openFcpxml() as {
      success: boolean;
      canceled?: boolean;
      error?: string;
      plan?: Parameters<typeof applyFcpxmlPlan>[1];
      assets?: Array<{
        path: string;
        assetId: string | null;
        probe: MediaAsset | null;
      }>;
    };
    if (!res.success || !res.plan) {
      if (!res.canceled) {
        setImportResult({ ...NO_IMPORT_RESULT, error: res.error || t('Could not import the XML file.') });
      }
      return;
    }

    // Register probed assets first so the applier can resolve paths→ids.
    const assetIdByPath = new Map<string, string>();
    const dimsByPath = new Map<string, { width?: number; height?: number }>();
    for (const entry of res.assets ?? []) {
      if (entry.assetId && entry.probe) {
        const id = `fcpxml-${entry.assetId}`;
        useTimelineStore.getState().controller.addMedia({
          ...entry.probe,
          id,
          addedAt: new Date().toISOString(),
        });
        assetIdByPath.set(entry.path, id);
        dimsByPath.set(entry.path, { width: entry.probe.width, height: entry.probe.height });
      }
    }

    const result = applyFcpxmlPlan(
      useTimelineStore.getState().controller,
      res.plan,
      assetIdByPath,
      dimsByPath,
    );
    useProjectStore.getState().markDirty();
    const skipped = (res.assets ?? []).filter((a) => !a.assetId).length;
    // What arrived goes on the success line; what the document carried that
    // this editor cannot place goes under it, in the importer's own words. The
    // notes are read after the apply because the applier adds its own refusals
    // to the same list.
    setImportResult({
      error: '',
      summary: formatImportSummary(result, skipped, t),
      notes: res.plan.unsupported,
    });
  }, [t]);

  async function handleFileDrop(event: React.DragEvent<HTMLDivElement>) {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    setIsFileDragActive(false);

    const paths = Array.from(event.dataTransfer.files)
      .map((file) => getDroppedFilePath(file, window.palmier.media.getPathForFile))
      .filter((filePath): filePath is string => Boolean(filePath));

    if (paths.length === 0) {
      setImportResult({
        ...NO_IMPORT_RESULT,
        error: t('Windows did not provide a readable path for the dropped file.'),
      });
      return;
    }

    addImportedFiles(await window.palmier.media.importPaths(paths));
  }

  return (
    <div className="flex min-h-0 flex-1 bg-surface-1">
      <nav className="flex w-11 shrink-0 flex-col items-center gap-1 border-r border-white/10 bg-surface-2 py-1.5">
        {panelTabs.map(({ id, label, Icon }) => (
          <button
            key={id}
            className="icon-button relative"
            data-active={activeTab === id}
            onClick={() => setActiveTab(id)}
            title={t(label)}
            aria-label={t(label)}
          >
            {activeTab === id && <span className="absolute left-0 h-4 w-0.5 rounded-r bg-white/60" />}
            <Icon size={15} strokeWidth={1.7} />
          </button>
        ))}
      </nav>

      {activeTab === 'media' ? (
        <div
          className="relative flex min-w-0 flex-1 flex-col"
          onDragEnter={(event) => {
            if (event.dataTransfer.types.includes('Files')) {
              event.preventDefault();
              setIsFileDragActive(true);
            }
          }}
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes('Files')) {
              event.preventDefault();
              event.dataTransfer.dropEffect = 'copy';
            }
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setIsFileDragActive(false);
            }
          }}
          onDrop={handleFileDrop}
        >
          <div className="flex h-9 shrink-0 items-center gap-1.5 px-2">
            <button
              onClick={handleImport}
              data-tour-anchor="import"
              className="flex h-7 items-center gap-1 rounded-md border border-white/15 px-2 text-[11px] font-medium text-text-secondary hover:bg-white/[0.08] hover:text-text-primary"
            >
              <Plus size={13} strokeWidth={1.8} />
              {t('Import')}
            </button>
            <button
              onClick={() => setGenerateOpen(!generateOpen)}
              data-tour-anchor="generate"
              className="icon-button"
              title={t('AI Generate media')}
              aria-label={t('AI Generate media')}
              aria-expanded={generateOpen}
              data-active={generateOpen}
              data-generate-open
            >
              <Sparkles size={14} strokeWidth={1.7} />
            </button>
            <button
              onClick={handleImportXml}
              className="icon-button"
              title={t('Import Final Cut XML')}
              aria-label={t('Import Final Cut XML')}
              data-import-xml
            >
              <FileInput size={14} strokeWidth={1.7} />
            </button>
            <button className="icon-button" title={t('More media actions')} aria-label={t('More media actions')}>
              <MoreHorizontal size={15} />
            </button>
          </div>

          <div className="flex h-9 shrink-0 items-center gap-1.5 px-2">
            <label className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-white/12 bg-surface-0 px-2 text-text-muted focus-within:border-white/30">
              <Search size={13} strokeWidth={1.7} />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t('Search')}
                className="min-w-0 flex-1 bg-transparent text-[11px] text-text-primary outline-none placeholder:text-text-muted"
              />
            </label>
            <button className="icon-button" title={t('Grid view')} aria-label={t('Grid view')}>
              <Grid2X2 size={14} />
            </button>
            <button className="icon-button" title={t('Sort media')} aria-label={t('Sort media')}>
              <ArrowDownUp size={14} />
            </button>
            <button className="icon-button" title={t('Filter media')} aria-label={t('Filter media')}>
              <ListFilter size={14} />
            </button>
          </div>

          <div className="flex h-6 shrink-0 items-center border-b border-white/10 px-2 text-[10px]">
            <span className="font-semibold text-text-primary">{t('Library')}</span>
            <MediaLibraryCount visibleCount={mediaItems.length} />
            <ProxyModeToggle />
          </div>

          {/* Folder layer (#156): root + named folders scope the grid below;
              search stays global. */}
          <FolderLayer activeFolderId={activeFolderId} onSelect={setSelectedFolderId} />

          {/* Three-point placement strip for the single selected asset */}
          <SourcePlaceStrip centralPreviewAvailable={centralPreviewAvailable} />

          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {offlineAssets.length > 0 && (
            <div className="mb-2 flex items-center gap-2 border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-[10px] text-amber-200">
              <span className="min-w-0 flex-1 truncate">
                {t('{count} media offline', { count: offlineAssets.length })}
              </span>
              <button
                type="button"
                onClick={handleScanRelink}
                disabled={scanning}
                className="shrink-0 rounded border border-amber-400/50 px-1.5 py-0.5 text-[9px] font-medium hover:bg-amber-400/10 disabled:opacity-60"
              >
                {scanning ? t('Scanning…') : t('Scan folder to relink')}
              </button>
            </div>
          )}
            <ImportOutcome result={importResult} />
            <PanelNotice />
            <ArmedSwapBanner />
            {mediaItems.length === 0 ? (
              <div className="flex h-full min-h-44 flex-col items-center justify-center px-5 text-center">
                <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-white/10 bg-surface-2 text-text-muted">
                  <Upload size={18} strokeWidth={1.5} />
                </div>
                <p className="text-[11px] font-medium text-text-secondary">
                  {query
                    ? t('No matching media')
                    : activeFolderId === null
                      ? t('Import media to begin')
                      : t('No media in this folder')}
                </p>
                {!query && activeFolderId === null && (
                  <p className="mt-1 max-w-48 text-[10px] leading-4 text-text-muted">
                    {t('Drop video, audio, or images here')}
                  </p>
                )}
              </div>
            ) : (
              <MediaGrid items={mediaItems} fps={fps} />
            )}
          </div>

          {/* Generation docks under the media grid (upstream PR #559): the
              grid above stays visible and scrollable while Generate is open,
              and the empty state renders in the grid area above the panel.
              Its state is lifted above the tab switch (`useGeneratePanel`),
              so this view can unmount/remount without losing a run. */}
          {generateOpen && (
            <GeneratePanel generation={generation} onClose={() => setGenerateOpen(false)} />
          )}

          {isFileDragActive && (
            <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-md border border-dashed border-white/60 bg-surface-1/95 text-center shadow-2xl">
              <div>
                <Upload size={22} className="mx-auto mb-2 text-accent" />
                <p className="text-[12px] font-medium text-text-primary">{t('Drop media to import')}</p>
                <p className="mt-1 text-[10px] text-text-muted">{t('Video, audio, and image files')}</p>
              </div>
            </div>
          )}

        </div>
        ) : activeTab === 'index' ? (
        <TimelineIndexBrowser onOpenCaptions={() => setActiveTab('captions')} />
      ) : activeTab === 'captions' ? (
        <CaptionsPanel panelVisible={panelVisible} />
      ) : (
        <PanelPlaceholder tab={activeTab} />
      )}
    </div>
  );
}

/** Item count plus the selection size, so bulk actions are legible (#409). */
function MediaLibraryCount({ visibleCount }: { visibleCount: number }) {
  const t = useTranslation();
  const selectedCount = useMediaPanelStore((state) => state.selection.selectedIds.length);
  return (
    <span className="ml-auto text-text-muted">
      {selectedCount > 1 && (
        <span className="text-text-secondary">
          {t('{count} selected ·', { count: selectedCount })}{' '}
        </span>
      )}
      {t(visibleCount === 1 ? '{count} item' : '{count} items', { count: visibleCount })}
    </span>
  );
}

/**
 * Folder layer for the media library (#156): a chip row of the library root
 * ("Unfiled") plus each named folder with its `folderAssetCount`. Clicking a
 * chip scopes the grid (a search still matches globally across folders);
 * right-clicking one opens the same menu vocabulary the bin's tiles use, and
 * rename runs inline the way a track header renames. Delete confirms in the
 * standard dialog shell — the bin has no confirm for media delete, so a
 * destructive organization action gets an explicit refuse-with-confirm here
 * (media itself is never deleted; members fall back to the root).
 */
function FolderLayer({
  activeFolderId,
  onSelect,
}: {
  activeFolderId: string | null;
  onSelect: (folderId: string | null) => void;
}) {
  const t = useTranslation();
  const project = useTimelineStore((s) => s.project);
  const controller = useTimelineStore((s) => s.controller);
  const folders = project.mediaFolders ?? [];
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [menuId, setMenuId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<MediaFolder | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!creating && renamingId === null) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [creating, renamingId]);

  const notice = (message: string) => useMediaPanelStore.getState().setNotice(message);

  const startCreate = () => {
    setRenamingId(null);
    setDraft('');
    setCreating(true);
  };

  const startRename = (folder: MediaFolder) => {
    setCreating(false);
    setDraft(folder.name);
    setRenamingId(folder.id);
  };

  const commitCreate = () => {
    if (!creating) return;
    const name = draft.trim();
    setCreating(false);
    if (name.length === 0) return;
    try {
      controller.createMediaFolder(name);
      useProjectStore.getState().markDirty();
    } catch (err) {
      notice(err instanceof Error ? err.message : String(err));
    }
  };

  const commitRename = () => {
    if (renamingId === null) return;
    const folder = folders.find((candidate) => candidate.id === renamingId);
    setRenamingId(null);
    if (!folder) return;
    const name = draft.trim();
    // An identical name is a controller no-op; skip markDirty so a pure view
    // commit does not flag the project unsaved.
    if (name.length === 0 || name === folder.name) return;
    try {
      controller.renameMediaFolder(folder.id, name);
      useProjectStore.getState().markDirty();
    } catch (err) {
      notice(err instanceof Error ? err.message : String(err));
    }
  };

  const confirmDelete = () => {
    const folder = pendingDelete;
    setPendingDelete(null);
    if (!folder) return;
    try {
      const result = controller.deleteMediaFolder(folder.id);
      useProjectStore.getState().markDirty();
      if (result.movedAssetIds.length > 0) {
        const count = result.movedAssetIds.length;
        notice(
          t(
            count === 1
              ? 'Folder deleted — {count} item moved to the library root.'
              : 'Folder deleted — {count} items moved to the library root.',
            { count },
          ),
        );
      }
    } catch (err) {
      notice(err instanceof Error ? err.message : String(err));
    }
  };

  const chipCls = (active: boolean) =>
    `flex h-5 items-center gap-1 rounded-md border px-1.5 text-[10px] font-medium outline-none focus-visible:ring-1 focus-visible:ring-accent/60 ${
      active
        ? 'border-accent bg-accent/10 text-text-primary'
        : 'border-white/15 text-text-secondary hover:bg-white/[0.08] hover:text-text-primary'
    }`;

  const rootCount = folderAssetCount(project, undefined);
  const pendingDeleteCount = pendingDelete ? folderAssetCount(project, pendingDelete.id) : 0;

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1 px-2 py-1" data-folder-layer>
      <button
        type="button"
        onClick={() => onSelect(null)}
        aria-pressed={activeFolderId === null}
        className={chipCls(activeFolderId === null)}
        title={t(rootCount === 1 ? 'Library root — {count} item not in a folder' : 'Library root — {count} items not in a folder', { count: rootCount })}
      >
        {t('Unfiled')}
        <span className="tabular-nums text-text-muted">{rootCount}</span>
      </button>

      {folders.map((folder) => {
        const count = folderAssetCount(project, folder.id);
        const renaming = renamingId === folder.id;
        return (
          <div key={folder.id} className="relative">
            {renaming ? (
              <input
                ref={inputRef}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={commitRename}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') commitRename();
                  if (event.key === 'Escape') setRenamingId(null);
                }}
                maxLength={MEDIA_FOLDER_NAME_MAX_LENGTH}
                aria-label={t('Rename folder {name}', { name: folder.name })}
                className="h-5 w-32 rounded-md border border-accent/60 bg-surface-0 px-1.5 text-[10px] text-text-primary outline-none"
              />
            ) : (
              <button
                type="button"
                onClick={() => onSelect(folder.id)}
                onDoubleClick={() => startRename(folder)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setMenuId(folder.id);
                }}
                aria-pressed={activeFolderId === folder.id}
                className={chipCls(activeFolderId === folder.id)}
                title={t(count === 1 ? '{name} — {count} item · double-click to rename' : '{name} — {count} items · double-click to rename', { name: folder.name, count })}
              >
                <Folder size={11} strokeWidth={1.7} className="shrink-0" />
                <span className="max-w-28 truncate">{folder.name}</span>
                <span className="tabular-nums text-text-muted">{count}</span>
              </button>
            )}
            {menuId === folder.id && (
              <>
                {/* Click-away layer so the menu closes without a global listener. */}
                <div className="fixed inset-0 z-20" onClick={() => setMenuId(null)} />
                <div
                  role="menu"
                  className="absolute left-0 top-full z-30 mt-0.5 min-w-32 rounded border border-white/15 bg-surface-2 py-0.5 shadow-lg"
                >
                  <button
                    role="menuitem"
                    onClick={() => {
                      setMenuId(null);
                      startRename(folder);
                    }}
                    className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
                  >
                    {t('Rename')}
                  </button>
                  <button
                    role="menuitem"
                    onClick={() => {
                      setMenuId(null);
                      setPendingDelete(folder);
                    }}
                    className="block w-full px-2 py-1 text-left text-[10px] text-red-300 hover:bg-red-500/10"
                  >
                    {t('Delete')}
                  </button>
                </div>
              </>
            )}
          </div>
        );
      })}

      {creating ? (
        <input
          ref={inputRef}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commitCreate}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commitCreate();
            if (event.key === 'Escape') setCreating(false);
          }}
          maxLength={MEDIA_FOLDER_NAME_MAX_LENGTH}
          placeholder={t('Folder name')}
          aria-label={t('New folder name')}
          className="h-5 w-32 rounded-md border border-accent/60 bg-surface-0 px-1.5 text-[10px] text-text-primary outline-none placeholder:text-text-muted"
        />
      ) : (
        <button
          type="button"
          onClick={startCreate}
          className={chipCls(false) + ' w-8 justify-center'}
          title={t('New folder')}
          aria-label={t('New folder')}
        >
          <Plus size={11} strokeWidth={1.8} />
        </button>
      )}

      {pendingDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="folder-delete-title"
            onKeyDown={(event) => {
              if (event.key === 'Escape') setPendingDelete(null);
            }}
            className="w-[340px] rounded-lg border border-surface-3 bg-surface-1 shadow-2xl"
          >
            <div className="border-b border-white/10 px-4 py-3">
              <h2 id="folder-delete-title" className="text-sm font-medium text-text-primary">
                {t('Delete “{name}”?', { name: pendingDelete.name })}
              </h2>
            </div>
            <div className="px-4 py-3 text-[11px] leading-5 text-text-secondary">
              {pendingDeleteCount > 0
                ? t(
                    pendingDeleteCount === 1
                      ? '{count} item move to the library root — media in the library is never deleted.'
                      : '{count} items move to the library root — media in the library is never deleted.',
                    { count: pendingDeleteCount },
                  )
                : t('This folder is empty.')}
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-white/10 px-4 py-3">
              <button
                type="button"
                autoFocus
                onClick={() => setPendingDelete(null)}
                className="rounded px-3 py-1.5 text-xs text-text-secondary hover:bg-surface-3"
              >
                {t('Cancel')}
              </button>
              <button
                type="button"
                onClick={confirmDelete}
                className="rounded border border-red-500/50 px-3 py-1.5 text-xs text-red-400 hover:bg-red-500/10"
              >
                {t('Delete folder')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Selectable, keyboard-navigable media grid (upstream PR #409).
 *
 * The grid publishes its visible order and column count so arrow keys move
 * through what the user can actually see, and so a search or a delete prunes the
 * selection instead of leaving stale ids behind.
 */
function MediaGrid({ items, fps }: { items: MediaAsset[]; fps: number }) {
  const t = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const publishVisibleItems = useMediaPanelStore((state) => state.publishVisibleItems);
  const moveSelection = useMediaPanelStore((state) => state.moveSelection);
  const selectAll = useMediaPanelStore((state) => state.selectAll);
  const clearSelection = useMediaPanelStore((state) => state.clearSelection);
  const deleteSelection = useMediaPanelStore((state) => state.deleteSelection);
  const consumeScrollTarget = useMediaPanelStore((state) => state.consumeScrollTarget);
  const scrollTargetId = useMediaPanelStore((state) => state.selection.scrollTargetId);
  const anchorId = useMediaPanelStore((state) => state.selection.anchorId);

  const orderedIds = useMemo(() => items.map((item) => item.id), [items]);
  const [columnCount, setColumnCount] = useState(1);

  // Track the rendered column count: arrow up/down must step by a real row.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measure = (containerWidth: number) => {
      const columns = Math.max(
        1,
        Math.floor((containerWidth + MEDIA_GRID_GAP) / (MEDIA_TILE_MIN_WIDTH + MEDIA_GRID_GAP)),
      );
      setColumnCount(columns);
    };
    measure(container.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) measure(entry.contentRect.width);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    publishVisibleItems(orderedIds, columnCount);
  }, [publishVisibleItems, orderedIds, columnCount]);

  // Scroll a keyboard-selected tile into view.
  useEffect(() => {
    if (!scrollTargetId) return;
    containerRef.current
      ?.querySelector(`[data-asset-id="${CSS.escape(scrollTargetId)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
    consumeScrollTarget();
  }, [scrollTargetId, consumeScrollTarget]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      switch (event.key) {
        case 'ArrowLeft':
        case 'ArrowRight':
        case 'ArrowUp':
        case 'ArrowDown': {
          event.preventDefault();
          const direction = event.key.replace('Arrow', '').toLowerCase() as
            | 'left'
            | 'right'
            | 'up'
            | 'down';
          moveSelection(direction);
          return;
        }
        case 'a':
        case 'A':
          if (event.ctrlKey || event.metaKey) {
            event.preventDefault();
            selectAll();
          }
          return;
        case 'Escape':
          if (useMediaPanelStore.getState().armedSwap) {
            useMediaPanelStore.getState().cancelMediaSwap();
          }
          clearSelection();
          return;
        case 'Delete':
        case 'Backspace':
          event.preventDefault();
          deleteSelection();
          return;
        case 'ContextMenu': {
          // Keyboard route into the same context menu a right-click opens,
          // anchored on the keyboard selection (aria-activedescendant).
          if (!anchorId) return;
          event.preventDefault();
          document
            .getElementById(mediaOptionId(anchorId))
            ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
          return;
        }
        default:
      }
    },
    [moveSelection, selectAll, clearSelection, deleteSelection],
  );

  return (
    <div
      ref={containerRef}
      id="media-library-listbox"
      role="listbox"
      aria-label={t('Media library')}
      aria-multiselectable
      aria-activedescendant={anchorId ? mediaOptionId(anchorId) : undefined}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onClick={(event) => {
        // A click on the empty area of the grid clears the selection.
        if (event.target === event.currentTarget) clearSelection();
      }}
      className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-2 rounded outline-none focus-visible:ring-1 focus-visible:ring-accent/60"
    >
      {items.map((item) => (
        <MediaCard key={item.id} item={item} fps={fps} />
      ))}
    </div>
  );
}

/**
 * Three-point placement strip (R1 source-viewer, minimal form): with one
 * video/audio asset selected, set an optional source window in seconds and
 * land it on a compatible track via insert/overwrite/append. The timeline
 * playhead is the default landing frame.
 */
interface SourcePlacementDraft {
  controller: EditorController;
  sourceKey: string | null;
  inSec: string;
  outSec: string;
}

function emptySourcePlacementDraft(controller: EditorController, sourceKey: string | null): SourcePlacementDraft {
  return { controller, sourceKey, inSec: '0', outSec: '' };
}

export function SourcePlaceStrip({ centralPreviewAvailable = false }: { centralPreviewAvailable?: boolean } = {}) {
  const t = useTranslation();
  const project = useTimelineStore((s) => s.project);
  const controller = useTimelineStore((s) => s.controller);
  const activeTimelineId = useTimelineStore((s) => s.activeTimelineId);
  const selectedIds = useMediaPanelStore((s) => s.selection.selectedIds);
  const fps = project.settings.fps;
  const epoch = controller.getHistoryEpoch();
  const documentKey = sourcePlacementDocumentKey(project, epoch);
  const asset =
    selectedIds.length === 1
      ? project.media.find((m) => m.id === selectedIds[0])
      : undefined;
  const placeable = asset !== undefined && (asset.type === 'video' || asset.type === 'audio');
  const sourceKey = sourcePlacementIdentity(project, asset, epoch);
  const sourcePreview = useSourcePreviewStore();
  // Detached MediaBin windows have no central Preview or source-tab owner.
  // Their inline player remains usable regardless of window-local tab state.
  const centralSourceKey = centralPreviewAvailable ? activeSourcePreviewTab(
    reconcileSourcePreview(sourcePreview, controller, project, epoch),
  )?.sourceKey ?? null : null;
  const rootPlaying = useTimelineStore((state) => state.isPlaying);

  // The target picker follows the actually open scope; never substitute
  // root tracks when a nested scope disappeared.
  const scope = activeTimelineId === null ? project.timeline : project.timelines?.[activeTimelineId];
  const compatibleTracks = scope?.tracks.filter((track) =>
    asset !== undefined && !track.locked && isMediaCompatibleWithTrack(asset.type, track.type),
  ) ?? [];

  const [draft, setDraft] = useState(() => emptySourcePlacementDraft(controller, sourceKey));
  const [mode, setMode] = useState<'overwrite' | 'insert' | 'append'>('overwrite');
  const [target, setTarget] = useState({
    controller, documentKey, scopeId: activeTimelineId, trackId: '',
  });
  const committedIntent = useRef<{
    controller: EditorController; sourceKey: string | null; scopeId: string | null;
    trackId: string; inSec: string; outSec: string; mode: typeof mode;
  } | null>(null);
  const sameSource = draft.controller === controller && draft.sourceKey === sourceKey;
  // Derive safe values in the FIRST render of the new source, not one
  // effect later. A different asset must never inherit the previous marks.
  const inSec = sameSource ? draft.inSec : '0';
  const outSec = sameSource ? draft.outSec : '';
  useEffect(() => {
    setDraft((current) => current.controller === controller && current.sourceKey === sourceKey
      ? current : emptySourcePlacementDraft(controller, sourceKey));
  }, [controller, sourceKey]);

  const setMark = useCallback((field: 'inSec' | 'outSec', value: string) => {
    if (committedIntent.current?.controller !== controller
      || committedIntent.current.sourceKey !== sourceKey) return;
    setDraft((current) => ({
      ...(current.controller === controller && current.sourceKey === sourceKey
        ? current : emptySourcePlacementDraft(controller, sourceKey)),
      [field]: value,
    }));
  }, [controller, sourceKey]);

  const chosenTrackId = target.controller === controller
    && target.documentKey === documentKey && target.scopeId === activeTimelineId
    ? target.trackId : '';
  const activeTrackId = compatibleTracks.some((track) => track.id === chosenTrackId)
    ? chosenTrackId : compatibleTracks[0]?.id ?? '';
  const maxSeconds = asset ? assetDurationSeconds(asset, fps) : 0;
  const videoRef = useRef<HTMLVideoElement>(null);
  // A previously rendered button callback cannot submit marks, target or
  // placement mode that the user has since changed on the same source.
  useLayoutEffect(() => {
    committedIntent.current = {
      controller, sourceKey, scopeId: activeTimelineId, trackId: activeTrackId, inSec, outSec, mode,
    };
    return () => { committedIntent.current = null; };
  }, [controller, sourceKey, activeTimelineId, activeTrackId, inSec, outSec, mode]);

  // Release the old source's native transport when its identity changes.
  useLayoutEffect(() => {
    const video = videoRef.current;
    return () => { video?.pause(); };
  }, [controller, sourceKey, centralSourceKey]);
  useEffect(() => {
    if (rootPlaying) videoRef.current?.pause();
  }, [rootPlaying]);

  // Central and inline viewers share mark capture without sharing a loose
  // playhead value. Only the exact matching, still-live source may mark.
  const sourceSeconds = useCallback(() => {
    if (!sourceKey) return undefined;
    if (centralSourceKey !== null) return readLiveSourcePreviewTime(controller, sourceKey);
    return videoRef.current?.currentTime;
  }, [controller, sourceKey, centralSourceKey]);
  const setInFromVideo = useCallback(() => {
    const time = sourceSeconds();
    if (time !== undefined && Number.isFinite(time)) setMark('inSec', time.toFixed(3));
  }, [setMark, sourceSeconds]);
  const setOutFromVideo = useCallback(() => {
    const time = sourceSeconds();
    if (time !== undefined && Number.isFinite(time)) setMark('outSec', time.toFixed(3));
  }, [setMark, sourceSeconds]);

  // All hooks remain unconditional (including empty or image selection).
  if (!placeable) return null;

  function handlePlace() {
    if (!asset || !sourceKey) return;
    const notice = useMediaPanelStore.getState().setNotice;
    const current = committedIntent.current;
    if (!current || current.controller !== controller || current.sourceKey !== sourceKey
      || current.scopeId !== activeTimelineId || current.trackId !== activeTrackId
      || current.inSec !== inSec || current.outSec !== outSec || current.mode !== mode) {
      notice(t('The source or placement settings changed. Review the marks and target.'));
      return;
    }
    const liveController = useTimelineStore.getState().controller;
    const liveProject = liveController.getProject();
    const liveIds = useMediaPanelStore.getState().selection.selectedIds;
    const liveAsset = liveIds.length === 1
      ? liveProject.media.find((candidate) => candidate.id === liveIds[0]) : undefined;
    // A click from an older render cannot place another source, a relinked
    // source, or the same source into a newly opened timeline.
    if (liveController !== controller || liveController.getActiveTimelineId() !== activeTimelineId
      || !liveAsset || sourcePlacementIdentity(liveProject, liveAsset, liveController.getHistoryEpoch()) !== sourceKey) {
      notice(t('The source or timeline changed. Select the media again.'));
      return;
    }
    const liveScope = activeTimelineId === null ? liveProject.timeline : liveProject.timelines?.[activeTimelineId];
    const liveTrack = liveScope?.tracks.find((track) => track.id === activeTrackId);
    if (!liveTrack || liveTrack.locked || !isMediaCompatibleWithTrack(liveAsset.type, liveTrack.type)) {
      notice(t('Cannot place on that track (locked or incompatible).'));
      return;
    }
    const range = resolveSourcePlacementWindow(liveAsset, liveProject.settings.fps, inSec, outSec);
    if (!range.ok) {
      notice(t(range.reason === 'unknown-duration'
        ? 'Source marks require a known media duration.'
        : 'Set a valid source In and Out spanning at least one frame.'));
      return;
    }
    try {
      const placed = liveController.placeClipWithMode({
        assetId: liveAsset.id,
        trackId: liveTrack.id,
        mode,
        ...(mode !== 'append' ? { startFrame: liveController.getPlayhead() } : {}),
        ...(range.source ? { source: range.source } : {}),
      });
      if (placed) {
        useTimelineStore.setState({ selectedClipIds: new Set(placed.clipIds) });
        notice(null);
      } else {
        notice(t('Cannot place on that track (locked or incompatible).'));
      }
    } catch (err) {
      notice(err instanceof Error ? err.message : t('Cannot place on that track (locked or incompatible).'));
    }
  }

  const inputCls = 'w-14 rounded border border-white/15 bg-surface-0 px-1 py-0.5 text-[9px] text-text-primary outline-none focus:border-accent/60';

  return (
    <div
      className="mb-2 flex flex-col gap-1.5 rounded border border-white/10 bg-surface-2 px-2 py-1.5"
      data-source-place-strip
    >
      {/* Source monitor (video assets): native playback + In/Out capture */}
      {asset?.type === 'video' && (
        <div className="flex flex-col gap-1" data-source-monitor>
          {/* The inline monitor is the fallback only when Timeline is active.
              Never mount two native source players for the same window. */}
          {centralSourceKey === null && (
            <video
              key={sourceKey}
              ref={videoRef}
              src={sourcePreviewFileUrl(asset.path)}
              controls
              onPlay={() => useTimelineStore.setState({ isPlaying: false })}
              onKeyDown={(event) => event.stopPropagation()}
              className="w-full rounded bg-black"
              style={{ maxHeight: 200 }}
            />
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {centralPreviewAvailable && (
              <button
                type="button"
                onClick={() => {
                  if (sourceKey && !openLiveSourcePreview(controller, sourceKey, asset.id, sourceSeconds() ?? 0)) {
                    useMediaPanelStore.getState().setNotice(t('The source or timeline changed. Select the media again.'));
                  }
                }}
                className="rounded border border-white/15 px-2 py-0.5 text-[9px] text-text-secondary hover:bg-white/10"
              >{t('Open in Preview')}</button>
            )}
            <button
              type="button"
              disabled={centralSourceKey !== null && centralSourceKey !== sourceKey}
              onClick={setInFromVideo}
              className="rounded border border-white/15 px-2 py-0.5 text-[9px] text-text-secondary hover:bg-white/10 disabled:opacity-50"
              title={t("Set source In at the video's current position")}
            >
              {t('Set In here')}
            </button>
            <button
              type="button"
              disabled={centralSourceKey !== null && centralSourceKey !== sourceKey}
              onClick={setOutFromVideo}
              className="rounded border border-white/15 px-2 py-0.5 text-[9px] text-text-secondary hover:bg-white/10 disabled:opacity-50"
              title={t("Set source Out at the video's current position")}
            >
              {t('Set Out here')}
            </button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-[9px] font-semibold uppercase tracking-wide text-text-muted">
        {t('Source')}
      </span>
      <label className="flex items-center gap-1 text-[9px] text-text-secondary">
        {t('In')}
        <input value={inSec} onChange={(e) => setMark('inSec', e.target.value)} className={inputCls} inputMode="decimal" />
      </label>
      <label className="flex items-center gap-1 text-[9px] text-text-secondary">
        {t('Out')}
        <input
          value={outSec}
          onChange={(e) => setMark('outSec', e.target.value)}
          placeholder={maxSeconds > 0 ? maxSeconds.toFixed(2) : '—'}
          className={inputCls}
          inputMode="decimal"
        />
      </label>
      <select
        value={mode}
        onChange={(e) => setMode(e.target.value as typeof mode)}
        className="rounded border border-white/15 bg-surface-0 px-1 py-0.5 text-[9px] text-text-primary outline-none"
        aria-label={t('Placement mode')}
      >
        <option value="overwrite">{t('Overwrite')}</option>
        <option value="insert">{t('Insert')}</option>
        <option value="append">{t('Append')}</option>
      </select>
      <select
        value={activeTrackId}
        disabled={compatibleTracks.length === 0}
        onChange={(e) => setTarget({ controller, documentKey, scopeId: activeTimelineId, trackId: e.target.value })}
        className="max-w-28 rounded border border-white/15 bg-surface-0 px-1 py-0.5 text-[9px] text-text-primary outline-none"
        aria-label={t('Target track')}
      >
        {compatibleTracks.map((t) => (
          <option key={t.id} value={t.id}>{t.name}</option>
        ))}
      </select>
      <button
        type="button"
        onClick={handlePlace}
        disabled={!activeTrackId}
        className="ml-auto rounded border border-accent/50 px-2 py-0.5 text-[9px] font-medium text-text-primary hover:bg-accent/10 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {t('Place at playhead')}
      </button>
      </div>
      {compatibleTracks.length === 0 && (
        <p role="status" className="text-[9px] text-text-muted">{t('No compatible unlocked target track.')}</p>
      )}
    </div>
  );
}

/**
 * Proxy decode policy toggle (R2): auto uses ready proxies for preview
 * decoding, off forces originals. Persisted in the main process.
 */
function ProxyModeToggle() {
  const t = useTranslation();
  const [mode, setMode] = useState<'auto' | 'off'>('auto');

  useEffect(() => {
    void window.palmier.media.getProxyMode().then((res: unknown) => {
      const r = res as { mode?: 'auto' | 'off' } | undefined;
      if (r?.mode === 'auto' || r?.mode === 'off') setMode(r.mode);
    });
  }, []);

  return (
    <select
      value={mode}
      onChange={(e) => {
        const next = e.target.value as 'auto' | 'off';
        setMode(next);
        void window.palmier.media.setProxyMode(next);
      }}
      className="ml-auto rounded border border-white/15 bg-surface-0 px-1 py-0.5 text-[9px] text-text-secondary outline-none"
      aria-label={t('Proxy decoding')}
      title={t('Proxy decoding: auto uses generated proxies for smoother scrubbing; off always decodes originals')}
    >
      <option value="auto">{t('Proxy: auto')}</option>
      <option value="off">{t('Proxy: off')}</option>
    </select>
  );
}

/** One-line status for panel actions; click to dismiss. */
function PanelNotice() {  const notice = useMediaPanelStore((state) => state.notice);
  const t = useTranslation();
  const setNotice = useMediaPanelStore((state) => state.setNotice);
  if (!notice) return null;
  return (
    <button
      type="button"
      onClick={() => setNotice(null)}
      title={t('Click to dismiss')}
      className="mb-2 block w-full border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-left text-[10px] text-amber-200"
    >
      {notice}
    </button>
  );
}

/**
 * The import outcome, in the panel's own vocabulary: either a failure or a
 * success, never both, plus the omission notes underneath.
 *
 * The success line is the emerald ✓ the Captions panel's ok notice and the export
 * dialog's XML result already use, so "Imported: …" no longer borrows the red
 * error banner — a document that imported cleanly does not read as a failure,
 * and the amber notes below it read as the reason for what is missing rather
 * than as the outcome. A failure keeps the panel's red error banner verbatim
 * (now with `role="alert"`, the same role the file already gives its other
 * error text) and nothing about it is softened.
 */
export function ImportOutcome({ result }: { result: ImportResultState }) {
  return (
    <>
      {result.error && (
        <div
          role="alert"
          className="mb-2 border border-red-500/40 bg-red-500/10 px-2 py-1.5 text-[10px] text-red-300"
        >
          {result.error}
        </div>
      )}
      {result.summary && (
        <div
          role="status"
          data-import-summary
          className="mb-2 flex items-center gap-1.5 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1.5 text-[10px] text-emerald-400"
        >
          <Check size={11} strokeWidth={2} aria-hidden="true" />
          {result.summary}
        </div>
      )}
      <FcpxmlImportNotes notes={result.notes} />
    </>
  );
}

/**
 * FCPXML import omissions (#154): the plan's own sentences for what the
 * document carried but this editor cannot place — a refused timeMap, a rate
 * that maps to no frames, a skipped effect. The counts line reports only what
 * arrived, so a document refused wholesale reads as "0 clips" with no reason
 * given; these notes are that reason.
 *
 * Amber like the panel's other notices and like the export dialog's XML
 * omission box, never red: the import ran, and this is what it left out. The
 * list is capped with its own scrollbar (the ChatPanel idiom) so a document
 * that accumulates notes cannot push the library off the panel, and no note is
 * dropped to make room.
 */
export function FcpxmlImportNotes({ notes }: { notes: readonly string[] }) {
  const t = useTranslation();
  if (notes.length === 0) return null;
  return (
    <div
      data-import-xml-notes
      className="mb-2 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[10px] leading-relaxed text-amber-300"
    >
      <p>{t('Not imported ({count}):', { count: notes.length })}</p>
      <ul className="mt-1 max-h-28 space-y-0.5 overflow-y-auto break-words pr-0.5">
        {notes.map((note, index) => (
          <li key={index}>{note}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Captions tab (#39/#91): transcribe a library audio/video asset over the
 * BYOK whisper-compatible runtime and materialize the planned cues as title
 * clips on one fresh track.
 */
const CAPTION_PLAN_STORAGE_KEY = 'palmier.captions.plan';

/** Persisted caption controls (#91), narrowed on read like every UI key. */
function loadCaptionPlan(): Partial<CaptionPlanOptions> {
  try {
    const raw = window.localStorage?.getItem(CAPTION_PLAN_STORAGE_KEY);
    if (!raw) return {};
    return normalizeCaptionPlanOptions(JSON.parse(raw) as Partial<CaptionPlanOptions>);
  } catch {
    return {};
  }
}

function saveCaptionPlan(plan: Partial<CaptionPlanOptions>): void {
  try {
    window.localStorage?.setItem(CAPTION_PLAN_STORAGE_KEY, JSON.stringify(plan));
  } catch {
    // A full or unavailable storage quota must not break the controls.
  }
}

type SttEngineChoice = 'auto' | 'local' | 'custom' | 'cloud';

interface LocalModelStatus {
  id: string;
  sizeLabel: string;
  approxBytes: number;
  downloaded: boolean;
  bytesOnDisk: number;
}

interface LocalSttStatus {
  arch: string;
  binary: {
    present: boolean;
    path: string | null;
    source: 'override' | 'user-data' | 'path' | null;
    missingOverride: boolean;
    download: { url: string; bytes: number; sizeLabel: string; sha256: string } | null;
  };
  models: LocalModelStatus[];
  storage: { usedBytes: number; capBytes: number };
}

/**
 * Audio-track select for the Captions tab (#429). Hidden entirely for a
 * single-stream asset; "Default" omits trackIndex so each backend keeps its
 * own default stream selection rather than being forced to stream 0.
 */
export function CaptionAudioTrackField({
  tracks, value, onChange, disabled,
}: {
  tracks: readonly AudioTrackChoice[];
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const t = useTranslation();
  if (tracks.length <= 1) return null;
  return (
    <Field label={t('Audio track')}>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        data-caption-track
        aria-label={t('Audio track')}
        className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-[11px] text-text-primary focus:border-accent focus:outline-none"
      >
        {audioTrackSelectOptions(tracks).map((option) => (
          <option key={option.value} value={option.value} className="bg-surface-2">
            {option.value === DEFAULT_AUDIO_TRACK_VALUE ? t('Default') : option.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

/**
 * Close-gaps budget slider for the Captions tab (#510). The planner
 * default (0.5s) applies while the stored plan has no value, so an
 * untouched field sends exactly what generation always sent; 0 is a real
 * choice that keeps caption ranges exact. Values are narrowed the same
 * way the plan is narrowed for transcription and placement, so a stored
 * value outside 0-2s reads back as the default instead of feeding the
 * placement math.
 */
export function resolveCaptionCloseGapSec(value: number | undefined): number {
  return normalizeCaptionPlanOptions({ closeGapSec: value }).closeGapSec
    ?? CAPTION_CLOSE_GAP_DEFAULT_SEC;
}

function captionCloseGapAriaText(sec: number, t: TranslateFn): string {
  return sec === 0
    ? t('0 seconds, off. Gaps stay exact')
    : t('{seconds} seconds', { seconds: sec });
}

/**
 * Slider for the close-gaps budget (0-2s). The readout carries the unit,
 * and the hint says what the 0 end means so turning the budget off is not
 * a mystery. Step 0.05s: fine enough to land on the historic fractional
 * budgets (0.25s, 0.5s) the planner keeps, coarse enough to drag.
 */
export function CaptionCloseGapField({
  value, onChange, disabled,
}: {
  value: number | undefined;
  onChange: (value: number) => void;
  disabled: boolean;
}) {
  const t = useTranslation();
  const sec = resolveCaptionCloseGapSec(value);
  return (
    <Field label={t('Close gaps')}>
      <div className="flex items-center gap-2">
        <input
          type="range"
          min={CAPTION_PLAN_LIMITS.closeGapSec.min}
          max={CAPTION_PLAN_LIMITS.closeGapSec.max}
          step={0.05}
          value={sec}
          onChange={(event) => onChange(Number(event.target.value))}
          disabled={disabled}
          data-caption-close-gap
          aria-label={t('Close gaps in seconds')}
          aria-valuetext={captionCloseGapAriaText(sec, t)}
          className="min-w-0 flex-1 accent-accent"
        />
        <span className="w-10 shrink-0 text-right text-[11px] tabular-nums text-text-primary">
          {t('{sec} s', { sec })}
        </span>
      </div>
      <p className="mt-1 text-[10px] text-text-muted">
        {sec === 0
          ? t('Off. Gaps stay exact.')
          : t('Stretch captions across gaps up to this long. Set 0 to keep gaps exact.')}
      </p>
    </Field>
  );
}

/**
 * Preview switch for the caption style overlay (upstream PR #511).
 *
 * Upstream's Captions tab carries the switch at its top: on, the sample
 * caption is drawn over the timeline footage while the tab is shown; off,
 * nothing is drawn. The choice is session state in the ui store, never
 * persisted with the project, and a successful generate turns it off.
 */
export function CaptionPreviewToggle({
  value, onChange, disabled,
}: {
  value: boolean;
  onChange: (value: boolean) => void;
  disabled: boolean;
}) {
  const t = useTranslation();
  return (
    <div className="flex items-center gap-2" data-caption-preview-toggle>
      {value
        ? <Eye size={13} aria-hidden="true" className="shrink-0 text-text-secondary" />
        : <EyeOff size={13} aria-hidden="true" className="shrink-0 text-text-secondary" />}
      <span className="text-[11px] font-medium text-text-primary">{t('Preview')}</span>
      <span className="min-w-0 flex-1" />
      <input
        type="checkbox"
        checked={value}
        onChange={(event) => onChange(event.target.checked)}
        disabled={disabled}
        data-caption-preview-switch
        aria-label={t('Preview captions over the timeline footage')}
        title={t('Preview captions over the timeline footage')}
        className="accent-[var(--color-accent)]"
      />
    </div>
  );
}

function CaptionsPanel({ panelVisible }: { panelVisible: boolean }) {
  const t = useTranslation();
  const project = useTimelineStore((s) => s.project);
  const controller = useTimelineStore((s) => s.controller);
  const candidates = project.media.filter(
    (m) => m.type === 'audio' || (m.type === 'video' && Boolean(m.audioCodec)),
  );
  const [assetId, setAssetId] = useState('');
  const [language, setLanguage] = useState('');
  const [model, setModel] = useState('');
  const [serverUrl, setServerUrl] = useState('');
  const [serverKey, setServerKey] = useState('');
  const [busy, setBusy] = useState(false);
  // A transcription started elsewhere (the Index Transcript mode's
  // Transcribe) also disables Generate here; this panel's own runs
  // publish to the same flag in run() below.
  const sharedTranscriptionRunning = useTranscriptionRunning();
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null);
  // Caption preview overlay (#511): session-only UI state. While this tab
  // is shown, the media panel itself is shown (upstream publishes only
  // while its media panel is visible), and this panel is the active tab of
  // its region (tabbed panels stay mounted while hidden), the panel
  // engages the preview over the timeline viewer; hiding any of those
  // withdraws it and restores the default center. Hiding the panel
  // unmounts this component, so the cleanup below is the release on the
  // ordinary path. The state is per-window like every ui store slice and
  // the preview canvas lives in the main window, so widening this to a
  // detached media window would need cross-window sync; detaching Media
  // therefore leaves the preview unavailable instead of half-driven.
  const captionPreviewEnabled = useUiStore((s) => s.captionPreviewEnabled);
  const setCaptionPreviewEnabled = useUiStore((s) => s.setCaptionPreviewEnabled);
  const mediaPanelVisible = useUiStore(
    (s) => s.panels.media && !s.detached.includes('media') && panelVisible,
  );
  useEffect(() => {
    if (!mediaPanelVisible) {
      useUiStore.getState().releaseCaptionPreview();
      return;
    }
    useUiStore.getState().engageCaptionPreview();
    return () => {
      useUiStore.getState().releaseCaptionPreview();
    };
  }, [mediaPanelVisible]);

  // Transcription engine (#39 local half): persisted like the server fields,
  // so the agent and the UI resolve the same engine through the same config.
  const [engine, setEngine] = useState<SttEngineChoice>('auto');
  const [localModel, setLocalModel] = useState('base');
  const [localBinaryPath, setLocalBinaryPath] = useState('');
  const [sttStatus, setSttStatus] = useState<LocalSttStatus | null>(null);
  const [downloading, setDownloading] = useState<{
    kind: 'model' | 'binary'; modelId?: string;
    receivedBytes: number; totalBytes: number | null; ratio: number | null;
  } | null>(null);
  const [runProgress, setRunProgress] = useState<{
    completedSec: number; totalSec: number | null; ratio: number | null;
  } | null>(null);
  // Embedded audio streams of the selected asset (#429). '' is "Default":
  // trackIndex is omitted, keeping each backend's default stream selection.
  const [audioTracks, setAudioTracks] = useState<AudioTrackChoice[]>([]);
  const [audioTrack, setAudioTrack] = useState('');

  const refreshLocalStatus = useCallback(async () => {
    try {
      const res = await window.palmier.media.getLocalSttStatus() as {
        success: boolean;
        status?: LocalSttStatus;
        config?: { engine?: SttEngineChoice; localModel?: string; localBinaryPath?: string };
      };
      if (res.success && res.status) setSttStatus(res.status);
      if (res.success && res.config) {
        if (res.config.engine) setEngine(res.config.engine);
        if (res.config.localModel) setLocalModel(res.config.localModel);
        if (typeof res.config.localBinaryPath === 'string') setLocalBinaryPath(res.config.localBinaryPath);
      }
    } catch {
      // Status is best-effort; transcription still reports real errors.
    }
  }, []);

  // Local download + run progress stream on events while the invokes pend.
  useEffect(() => {
    const offProgress = window.palmier.on('local-stt:progress', (payload: unknown) => {
      const p = payload as { receivedBytes: number; totalBytes: number | null; ratio: number | null; modelId?: string };
      setDownloading((current) => current ? { ...current, ...p } : current);
    });
    const offRun = window.palmier.on('transcribe:progress', (payload: unknown) => {
      const p = payload as { completedSec: number; totalSec: number | null; ratio: number | null };
      setRunProgress(p);
    });
    return () => { offProgress(); offRun(); };
  }, []);

  // Caption planning controls (#91). Persisted like the panel layout keys,
  // and narrowed on read so a stale/foreign value falls back to the
  // broadcast defaults rather than feeding the packing math.
  const [plan, setPlan] = useState(() => loadCaptionPlan());
  useEffect(() => {
    saveCaptionPlan(plan);
  }, [plan]);

  // Animation applied to generated captions (upstream CaptionTab's animation
  // section): lives in the ui store like the preview center, so the preview
  // overlay in the viewer can draw the same preset this panel will stamp on
  // every placed caption. Off stores nothing.
  const captionAnimation = useUiStore((s) => s.captionPreviewAnimation);
  const setCaptionAnimation = useUiStore((s) => s.setCaptionPreviewAnimation);
  const captionHighlight = useUiStore((s) => s.captionPreviewHighlight);
  const setCaptionHighlight = useUiStore((s) => s.setCaptionPreviewHighlight);

  // Load any persisted custom server (#287) + engine choice once.
  useEffect(() => {
    void window.palmier.media.getTranscribeConfig().then((res) => {
      const cfg = (res as {
        config?: {
          baseUrl?: string; model?: string; engine?: SttEngineChoice;
          localModel?: string; localBinaryPath?: string;
        };
      }).config;
      if (cfg?.baseUrl) setServerUrl(cfg.baseUrl);
      if (cfg?.model) setModel((current) => current || cfg.model!);
      if (cfg?.engine) setEngine(cfg.engine);
      if (cfg?.localModel) setLocalModel(cfg.localModel);
      if (typeof cfg?.localBinaryPath === 'string') setLocalBinaryPath(cfg.localBinaryPath);
    }).catch(() => {});
    void refreshLocalStatus();
  }, [refreshLocalStatus]);

  const persistEngine = useCallback((next: SttEngineChoice) => {
    setEngine(next);
    void window.palmier.media.setTranscribeConfig({ engine: next }).catch(() => {});
  }, []);

  const persistLocalModel = useCallback((next: string) => {
    setLocalModel(next);
    void window.palmier.media.setTranscribeConfig({ localModel: next }).catch(() => {});
  }, []);

  const downloadModel = useCallback(async (modelId: string) => {
    setDownloading({ kind: 'model', modelId, receivedBytes: 0, totalBytes: null, ratio: null });
    setNotice(null);
    try {
      const res = await window.palmier.media.downloadLocalModel(modelId) as {
        success: boolean; error?: string;
      };
      if (!res.success) setNotice({ kind: 'error', message: res.error ?? t('Model download failed.') });
    } catch (err) {
      setNotice({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setDownloading(null);
      void refreshLocalStatus();
    }
  }, [refreshLocalStatus, t]);

  const downloadBinary = useCallback(async () => {
    setDownloading({ kind: 'binary', receivedBytes: 0, totalBytes: null, ratio: null });
    setNotice(null);
    try {
      const res = await window.palmier.media.downloadLocalBinary() as {
        success: boolean; error?: string;
      };
      if (!res.success) setNotice({ kind: 'error', message: res.error ?? t('Binary download failed.') });
    } catch (err) {
      setNotice({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setDownloading(null);
      void refreshLocalStatus();
    }
  }, [refreshLocalStatus, t]);

  const removeModel = useCallback(async (modelId: string) => {
    try {
      await window.palmier.media.deleteLocalModel(modelId);
    } catch {
      // Removal is best-effort; the refreshed status shows the truth.
    } finally {
      void refreshLocalStatus();
    }
  }, [refreshLocalStatus]);

  const activeId = candidates.some((c) => c.id === assetId) ? assetId : candidates[0]?.id ?? '';
  const activeAsset = candidates.find((c) => c.id === activeId);
  const showLocal = engine === 'auto' || engine === 'local';
  const showServer = engine !== 'local';
  const activeModelStatus = sttStatus?.models.find((m) => m.id === localModel);

  // Latest-wins caption prep (#372): starting a run or pressing Cancel
  // invalidates the previous one, and its result is applied only while the
  // project revision is unchanged since the run's snapshot was taken.
  const prepQueueRef = useRef<CaptionPrepQueue | null>(null);
  if (prepQueueRef.current === null) {
    prepQueueRef.current = new CaptionPrepQueue({
      currentRevision: () => useTimelineStore.getState().project.updatedAt,
    });
  }

  // Enumerate the active asset's embedded audio streams (#429). A late
  // response for a previous asset is dropped, and a failed probe simply
  // hides the picker - transcription itself reports the real error.
  const activePath = activeAsset?.path ?? '';
  useEffect(() => {
    setAudioTracks([]);
    setAudioTrack('');
    if (!activePath) return;
    let stale = false;
    void window.palmier.media.listAudioTracks(activePath).then((res) => {
      if (stale) return;
      const out = res as { success?: boolean; tracks?: unknown };
      setAudioTracks(out.success ? narrowAudioTracks(out.tracks) : []);
    }).catch(() => {
      if (!stale) setAudioTracks([]);
    });
    return () => { stale = true; };
  }, [activePath]);

  const run = useCallback(async () => {
    if (!activeAsset) return;
    // One transcription at a time across tabs: refuse to start over a
    // run the Index tab started, then publish this run to the shared
    // flag so its Transcribe button disables too. Settled in finally.
    if (isTranscriptionRunning()) return;
    beginTranscription();
    const queue = prepQueueRef.current!;
    const prep = queue.begin({ revision: useTimelineStore.getState().project.updatedAt });
    setBusy(true);
    setNotice(null);
    setRunProgress(null);
    try {
      // A same-path remux can move a different stream into the selected
      // position without changing the path, so the effect above never
      // refreshes and main would accept the position as-is. Re-enumerate
      // before transcribing and require a fresh choice if identity changed.
      const trackIndex = selectedAudioTrackIndex(audioTrack);
      if (trackIndex !== undefined) {
        const freshRes = await window.palmier.media.listAudioTracks(activeAsset.path) as {
          success?: boolean; tracks?: unknown;
        };
        const fresh = freshRes.success ? narrowAudioTracks(freshRes.tracks) : [];
        if (!trackSelectionStillValid(audioTracks, fresh, trackIndex)) {
          setAudioTracks(fresh);
          setAudioTrack('');
          setNotice({ kind: 'error', message: t('Audio tracks changed for this file - reselect the track.') });
          return;
        }
      }
      // A custom server (#287) persists before the run so main routes there.
      if (showServer && serverUrl.trim()) {
        await window.palmier.media.setTranscribeConfig({
          baseUrl: serverUrl.trim(),
          ...(serverKey.trim() ? { apiKey: serverKey.trim() } : {}),
        });
      }
      const res = await window.palmier.media.transcribe({
        path: activeAsset.path,
        ...(trackIndex !== undefined ? { trackIndex } : {}),
        language: language.trim() || undefined,
        model: model.trim() || undefined,
        engine,
        plan,
      }) as {
        success: boolean; error?: string; engine?: string; cancelled?: boolean;
        cues?: Array<{ startSec: number; endSec: number; text: string }>;
        words?: number;
      };
      // A newer run (or Cancel) superseded this one while it was in flight:
      // the newer owner of the panel state reports the outcome.
      if (!queue.isCurrent(prep)) return;
      if (!res.success) {
        // Supersession is reported as a cancellation; it is not an error the
        // user needs to see from the request that lost.
        if (res.cancelled) return;
        setNotice({ kind: 'error', message: res.error ?? t('Transcription failed.') });
        return;
      }
      if (!res.cues || res.cues.length === 0) {
        setNotice({ kind: 'error', message: t('No speech detected in that asset.') });
        return;
      }
      // The revision captured at the start of the run is revalidated here,
      // immediately before the cues are placed: an edit made while the
      // transcription ran discards the stale plan instead of overwriting it.
      const outcome = prep.commit(() => res.cues!);
      if (outcome.status === 'stale') {
        setNotice({ kind: 'error', message: t('The timeline changed while transcribing; captions were not placed.') });
        return;
      }
      if (outcome.status === 'cancelled') return;
      const applied = applyCaptionCues(controller, outcome.cues, {
        assetId: activeAsset.id,
        closeGapSec: normalizeCaptionPlanOptions(plan).closeGapSec,
        ...(captionAnimation === 'off'
          ? {}
          : { animation: { preset: captionAnimation, highlightColor: captionHighlight } }),
      });
      useProjectStore.getState().markDirty();
      // Upstream #511: a successful generate turns the preview off (the
      // user can switch it back on). A placement that landed nothing does
      // not count as success, so the preview stays for another try.
      if (applied.count > 0) {
        useUiStore.getState().dismissCaptionPreview();
      }
      setNotice({
        kind: 'ok',
        message:
          res.engine === 'local'
            ? t('Placed {count} caption clips on a new track (offline).', { count: applied.count })
            : t('Placed {count} caption clips on a new track.', { count: applied.count }),
      });
    } catch (err) {
      if (!queue.isCurrent(prep)) return;
      setNotice({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      endTranscription();
      // Only the newest run owns the busy/progress state; a superseded run
      // must not clear the spinner of the run that replaced it.
      if (queue.isCurrent(prep)) {
        setBusy(false);
        setRunProgress(null);
      }
    }
  }, [activeAsset, controller, language, model, engine, serverUrl, serverKey, plan, showServer, audioTrack, audioTracks, captionAnimation, captionHighlight, t]);

  const cancelRun = useCallback(() => {
    prepQueueRef.current?.cancel();
    void window.palmier.media.cancelTranscribe().catch(() => {});
  }, []);

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="panel-header flex items-center px-3 text-[11px] font-medium text-text-secondary">
        {t('Captions')}
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 py-3" data-captions-panel>
        <CaptionPreviewToggle
          value={captionPreviewEnabled}
          onChange={setCaptionPreviewEnabled}
          disabled={busy}
        />
        {candidates.length === 0 ? (
          <p className="text-[11px] text-text-muted">
            {t('Add an audio or video asset to the library first.')}
          </p>
        ) : (
          <>
            <Field label={t('Asset')}>
              <select
                value={activeId}
                onChange={(event) => setAssetId(event.target.value)}
                disabled={busy}
                className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-[11px] text-text-primary focus:border-accent focus:outline-none"
              >
                {candidates.map((c) => (
                  <option key={c.id} value={c.id} className="bg-surface-2">{c.filename}</option>
                ))}
              </select>
            </Field>
            <CaptionAudioTrackField
              tracks={audioTracks}
              value={audioTrack}
              onChange={setAudioTrack}
              disabled={busy}
            />
            <Field label={t('Engine')}>
              <select
                value={engine}
                onChange={(event) => persistEngine(event.target.value as SttEngineChoice)}
                disabled={busy}
                data-stt-engine
                className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-[11px] text-text-primary focus:border-accent focus:outline-none"
              >
                <option value="auto" className="bg-surface-2">{t('Auto (local when ready)')}</option>
                <option value="local" className="bg-surface-2">{t('Local — offline')}</option>
                <option value="custom" className="bg-surface-2">{t('Custom server')}</option>
                <option value="cloud" className="bg-surface-2">{t('Cloud (BYOK)')}</option>
              </select>
            </Field>
            {showLocal && (
              <>
                <Field label={t('Local model')}>
                  <select
                    value={localModel}
                    onChange={(event) => persistLocalModel(event.target.value)}
                    disabled={busy || downloading !== null}
                    data-stt-local-model
                    className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 font-mono text-[11px] text-text-primary focus:border-accent focus:outline-none"
                  >
                    {(sttStatus?.models ?? [{ id: 'base', sizeLabel: '142 MB', downloaded: false }]).map((m) => (
                      <option key={m.id} value={m.id} className="bg-surface-2">
                        {m.downloaded
                          ? t('{model} — {size} (downloaded)', { model: m.id, size: m.sizeLabel })
                          : t('{model} — {size}', { model: m.id, size: m.sizeLabel })}
                      </option>
                    ))}
                  </select>
                </Field>
                <div className="flex items-center gap-2 text-[10px] text-text-muted" data-stt-local-state>
                  <span className="min-w-0 flex-1 truncate">
                    {sttStatus == null && t('Checking local engine…')}
                    {sttStatus != null && !sttStatus.binary.present && t('Local binary missing.')}
                    {sttStatus != null && sttStatus.binary.present && !(activeModelStatus?.downloaded ?? false)
                      && t('Binary ready — model "{model}" not downloaded.', { model: localModel })}
                    {sttStatus != null && sttStatus.binary.present && (activeModelStatus?.downloaded ?? false)
                      && t('Ready offline ({model}).', { model: localModel })}
                  </span>
                  {sttStatus != null && !sttStatus.binary.present && sttStatus.binary.download && (
                    <button
                      type="button"
                      onClick={() => void downloadBinary()}
                      disabled={busy || downloading !== null}
                      data-stt-download-binary
                      className="shrink-0 rounded border border-surface-3 px-1.5 py-0.5 font-medium text-text-secondary hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {downloading?.kind === 'binary' ? t('Downloading…') : t('Download binary ({size})', { size: sttStatus.binary.download.sizeLabel })}
                    </button>
                  )}
                  {sttStatus != null && sttStatus.binary.present && !(activeModelStatus?.downloaded ?? false) && (
                    <button
                      type="button"
                      onClick={() => void downloadModel(localModel)}
                      disabled={busy || downloading !== null}
                      data-stt-download-model
                      className="shrink-0 rounded border border-surface-3 px-1.5 py-0.5 font-medium text-text-secondary hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {downloading?.kind === 'model' ? t('Downloading…') : t('Download ({size})', { size: activeModelStatus?.sizeLabel ?? '' })}
                    </button>
                  )}
                  {sttStatus != null && (activeModelStatus?.downloaded ?? false) && (
                    <button
                      type="button"
                      onClick={() => void removeModel(localModel)}
                      disabled={busy || downloading !== null}
                      className="shrink-0 rounded border border-surface-3 px-1.5 py-0.5 font-medium text-text-secondary hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {t('Remove')}
                    </button>
                  )}
                </div>
                {downloading !== null && (
                  <div className="flex items-center gap-2" data-stt-download-progress>
                    <div className="h-1 min-w-0 flex-1 overflow-hidden rounded bg-surface-3">
                      <div
                        className="h-full rounded bg-accent transition-[width]"
                        style={{ width: `${Math.round((downloading.ratio ?? 0) * 100)}%` }}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => void window.palmier.media.cancelLocalDownload().catch(() => {})}
                      className="shrink-0 rounded border border-surface-3 px-1.5 py-0.5 text-[10px] font-medium text-text-secondary hover:bg-surface-2"
                    >
                      {t('Cancel')}
                    </button>
                  </div>
                )}
                {sttStatus != null && !sttStatus.binary.present && !sttStatus.binary.download && (
                  <Field label={t('Custom binary path (no prebuilt binary for this CPU)')}>
                    <input
                      value={localBinaryPath}
                      onChange={(event) => setLocalBinaryPath(event.target.value)}
                      onBlur={() => {
                        void window.palmier.media.setTranscribeConfig({ localBinaryPath }).catch(() => {});
                        void refreshLocalStatus();
                      }}
                      placeholder="C:\tools\whisper-cli.exe"
                      maxLength={512}
                      disabled={busy}
                      className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 font-mono text-[11px] text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
                    />
                  </Field>
                )}
              </>
            )}
            <Field label={t('Language')}>
              <select
                value={language}
                onChange={(event) => setLanguage(event.target.value)}
                disabled={busy}
                className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-[11px] text-text-primary focus:border-accent focus:outline-none"
              >
                <option value="" className="bg-surface-2">{t('Auto-detect')}</option>
                {WHISPER_LANGUAGES.map((l) => (
                  <option key={l.code} value={l.code} className="bg-surface-2">{`${l.name} (${l.code})`}</option>
                ))}
              </select>
            </Field>
            {showServer && (
              <>
                <Field label={t('Custom server (optional, #287)')}>
                  <input
                    value={serverUrl}
                    onChange={(event) => setServerUrl(event.target.value)}
                    placeholder="http://localhost:8080/v1"
                    maxLength={200}
                    disabled={busy}
                    data-stt-server-url
                    className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 font-mono text-[11px] text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
                  />
                </Field>
                <Field label={t('Server API key (optional)')}>
                  <input
                    type="password"
                    value={serverKey}
                    onChange={(event) => setServerKey(event.target.value)}
                    placeholder={t('Paste key if the server needs one')}
                    disabled={busy}
                    data-stt-server-key
                    className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 font-mono text-[11px] text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
                  />
                </Field>
              </>
            )}
            <Field label={t('Model (optional)')}>
              <input
                value={model}
                onChange={(event) => setModel(event.target.value)}
                placeholder="whisper-1"
                maxLength={64}
                disabled={busy}
                className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 font-mono text-[11px] text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
              />
            </Field>
            <div className="flex items-end gap-2" data-caption-plan>
              <div className="flex-1">
                <Field label={t('Words / caption')}>
                  <input
                    type="number"
                    min={CAPTION_PLAN_LIMITS.maxWordsPerCue.min}
                    max={CAPTION_PLAN_LIMITS.maxWordsPerCue.max}
                    value={plan.maxWordsPerCue ?? ''}
                    placeholder="auto"
                    disabled={busy}
                    onChange={(event) => setPlan((current) => ({
                      ...current,
                      maxWordsPerCue: event.target.value === '' ? undefined : Number(event.target.value),
                    }))}
                    className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-[11px] tabular-nums text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
                  />
                </Field>
              </div>
              <div className="flex-1">
                <Field label={t('Chars / line')}>
                  <input
                    type="number"
                    min={CAPTION_PLAN_LIMITS.maxCharsPerLine.min}
                    max={CAPTION_PLAN_LIMITS.maxCharsPerLine.max}
                    value={plan.maxCharsPerLine ?? ''}
                    placeholder="42"
                    disabled={busy}
                    onChange={(event) => setPlan((current) => ({
                      ...current,
                      maxCharsPerLine: event.target.value === '' ? undefined : Number(event.target.value),
                    }))}
                    className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-[11px] tabular-nums text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
                  />
                </Field>
              </div>
              <div className="flex-1">
                <Field label={t('Lines')}>
                  <input
                    type="number"
                    min={CAPTION_PLAN_LIMITS.maxLines.min}
                    max={CAPTION_PLAN_LIMITS.maxLines.max}
                    value={plan.maxLines ?? ''}
                    placeholder="2"
                    disabled={busy}
                    onChange={(event) => setPlan((current) => ({
                      ...current,
                      maxLines: event.target.value === '' ? undefined : Number(event.target.value),
                    }))}
                    className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-[11px] tabular-nums text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
                  />
                </Field>
              </div>
            </div>
            <CaptionCloseGapField
              value={plan.closeGapSec}
              onChange={(closeGapSec) => setPlan((current) => ({ ...current, closeGapSec }))}
              disabled={busy}
            />
            {/* Animation section (upstream CaptionTab): the preset gallery and
                the per-word highlight color, applied to generated captions.
                Disabled while a run is in flight, like the planning controls:
                run() keeps the selection it captured before its awaits, so a
                late change must not look like it affected the running job. */}
            <fieldset
              disabled={busy}
              className="m-0 flex min-w-0 flex-col gap-1.5 border-0 p-0 disabled:opacity-60"
              data-caption-animation
            >
              <span className="text-2xs uppercase tracking-wide text-text-muted">
                {t('Animation')}
              </span>
              <TitleAnimationGallery
                selection={captionAnimation}
                highlight={captionAnimation === 'off' ? undefined : captionHighlight}
                onSelect={setCaptionAnimation}
              />
              {titleTextAnimationUsesHighlight(captionAnimation === 'off' ? null : captionAnimation) && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-2xs uppercase tracking-wide text-text-muted">{t('Highlight')}</span>
                  <input
                    type="color"
                    value={captionHighlight.slice(0, 7)}
                    onChange={(event) => setCaptionHighlight(event.target.value)}
                    aria-label={t('Title highlight color')}
                    className="h-6 w-10 cursor-pointer rounded border border-surface-3 bg-surface-2"
                  />
                </div>
              )}
            </fieldset>
            {runProgress !== null && runProgress.ratio !== null && (
              <div className="flex items-center gap-2" data-transcribe-progress>
                <div className="h-1 min-w-0 flex-1 overflow-hidden rounded bg-surface-3">
                  <div
                    className="h-full rounded bg-accent transition-[width]"
                    style={{ width: `${Math.round(runProgress.ratio * 100)}%` }}
                  />
                </div>
                <span className="shrink-0 text-[10px] tabular-nums text-text-muted">
                  {`${Math.round(runProgress.ratio * 100)}%`}
                </span>
              </div>
            )}
            <div className="flex items-center gap-2">
              <button
                onClick={() => void run()}
                disabled={busy || sharedTranscriptionRunning || !activeId}
                data-transcribe-run
                className="flex flex-1 items-center justify-center gap-1.5 rounded bg-accent px-3 py-1.5 text-xs font-medium text-surface-0 transition hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                {busy && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
                {busy ? t('Transcribing…') : t('Generate captions')}
              </button>
              {busy && (
                <button
                  type="button"
                  onClick={cancelRun}
                  data-transcribe-cancel
                  className="shrink-0 rounded border border-surface-3 px-3 py-1.5 text-xs font-medium text-text-secondary hover:bg-surface-2"
                >
                  {t('Cancel')}
                </button>
              )}
            </div>
            {notice && (
              <p
                role="status"
                className={`rounded px-2 py-1.5 text-[10px] ${
                  notice.kind === 'ok'
                    ? 'border border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                    : 'border border-red-500/30 bg-red-500/10 text-red-400'
                }`}
              >
                {notice.message}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function PanelPlaceholder({ tab }: { tab: Exclude<PanelTab, 'media'> }) {  const t = useTranslation();
  const Icon = tab === 'captions' ? Subtitles : AudioLines;
  const title = t(tab === 'captions' ? 'Captions' : 'Audio');
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="panel-header flex items-center px-3 text-[11px] font-medium text-text-secondary">
        {title}
      </div>
      <div className="flex flex-1 flex-col items-center justify-center text-center">
        <Icon size={20} strokeWidth={1.5} className="mb-3 text-text-muted" />
        <p className="text-[11px] text-text-secondary">{title}</p>
      </div>
    </div>
  );
}

/**
 * Armed media swap banner (#500): names the clip waiting for a replacement
 * and how to leave the mode. The grid's tiles are the pick targets while
 * this is up.
 */
function ArmedSwapBanner() {
  const armedSwap = useMediaPanelStore((state) => state.armedSwap);
  const cancelMediaSwap = useMediaPanelStore((state) => state.cancelMediaSwap);
  const t = useTranslation();
  const project = useTimelineStore((s) => s.project);
  if (!armedSwap) return null;
  const clip = project.timeline.clips.find((candidate) => candidate.id === armedSwap.clipId);
  return (
    <div
      className="mb-2 flex items-center gap-2 border border-accent/50 bg-accent/10 px-2 py-1.5 text-[10px] text-accent"
      data-armed-swap-banner
    >
      <span className="min-w-0 flex-1 truncate">
        {t('Picking a replacement for')}{' '}
        <span className="font-semibold">{clip?.label || clip?.assetId || t('clip')}</span>{' '}
        {t('— click media to swap, Esc to cancel')}
      </span>
      <button
        type="button"
        onClick={cancelMediaSwap}
        className="shrink-0 rounded border border-accent/60 px-1.5 py-0.5 text-[9px] font-medium hover:bg-accent/20"
      >
        {t('Cancel')}
      </button>
    </div>
  );
}

function MediaCard({ item, fps }: { item: MediaAsset; fps: number }) {
  const t = useTranslation();
  const TypeIcon = item.type === 'video' ? Film : item.type === 'audio' ? Music2 : ImageIcon;
  const selectItem = useMediaPanelStore((state) => state.selectItem);
  const deleteSelection = useMediaPanelStore((state) => state.deleteSelection);
  const extractAudioSelection = useMediaPanelStore((state) => state.extractAudioSelection);
  const isSelected = useMediaPanelStore((state) => state.selection.selectedIds.includes(item.id));
  const selectedIds = useMediaPanelStore((state) => state.selection.selectedIds);
  const [menuOpen, setMenuOpen] = useState(false);
  const [moveMode, setMoveMode] = useState(false);
  const [extracting, setExtracting] = useState(false);
  // ─── AI description (#118 AI half, explicit only) ──────────────────────
  const [describing, setDescribing] = useState(false);
  const [describeError, setDescribeError] = useState('');
  const [visionLabel, setVisionLabel] = useState('');
  useEffect(() => {
    if (!menuOpen || visionLabel) return;
    void window.palmier.ai.getProviders().then((res) => {
      const list = res as Array<{ name?: string; hasKey?: boolean; model?: string }> | undefined;
      const usable = Array.isArray(list) ? list.find((p) => p.hasKey && p.model) : undefined;
      if (usable?.name && usable?.model) setVisionLabel(`${usable.name} / ${usable.model}`);
    }).catch(() => {});
  }, [menuOpen, visionLabel]);

  async function handleDescribe() {
    if (describing || item.type === 'audio') return;
    setDescribing(true);
    setDescribeError('');
    try {
      const res = await window.palmier.media.describe({
        assetId: item.id,
        assetPath: item.path,
        assetType: item.type,
        ...(item.thumbnailPath ? { thumbnailPath: item.thumbnailPath } : {}),
        ...(typeof item.width === 'number' ? { assetWidth: item.width } : {}),
        ...(typeof item.height === 'number' ? { assetHeight: item.height } : {}),
      }) as { success: boolean; description?: string; provider?: string; model?: string; error?: string };
      if (!res.success || typeof res.description !== 'string') {
        setDescribeError(res.error ?? t('Description failed.'));
        return;
      }
      controller.setAssetDescription(item.id, res.description);
      useProjectStore.getState().markDirty();
      setMenuOpen(false);
      useMediaPanelStore.getState().setNotice(
        res.provider && res.model
          ? t('Described with {provider} / {model} — billed to your key.', { provider: res.provider, model: res.model })
          : t('Description saved.'),
      );
    } catch (err) {
      setDescribeError(err instanceof Error ? err.message : String(err));
    } finally {
      setDescribing(false);
    }
  }

  // ─── Armed swap pick mode (#500) ────────────────────────────────────────────
  const armedSwap = useMediaPanelStore((state) => state.armedSwap);
  const completeArmedSwap = useMediaPanelStore((state) => state.completeArmedSwap);
  const controller = useTimelineStore((state) => state.controller);
  const swapVerdict = useMemo(
    () => (armedSwap ? controller.canSwapClipMedia(armedSwap.clipId, item.id) : null),
    [armedSwap, controller, item.id],
  );

  const project = useTimelineStore((state) => state.project);

  const selectedCount = useMediaPanelStore((state) => state.selection.selectedIds.length);
  const deleteLabel =
    isSelected && selectedCount > 1
      ? t('Delete {count} items', { count: selectedCount })
      : t('Delete');

  // ─── Move to folder (#156) ───────────────────────────────────────────────
  // One menu action = one controller call: moveAssetsToFolder owns the undo
  // granularity for the whole targeted set, the same way deleteSelection does.
  const folders = project.mediaFolders ?? [];
  const moveTargetIds = useMemo(() => {
    const ids = isSelected && selectedCount > 1 ? [...selectedIds] : [item.id];
    return ids.filter((id) => project.media.some((asset) => asset.id === id));
  }, [isSelected, selectedCount, selectedIds, item.id, project.media]);

  const targetsAllIn = (folderId: string | null): boolean =>
    moveTargetIds.every((id) => {
      const asset = project.media.find((candidate) => candidate.id === id);
      return asset !== undefined && (asset.folderId ?? null) === folderId;
    });

  function handleMove(folderId: string | null) {
    setMenuOpen(false);
    setMoveMode(false);
    try {
      const result = controller.moveAssetsToFolder(moveTargetIds, folderId);
      if (result.movedAssetIds.length === 0) return;
      useProjectStore.getState().markDirty();
      const destination =
        folderId === null
          ? t('the library root')
          : t('“{name}”', { name: folders.find((folder) => folder.id === folderId)?.name ?? '' });
      const count = result.movedAssetIds.length;
      useMediaPanelStore
        .getState()
        .setNotice(
          t(
            count === 1
              ? 'Moved {count} item to {destination}.'
              : 'Moved {count} items to {destination}.',
            { count, destination },
          ),
        );
    } catch (err) {
      useMediaPanelStore.getState().setNotice(err instanceof Error ? err.message : String(err));
    }
  }

  // Extraction acts on the whole selection when the right-clicked tile is part
  // of it, mirroring the delete targeting rule.
  const extractTargets = useMemo(() => {
    const ids = isSelected && selectedCount > 1 ? [...selectedIds] : [item.id];
    return ids
      .map((id) => project.media.find((asset) => asset.id === id))
      .filter((asset): asset is MediaAsset => Boolean(asset))
      .filter(canExtractAudio);
  }, [isSelected, selectedCount, selectedIds, item.id, project.media]);
  const extractLabel = extracting
    ? t('Extracting audio…')
    : extractTargets.length > 1
      ? t('Extract audio from {count} items', { count: extractTargets.length })
      : t('Extract audio');

  async function handleExtractAudio() {
    setMenuOpen(false);
    setExtracting(true);
    try {
      await extractAudioSelection(item.id);
    } finally {
      setExtracting(false);
    }
  }

  // ─── Proxies (R2) ─────────────────────────────────────────────────────────
  const isVideo = item.type === 'video';
  const hasProxy = Boolean(item.proxyPath);

  function handleGenerateProxy() {
    setMenuOpen(false);
    void window.palmier.media.generateProxy(item.id).then((res) => {
      if (res.success && (res as { started?: boolean }).started) {
        useMediaPanelStore.getState().setNotice(t('Proxy generation started — the badge appears when it is ready.'));
      } else if (!res.success && res.error) {
        useMediaPanelStore.getState().setNotice(res.error);
      }
    });
  }

  async function handleRemoveProxy() {
    setMenuOpen(false);
    await window.palmier.media.removeProxy(item.id);
    useMediaPanelStore.getState().setNotice(null);
  }

  return (
    <div
      draggable
      data-asset-id={item.id}
      id={mediaOptionId(item.id)}
      role="option"
      aria-selected={isSelected}
      aria-label={item.filename}
      onClick={(event) => {
        // While a swap is armed, a plain click picks this asset as the
        // replacement (refusals keep the arm and surface the reason);
        // modifier clicks keep their selection semantics.
        if (armedSwap && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
          completeArmedSwap(item.id);
          return;
        }
        selectItem(item.id, selectionModeFromModifiers(event));
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        // Right-clicking outside the selection retargets it, so the menu always
        // acts on what the user pointed at.
        if (!isSelected) selectItem(item.id, 'replacing');
        setMoveMode(false);
        setMenuOpen(true);
      }}
      onDragStart={(event) => {
        event.dataTransfer.setData(ASSET_DND_MIME, item.id);
        event.dataTransfer.effectAllowed = 'copy';
        setDraggingAsset({ id: item.id, type: item.type });
      }}
      onDragEnd={() => setDraggingAsset(null)}
      title={
        swapVerdict
          ? swapVerdict.ok
            ? t('Click to swap this media in — {filename}', { filename: item.filename })
            : t('Not eligible: {reason}', { reason: swapVerdict.reason })
          : t('Drag onto the timeline to add - {filename}', { filename: item.filename })
            + (item.startTimecode ? ` · TC ${item.startTimecode}` : '')
            + (item.aiDescription ? ` · ${item.aiDescription}` : '')
      }
      data-swap-eligible={armedSwap ? (swapVerdict?.ok ? 'yes' : 'no') : undefined}
      className={`group relative min-w-0 cursor-grab active:cursor-grabbing ${armedSwap && !swapVerdict?.ok ? 'opacity-40' : ''}`}
    >
      <div
        data-selected={isSelected}
        className={`relative aspect-video overflow-hidden rounded-md border border-black bg-surface-2 outline outline-1 outline-white/10 transition group-hover:outline-white/30 data-[selected=true]:outline-2 data-[selected=true]:outline-accent ${
          armedSwap && swapVerdict?.ok ? 'outline-dashed outline-accent/70' : ''
        }`}
      >
        {item.thumbnailPath ? (
          <img
            src={`file://${item.thumbnailPath}`}
            alt=""
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-text-muted">
            <TypeIcon size={19} strokeWidth={1.4} />
          </div>
        )}
        {item.duration > 0 && (
          <span className="absolute bottom-1 right-1 rounded-sm bg-black/75 px-1 py-0.5 font-mono text-[8px] text-white/85">
            {formatDuration(item.duration, fps)}
          </span>
        )}
        {item.proxyPath && (
          <span
            className="absolute top-1 left-1 rounded-sm bg-sky-500/80 px-1 py-0.5 text-[8px] font-semibold uppercase text-white"
            title={t('Proxy attached — exports use the original')}
            data-proxy-badge
          >
            PX
          </span>
        )}
      </div>
       <p
        data-selected={isSelected}
        className="mt-1 truncate px-0.5 text-[10px] text-text-secondary data-[selected=true]:text-text-primary"
        title={item.filename}
      >
        {item.filename}
      </p>
      {/* Free on-device labels (#118) — small, low-contrast, additive to search. */}
      <MediaTags asset={item} />

      {menuOpen && (
        <>
          {/* Click-away layer so the menu closes without a global listener. */}
          <div
            className="fixed inset-0 z-20"
            onClick={() => {
              setMenuOpen(false);
              setMoveMode(false);
            }}
          />
          <div
            role="menu"
            className="absolute left-1 top-1 z-30 min-w-28 rounded border border-white/15 bg-surface-2 py-0.5 shadow-lg"
          >
            {folders.length > 0 && !moveMode && (
              <button
                role="menuitem"
                onClick={() => setMoveMode(true)}
                className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
              >
                {t('Move to folder')}
              </button>
            )}
            {moveMode && (
              <>
                <p className="px-2 py-1 text-[9px] font-semibold uppercase tracking-wide text-text-muted">
                  {moveTargetIds.length > 1 ? t('Move {count} items to', { count: moveTargetIds.length }) : t('Move item to')}
                </p>
                <button
                  role="menuitem"
                  disabled={targetsAllIn(null)}
                  onClick={() => handleMove(null)}
                  className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10 disabled:cursor-default disabled:text-text-muted disabled:hover:bg-transparent"
                >
                  {t('Library root')}
                </button>
                {folders.map((folder) => (
                  <button
                    key={folder.id}
                    role="menuitem"
                    disabled={targetsAllIn(folder.id)}
                    onClick={() => handleMove(folder.id)}
                    className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10 disabled:cursor-default disabled:text-text-muted disabled:hover:bg-transparent"
                  >
                    {folder.name}
                  </button>
                ))}
              </>
            )}
            {canExtractAudio(item) && (
              <button
                role="menuitem"
                disabled={extracting}
                onClick={handleExtractAudio}
                className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10 disabled:text-text-muted"
              >
                {extractLabel}
              </button>
            )}
            {isVideo && !hasProxy && (
              <button
                role="menuitem"
                onClick={handleGenerateProxy}
                className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
              >
                {t('Generate proxy')}
              </button>
            )}
            {isVideo && hasProxy && (
              <button
                role="menuitem"
                onClick={handleRemoveProxy}
                className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
              >
                {t('Remove proxy (use original)')}
              </button>
            )}
            {item.type !== 'audio' && (
              <button
                role="menuitem"
                disabled={describing}
                onClick={() => void handleDescribe()}
                title={
                  visionLabel
                    ? t('Describe with {provider} — billed to your key (one vision request)', { provider: visionLabel })
                    : t('Describe with your AI provider — billed to your key (one vision request)')
                }
                className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10 disabled:text-text-muted"
              >
                {describing
                  ? t('Describing…')
                  : describeError
                    ? t('Retry description')
                    : item.aiDescription
                      ? t('Refresh description')
                      : t('Describe (AI)')}
              </button>
            )}
            {describeError && (
              <p role="alert" className="px-2 py-1 text-[9px] text-red-300">
                {describeError}
              </p>
            )}
            <button
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                deleteSelection(item.id);
              }}
              className="block w-full px-2 py-1 text-left text-[10px] text-red-300 hover:bg-white/10"
            >
              {deleteLabel}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function MediaTags({ asset }: { asset: MediaAsset }) {
  const tags = deriveTags(asset).slice(0, 4);
  if (tags.length === 0) return null;
  return (
    <p className="truncate px-0.5 font-mono text-[8px] uppercase tracking-wide text-text-muted" title={tags.join(' · ')}>
      {tags.join(' · ')}
    </p>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="mb-1 block text-[10px] uppercase tracking-wide text-text-secondary">
        {label}
      </label>
      {children}
    </div>
  );
}
