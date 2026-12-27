/**
 * Preload script — the narrow, context-isolated bridge between
 * the sandboxed renderer and the main process.
 *
 * Only explicitly listed IPC channels are exposed. The renderer
 * never gets access to Node, Electron internals, or the filesystem.
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { SilenceConfig } from '../shared/audio/silence-detector';
import type { MarkerSettings } from '../shared/editor/marker-settings';
import type { FcpxmlExportResult } from '../shared/fcpxml/exporter';
import type { TimecodeSyncRequest, TimecodeSyncPrepared, TimecodeSyncFinalized } from '../shared/editor/timecode-sync-ipc';
import type { ProjectSaveWitness, ProjectPathReportOptions, ProjectOpenBaseline, ProjectOpenPreparedResult, ProjectOpenCommitResult } from '../shared/types/project';

// ─── Type-safe API exposed to the renderer as `window.palmier` ───────────────

const api = {
  // ── Project ──────────────────────────────────────────────────────────────────
  project: {
    save: (projectJson: string, filePath?: string, witness?: ProjectSaveWitness | null) =>
      witness === undefined ? ipcRenderer.invoke('project:save', projectJson, filePath)
        : ipcRenderer.invoke('project:save', projectJson, filePath, witness),
    open: (baseline: ProjectOpenBaseline): Promise<ProjectOpenPreparedResult> =>
      ipcRenderer.invoke('project:open', baseline),
    commitOpen: (token: string): Promise<ProjectOpenCommitResult> =>
      ipcRenderer.invoke('project:commit-open', token),
    discardOpen: (token: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('project:discard-open', token),
    getRecent: () => ipcRenderer.invoke('project:get-recent'),
    /**
     * Report which .vproj this window holds (null for a project with no file).
     * The store owns the path and most transitions to a new one never reach a
     * main-owned channel; the session keeps it so a reloaded window can save to
     * the same file instead of asking for one over a project already on disk.
     */
    setSessionPath: (filePath: string | null, options?: ProjectPathReportOptions) =>
      options === undefined
        ? ipcRenderer.invoke('project:set-session-path', filePath)
        : ipcRenderer.invoke('project:set-session-path', filePath, options),
    autosave: (name: string, filePath: string | null, data: string, checkpointToken?: string) =>
      checkpointToken === undefined
        ? ipcRenderer.invoke('project:autosave', name, filePath, data)
        : ipcRenderer.invoke('project:autosave', name, filePath, data, checkpointToken),
    recoveryCheck: () => ipcRenderer.invoke('project:recovery-check'),
    /** Omit the id for this session's snapshot; pass one to handle an orphan. */
    recoveryClear: (recoveryId?: string, savedProjectData?: string, savedFilePath?: string | null) => (
      savedProjectData !== undefined
        ? ipcRenderer.invoke('project:recovery-clear', recoveryId, savedProjectData, savedFilePath)
        : recoveryId === undefined
          ? ipcRenderer.invoke('project:recovery-clear')
          : ipcRenderer.invoke('project:recovery-clear', recoveryId)
    ),
  },

  // ── Media ────────────────────────────────────────────────────────────────────
  media: {
    import: () => ipcRenderer.invoke('media:import'),
    importPaths: (filePaths: string[]) => ipcRenderer.invoke('media:import-paths', filePaths),
    getPathForFile: (file: File) => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return '';
      }
    },
    probe: (filePath: string) => ipcRenderer.invoke('media:probe', filePath),
    /** Which of these paths no longer exist on disk (offline media, R1). */
    checkOffline: (paths: string[]) => ipcRenderer.invoke('media:check-offline', paths),
    filmstrip: (filePath: string, count: number) =>
      ipcRenderer.invoke('media:filmstrip', filePath, count),
    /** Proxy generation (R2): background transcode + attach/detach. */
    generateProxy: (assetId: string) => ipcRenderer.invoke('media:generate-proxy', assetId),
    proxyStatus: () => ipcRenderer.invoke('media:proxy-status'),
    removeProxy: (assetId: string) => ipcRenderer.invoke('media:remove-proxy', assetId),
    getProxyMode: () => ipcRenderer.invoke('media:get-proxy-mode'),
    setProxyMode: (mode: 'auto' | 'off') => ipcRenderer.invoke('media:set-proxy-mode', mode),
    /** Hardware H.264 encoders this FFmpeg build exposes (R2). */
    hwEncoders: () => ipcRenderer.invoke('media:hw-encoders'),
    getPresets: () => ipcRenderer.invoke('export:get-presets'),
    setPresets: (presets: unknown[]) => ipcRenderer.invoke('export:set-presets', presets),
    chooseFolder: () => ipcRenderer.invoke('media:choose-folder'),
    /**
     * Offline-relink scan: match the given filenames (case-insensitive,
     * recursive) under folder; returns filename -> found path.
     */
    scanRelink: (filenames: string[], folder: string) =>
      ipcRenderer.invoke('media:scan-relink', filenames, folder),
    /**
     * FCPXML UI bridges (#154): open+parse+probe / save-dialog+write. The
     * write carries the exporter's omission report so the panel can tell the
     * user what the format could not carry instead of dropping the notes.
     */
    openFcpxml: () => ipcRenderer.invoke('media:fcpxml-open'),
    writeFcpxml: (report: Pick<FcpxmlExportResult, 'xml' | 'unsupported'>) =>
      ipcRenderer.invoke('media:fcpxml-write', {
        xml: report.xml,
        unsupported: report.unsupported,
      }),
    /**
     * Transcribe an audio/video file over the BYOK whisper-compatible
     * runtime and return caption cues (#39/#91); renderer materializes them.
     */
    transcribe: (payload: {
      path: string;
      language?: string;
      model?: string;
      /** Engine choice (#39): auto (local when ready) / local / custom / cloud. */
      engine?: 'auto' | 'local' | 'custom' | 'cloud';
      /** Caption planning controls (#91); narrowed again in main. */
      plan?: {
        maxWordsPerCue?: number;
        maxCharsPerLine?: number;
        maxLines?: number;
        pauseBreakSec?: number;
        closeGapSec?: number;
      };
      /**
       * Embedded audio-stream selection (#429): 0-based position among the
       * file's audio streams. Omit for the backend's default stream
       * selection; main validates the index against ffprobe.
       */
      trackIndex?: number;
    }) => ipcRenderer.invoke('media:transcribe', payload),
    /** Stop the window's in-flight local transcription run. */
    cancelTranscribe: () => ipcRenderer.invoke('media:transcribe-cancel'),
    /**
     * Embedded audio streams of one media file (#429), for the Captions
     * track picker: positional trackIndex plus codec/channels/language.
     */
    listAudioTracks: (filePath: string) =>
      ipcRenderer.invoke('media:list-audio-tracks', filePath),
    /** Custom STT server preference (#287): read + persist. */
    getTranscribeConfig: () => ipcRenderer.invoke('media:get-transcribe-config'),
    setTranscribeConfig: (patch: {
      baseUrl?: string;
      apiKey?: string;
      model?: string;
      engine?: 'auto' | 'local' | 'custom' | 'cloud';
      localModel?: string;
      localBinaryPath?: string;
    }) => ipcRenderer.invoke('media:set-transcribe-config', patch),
    /** Local/offline STT setup (#39): binary + model status, downloads. */
    getLocalSttStatus: () => ipcRenderer.invoke('media:get-local-stt-status'),
    downloadLocalModel: (modelId: string) =>
      ipcRenderer.invoke('media:download-local-model', modelId),
    downloadLocalBinary: () => ipcRenderer.invoke('media:download-local-binary'),
    cancelLocalDownload: () => ipcRenderer.invoke('media:cancel-local-download'),
    deleteLocalModel: (modelId: string) =>
      ipcRenderer.invoke('media:delete-local-model', modelId),
    /**
     * AI description (#118 AI half): explicit Describe only. Sends one
     * capped frame to the user's own vision provider; returns the sentence
     * for the renderer to store via setAssetDescription (one undo step).
     */
    describe: (payload: {
      assetId: string;
      assetPath: string;
      assetType: string;
      thumbnailPath?: string;
      assetWidth?: number;
      assetHeight?: number;
    }) => ipcRenderer.invoke('media:describe', payload),
    /**
     * Extract a video's audio into a standalone library asset (upstream PR
     * #562). The optional window bakes a source range in (timeline clip entry).
     */
    extractAudio: (
      sourcePath: string,
      window?: { startSec: number; endSec: number },
    ) => ipcRenderer.invoke('media:extract-audio', sourcePath, window),
    /**
     * LUT picker (upstream #157 LUTs): .cube file dialog with boundary
     * validation; resolves with the clip-ready ref on success.
     */
    chooseLut: () => ipcRenderer.invoke('lut:choose'),
    /** Validate a clip's stored LUT path for the missing-file diagnostic. */
    validateLut: (lutPath: string) => ipcRenderer.invoke('lut:validate', lutPath),
    thumbnail: (filePath: string, outputDir: string, timestamp?: number) =>
      ipcRenderer.invoke('media:thumbnail', filePath, outputDir, timestamp),
    // `config` overrides the saved silence controls for this call only; omit it
    // to use them as-is (upstream PR #426).
    detectSilence: (filePath: string, config?: Partial<SilenceConfig>) =>
      ipcRenderer.invoke('audio:detect-silence', filePath, config),
    getSilenceSettings: () => ipcRenderer.invoke('audio:get-silence-settings'),
    setSilenceSettings: (update: Partial<SilenceConfig>) =>
      ipcRenderer.invoke('audio:set-silence-settings', update),
    waveform: (filePath: string, buckets: number) =>
      ipcRenderer.invoke('audio:waveform', filePath, buckets),
    /** Peak/mean volume analysis for normalization (R5). */
    volumeAnalysis: (filePath: string) =>
      ipcRenderer.invoke('audio:volume-analysis', filePath),
  },

  // ── System ───────────────────────────────────────────────────────────────────
  system: {
    getAppInfo: () => ipcRenderer.invoke('system:app-info'),
    gpuInit: () => ipcRenderer.invoke('system:gpu-init'),
    checkFfmpeg: () => ipcRenderer.invoke('system:check-ffmpeg'),
    encrypt: (plaintext: string) => ipcRenderer.invoke('system:encrypt', plaintext),
    decrypt: (encrypted: string) => ipcRenderer.invoke('system:decrypt', encrypted),
  },

  // ── Editor Commands (Phase 2+) ──────────────────────────────────────────────
  editor: {
    execute: (commandName: string, args: Record<string, unknown>) =>
      ipcRenderer.invoke('editor:execute', commandName, args),
    // `entryId` is the main history entry the window is showing; main refuses
    // if its own top is no longer that entry.
    undo: (entryId?: number) => ipcRenderer.invoke('editor:undo', entryId),
    redo: (entryId?: number) => ipcRenderer.invoke('editor:redo', entryId),
    getState: () => ipcRenderer.invoke('editor:get-state'),
    prepareTimecodeSync: (request: TimecodeSyncRequest): Promise<TimecodeSyncPrepared> =>
      ipcRenderer.invoke('editor:prepare-timecode-sync', request),
    finalizeTimecodeSync: (ticket: string): Promise<TimecodeSyncFinalized> =>
      ipcRenderer.invoke('editor:finalize-timecode-sync', ticket),
    cancelTimecodeSync: (): Promise<{ cancelled: boolean }> =>
      ipcRenderer.invoke('editor:cancel-timecode-sync'),
    // Index Transcript mode's primary rows: grouped phrases from the
    // remembered transcript session (empty with a reason when none/
    // stale). Read-only; see shared/captions/transcript-document.ts.
    getTranscriptDocument: () => ipcRenderer.invoke('editor:get-transcript-document'),
    syncState: (projectJson: string, filePath?: string | null, history?: unknown, documentSwitch?: true) =>
      documentSwitch === undefined
        ? ipcRenderer.invoke('editor:sync-from-renderer', projectJson, filePath, history)
        : ipcRenderer.invoke('editor:sync-from-renderer', projectJson, filePath, history, documentSwitch),
    // The window's undo/redo stacks as identity, so the session can order them
    // against its own history (upstream #331, phase 2a).
    reportHistory: (registration: unknown) =>
      ipcRenderer.invoke('editor:report-history', registration),
  },

  // ── Timeline markers (upstream PR #560: rippleTimelineMarkers preference) ──
  markers: {
    getMarkerSettings: () => ipcRenderer.invoke('markers:get-marker-settings'),
    setMarkerSettings: (update: Partial<MarkerSettings>) =>
      ipcRenderer.invoke('markers:set-marker-settings', update),
  },

  // ── Named color-grade presets (app-wide, not session state) ──
  gradePresets: {
    list: () => ipcRenderer.invoke('grade-presets:list'),
    get: (id: string) => ipcRenderer.invoke('grade-presets:get', id),
    save: (label: string, grade: unknown, shot?: unknown) =>
      ipcRenderer.invoke('grade-presets:save', label, grade, shot),
    rename: (id: string, label: string) => ipcRenderer.invoke('grade-presets:rename', id, label),
    remove: (id: string) => ipcRenderer.invoke('grade-presets:remove', id),
  },

  // ── AI / MCP (Phase 5+) ─────────────────────────────────────────────────────
  ai: {
    chat: (messages: unknown[], provider: string) =>
      ipcRenderer.invoke('ai:chat', messages, provider),
    /** Stop the turn in progress (#58). Resolves whether there was one. */
    cancel: (): Promise<{ cancelled: boolean }> => ipcRenderer.invoke('ai:cancel'),
    /** Clear this window's authoritative conversation, cancelling a busy turn first. */
    clearHistory: (): Promise<{ success: true; cancelled: boolean }> =>
      ipcRenderer.invoke('ai:clear-history'),
    /**
     * Session hand-off for a detached chat (#286): the structured history
     * plus the current plan checklist. Narrowed in the renderer before use.
     */
    getSession: (): Promise<{ history: unknown[]; plan: unknown }> =>
      ipcRenderer.invoke('ai:get-session'),
    setApiKey: (provider: string, key: string) =>
      ipcRenderer.invoke('ai:set-key', provider, key),
    /** Persist a provider's base URL and model (#17, #140). Validated in main. */
    setProviderConfig: (
      provider: string,
      config: { kind: string; baseUrl?: string; model: string; binaryPath?: string },
    ) => ipcRenderer.invoke('ai:set-provider-config', provider, config),
    getProviders: () => ipcRenderer.invoke('ai:get-providers'),
    /** Codex CLI availability probe for the settings UI (#142). No credentials involved. */
    getCodexStatus: () => ipcRenderer.invoke('ai:codex-status'),
    /**
     * Loopback MCP endpoint for external clients (Claude Desktop, Cursor, …):
     * read the current status/config, or enable/disable the listener.
     */
    getMcpConfig: () => ipcRenderer.invoke('mcp:get-config'),
    setMcpEnabled: (enabled: boolean) => ipcRenderer.invoke('mcp:set-enabled', enabled),
    /**
     * Agent skills (Track 2, L7): list discovered skills with their
     * enablement, or flip one skill. Bodies never cross this bridge except
     * through the explicit `load_skill` tool call.
     */
    getSkills: () => ipcRenderer.invoke('skills:get-state'),
    setSkillEnabled: (name: string, enabled: boolean) =>
      ipcRenderer.invoke('skills:set-enabled', name, enabled),
  },

  // ── Preview (Phase 3+) ──────────────────────────────────────────────────────
  preview: {
    /**
     * `titles` carries renderer-rasterized title-clip RGBA (title clips
     * have no decodable media asset, so only the renderer's canvas/font
     * engine can produce their pixels; the main-process compositor treats
     * each as an ordinary layer once it has them).
     */
    compositeFrame: (
      frameIndex: number,
      titles?: Array<{ clipId: string; width: number; height: number; x: number; y: number; rgba: Uint8ClampedArray }>,
    ) => ipcRenderer.invoke('preview:composite-frame', frameIndex, titles),
    prefetch: (frames: number[]) =>
      ipcRenderer.invoke('preview:prefetch', frames),
    /**
     * Bounded RGBA thumbnail of the composited frame (upstream #552 marker
     * index). Raw pixels, already downscaled in main. `titles` carries the
     * renderer-rasterized title layers for this frame, same as compositeFrame.
     */
    thumbnail: (
      frameIndex: number,
      targetHeight = 36,
      titles?: Array<{ clipId: string; width: number; height: number; x: number; y: number; rgba: Uint8ClampedArray }>,
    ) => ipcRenderer.invoke('preview:thumbnail', frameIndex, targetHeight, titles),
  },

  // ── Export (Phase 4+) ───────────────────────────────────────────────────────
  export: {
    start: (options: Record<string, unknown>) =>
      ipcRenderer.invoke('export:start', options),
    cancel: () => ipcRenderer.invoke('export:cancel'),
    /** Show a finished export in Explorer (R2 delivery polish). */
    reveal: (outputPath: string) => ipcRenderer.invoke('export:reveal', outputPath),
    /** Recent export history for the delivery panel (R2). */
    getHistory: () => ipcRenderer.invoke('export:history'),
    /**
     * Persist renderer-baked advanced title layers (#525/#529) to a per-export
     * temp directory; returns { dir, paths } for export.start + cleanup.
     */
    bakeTitles: (files: Array<{ clipId: string; bytes: ArrayBuffer }>) =>
      ipcRenderer.invoke('export:bake-titles', { files }),
    /** Remove a completed bake temp dir whose export was cancelled pre-start. */
    discardBaked: (dir: string) =>
      ipcRenderer.invoke('export:discard-baked', { dir }),
  },

  // ── Generation (BYOK media providers, upstream PR #406 family) ─────────────
  generation: {
    /** Providers with configured state and per-type model catalogs. */
    providers: () => ipcRenderer.invoke('generation:providers'),
    setKey: (providerId: string, key: string) =>
      ipcRenderer.invoke('generation:set-key', providerId, key),
    models: (providerId: string, type: 'image' | 'video' | 'audio') =>
      ipcRenderer.invoke('generation:models', providerId, type),
    /** Fire-and-forget: resolves with the request id; result lands on generation:complete. */
    start: (request: Record<string, unknown>) =>
      ipcRenderer.invoke('generation:start', request),
    cancel: (requestId: string) => ipcRenderer.invoke('generation:cancel', requestId),
  },

  // Detached panels (upstream #286): the narrowed channels above are invoked,
  // the changed event below is subscribed through `on`.
  panels: {
    /** Open the panel in its own window; focuses it when already open. */
    detach: (panel: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('panels:detach', panel),
    /** Close the panel's window, returning it to the workspace. */
    attach: (panel: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('panels:attach', panel),
    /** Panels currently living in their own window. */
    listDetached: (): Promise<string[]> => ipcRenderer.invoke('panels:list-detached'),
  },

  // Media-library selection sync (PR #491 follow-up): the selection is
  // renderer-local view state, so windows report it here and adopt the
  // session broadcast below through on().
  mediaSelection: {
    set: (ids: string[]) => ipcRenderer.invoke('media:set-selection', ids),
    get: (): Promise<string[]> => ipcRenderer.invoke('media:get-selection'),
  },


  // ── Event subscriptions (main → renderer) ───────────────────────────────────
  on: (channel: string, callback: (...args: unknown[]) => void) => {
    const allowed = [
      'project:changed',
      'media:import-progress',
      'editor:state-changed',
      'editor:apply-from-main',
      'preview:frame',
      'export:progress',
      'export:complete',
      'export:error',
      'export:warning',
      'ai:stream-token',
      'ai:stream-end',
      'ai:tool-call',
      'ai:tool-result',
      'ai:plan',
      'generation:progress',
      'generation:complete',
      'transcribe:progress',
      'local-stt:progress',
      'panels:detached-changed',
      'media:selection-changed',
    ];
    if (!allowed.includes(channel)) {
      console.warn(`[preload] Blocked subscription to unknown channel: ${channel}`);
      return () => {};
    }
    const handler = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => callback(...args);
    ipcRenderer.on(channel, handler);
    // Return unsubscribe function
    return () => ipcRenderer.removeListener(channel, handler);
  },
};

// Expose as window.palmier
contextBridge.exposeInMainWorld('palmier', api);

// ─── Type declaration for the renderer ───────────────────────────────────────
export type PalmierAPI = typeof api;

