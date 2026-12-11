/**
 * GeneratePanel - launch a media generation from the library (PR #406
 * family), docked under the media grid (upstream PR #559). Type, prompt,
 * reference image, provider/model, duration; progress streams from
 * generation:progress and a settled run is probed into the library like
 * any other import. The panel is a flat strip in the media column flow —
 * the grid above it stays visible and scrollable — with a top divider
 * drag handle (the workspace Divider pattern) that resizes it.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { nanoid } from 'nanoid';
import type { MediaProbeResult } from '../../main/ipc/media';
import type { GenerationModelCapabilities } from '../../main/generation/types';
import type { MediaAsset } from '../../shared/types/project';
import { secondsToProjectFrames } from '../../shared/media/source-time';
import { useTimelineStore } from '../store/timeline';

type GenType = 'image' | 'video' | 'audio';

interface ProviderInfo {
  id: string;
  name: string;
  supportedTypes: GenType[];
  configured: boolean;
  cancellationSupport?: 'remote' | 'local-only';
  models: Record<GenType, string[]>;
  modelCapabilities?: Record<string, GenerationModelCapabilities>;
}

const TYPE_LABELS: Record<GenType, string> = {
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
};

export interface ModelGroup {
  /** Optgroup heading; empty when the picker stays a flat list. */
  label: string;
  models: string[];
}

/**
 * Group one type's model ids by the input capability their provider
 * documents, for the model picker.
 *
 * An absent entry is unknown, never assumed to be text-only: providers
 * without metadata (older adapters, fakes) keep the existing flat list, and a
 * declaration that omits `input` is grouped as Other. Order is preserved
 * inside a group and groups follow first occurrence, so the catalog head
 * stays the default selection.
 */
export function groupModelsByCapability(
  models: string[],
  capabilities: Record<string, GenerationModelCapabilities> | undefined,
): ModelGroup[] {
  if (!capabilities || !models.some((model) => capabilities[model])) {
    return [{ label: '', models }];
  }
  const groups = new Map<string, string[]>();
  for (const model of models) {
    const declared = capabilities[model];
    const label = declared ? inputCapabilityLabel(declared) : 'Other';
    const group = groups.get(label) ?? [];
    group.push(model);
    groups.set(label, group);
  }
  return [...groups].map(([label, grouped]) => ({ label, models: grouped }));
}

function inputCapabilityLabel(capabilities: GenerationModelCapabilities): string {
  // Omitted input is unpublished information, not an implied text-only model.
  if (!capabilities.input) return 'Other';
  const extraInputs = capabilities.input.filter((input) => input !== 'text');
  return extraInputs.length === 0 ? 'Text only' : `Text + ${extraInputs.join(' + ')}`;
}

/** Complete a successful provider result into the same frame-valued model as ordinary imports. */
export function generatedMediaAssetFromProbe(
  probe: MediaProbeResult,
  generatedBy: NonNullable<MediaAsset['generatedBy']>,
  projectFps: number,
): MediaAsset {
  return {
    id: nanoid(),
    ...probe,
    duration: Math.max(0, secondsToProjectFrames(probe.duration, projectFps)),
    addedAt: new Date().toISOString(),
    generatedBy: {
      provider: generatedBy.provider,
      model: generatedBy.model,
      ...(typeof generatedBy.costCredits === 'number' && Number.isFinite(generatedBy.costCredits)
        ? { costCredits: generatedBy.costCredits }
        : {}),
      ...(typeof generatedBy.referenceImagePath === 'string' && generatedBy.referenceImagePath.trim().length > 0
        ? { referenceImagePath: generatedBy.referenceImagePath }
        : {}),
    },
  };
}

/**
 * Library assets offered as a generation reference, in library order. Only an
 * image can be one, and the source path is what the provider receives — the
 * same file the asset was imported from.
 */
export function referenceImageChoices(assets: MediaAsset[]): MediaAsset[] {
  return assets.filter((asset) => asset.type === 'image');
}

/**
 * The `generation:start` payload for the panel's current state. A reference is
 * only sent for image generation (the video/audio models read no image input),
 * and an unselected reference is omitted entirely, so a text-to-image run sends
 * exactly what it sent before the field existed.
 */
export function generationStartRequest(state: {
  type: GenType;
  prompt: string;
  providerId: string;
  modelId: string;
  durationSeconds: number;
  referenceImagePath: string;
}): Record<string, unknown> {
  const reference = state.type === 'image' ? state.referenceImagePath : '';
  return {
    type: state.type,
    prompt: state.prompt,
    provider: state.providerId || undefined,
    extra: { model: state.modelId || undefined },
    ...(state.type !== 'image' ? { durationSeconds: state.durationSeconds } : {}),
    ...(reference ? { referenceImagePath: reference } : {}),
  };
}

/** Docked generation panel height bounds (upstream PR #559's resize handle). */
export const GENERATE_PANEL_DEFAULT_HEIGHT = 320;
export const GENERATE_PANEL_MIN_HEIGHT = 160;
const GENERATE_PANEL_FALLBACK_MAX_HEIGHT = 480;
const GENERATE_PANEL_MAX_FRACTION = 0.7;

/**
 * Clamp a docked panel height: never below the minimum, and never above
 * 70% of its container (or a fixed fallback when the container height is
 * unknown) so the media grid above the panel always stays visible —
 * upstream PR #559's docking invariant. Non-finite values fall back to
 * the default height.
 */
/** Upper height bound for a container height (see clampGeneratePanelHeight). */
export function generatePanelMaxHeight(containerHeight = 0): number {
  return containerHeight > 0
    ? Math.max(GENERATE_PANEL_MIN_HEIGHT, Math.floor(containerHeight * GENERATE_PANEL_MAX_FRACTION))
    : GENERATE_PANEL_FALLBACK_MAX_HEIGHT;
}

export function clampGeneratePanelHeight(value: number, containerHeight = 0): number {
  if (!Number.isFinite(value)) return GENERATE_PANEL_DEFAULT_HEIGHT;
  return Math.min(
    generatePanelMaxHeight(containerHeight),
    Math.max(GENERATE_PANEL_MIN_HEIGHT, Math.round(value)),
  );
}

/** Arrow-key step for the resize separator (Shift = large step). */
export const GENERATE_PANEL_KEY_STEP = 16;
export const GENERATE_PANEL_KEY_STEP_LARGE = 64;

/**
 * Next requested height for a separator key press, through the same
 * clamp as dragging. ArrowUp grows the bottom-docked panel, ArrowDown
 * shrinks it; Home/End jump to the bounds. Returns null for keys the
 * separator does not handle (the view then leaves the event alone).
 * `currentHeight` is the effective (already clamped) height, so a key
 * press never starts from an out-of-bounds requested value.
 */
export function generatePanelHeightForKey(
  key: string,
  shiftKey: boolean,
  currentHeight: number,
  containerHeight = 0,
): number | null {
  const step = shiftKey ? GENERATE_PANEL_KEY_STEP_LARGE : GENERATE_PANEL_KEY_STEP;
  switch (key) {
    case 'ArrowUp':
      return clampGeneratePanelHeight(currentHeight + step, containerHeight);
    case 'ArrowDown':
      return clampGeneratePanelHeight(currentHeight - step, containerHeight);
    case 'Home':
      return GENERATE_PANEL_MIN_HEIGHT;
    case 'End':
      return generatePanelMaxHeight(containerHeight);
    default:
      return null;
  }
}

/**
 * Fetch the providers usable for `type` (configured rows only — an
 * unconfigured row cannot produce output). Returns null when the IPC
 * call fails so a refresh keeps the previously loaded list instead of
 * blanking a working panel on a transient error.
 */
export async function fetchUsableProviders(type: GenType): Promise<ProviderInfo[] | null> {
  try {
    const res = await window.palmier.generation.providers() as {
      success: boolean;
      providers?: ProviderInfo[];
    };
    return (res.providers ?? []).filter(
      (p) => p.configured && p.supportedTypes.includes(type),
    );
  } catch {
    return null;
  }
}

/**
 * Generation form + in-flight state, owned by MediaBin above its tab
 * switch. Switching media tabs unmounts the panel view; keeping this
 * state (and the submit/cancel closures) in the always-mounted parent
 * means a remounted panel restores the draft, progress and cancel
 * control, and a completing submit closes the one logical panel instead
 * of a replacement instance.
 */
export interface GeneratePanelController {
  providers: ProviderInfo[];
  type: GenType;
  onTypeChange: (next: GenType) => void;
  prompt: string;
  onPromptChange: (value: string) => void;
  referenceId: string;
  onReferenceChange: (value: string) => void;
  referenceChoices: MediaAsset[];
  providerId: string;
  onProviderChange: (value: string) => void;
  modelId: string;
  onModelChange: (value: string) => void;
  modelGroups: ModelGroup[];
  selectedCapabilities: GenerationModelCapabilities | undefined;
  durationSeconds: number;
  onDurationChange: (value: number) => void;
  running: boolean;
  progressPercent: number;
  progressMessage: string;
  error: string;
  canSubmit: boolean;
  remoteCancellationUnavailable: boolean;
  /** Requested (unclamped) panel height; the view clamps it to its container. */
  requestedHeight: number;
  onRequestedHeightChange: (value: number) => void;
  onSubmit: () => Promise<void>;
  onCancel: () => Promise<void>;
}

export function useGeneratePanel({
  open,
  projectFps,
  onClose,
  onImported,
}: {
  /** Panel visibility: reopening the panel refetches the provider list. */
  open: boolean;
  projectFps: number;
  onClose: () => void;
  /** Called with the completed, provenance-bearing library asset. */
  onImported: (asset: MediaAsset) => void;
}): GeneratePanelController {
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [type, setType] = useState<GenType>('image');
  const [prompt, setPrompt] = useState('');
  const [referenceId, setReferenceId] = useState('');
  const [providerId, setProviderId] = useState('');
  const [modelId, setModelId] = useState('');
  const [durationSeconds, setDurationSeconds] = useState(5);
  const [running, setRunning] = useState(false);
  const [requestId, setRequestId] = useState('');
  const cancelWaiters = useRef(new Map<string, () => void>());
  const [progressPercent, setProgressPercent] = useState(0);
  const [progressMessage, setProgressMessage] = useState('');
  const [error, setError] = useState('');
  const [requestedHeight, setRequestedHeight] = useState(GENERATE_PANEL_DEFAULT_HEIGHT);

  // Reference candidates come from the library: an image already in the bin is
  // the one picture the user can point a generation at without a file dialog.
  const media = useTimelineStore((state) => state.project.media);
  const referenceChoices = useMemo(() => referenceImageChoices(media), [media]);
  const referencePath = referenceChoices.find((asset) => asset.id === referenceId)?.path ?? '';

  // Configured providers only — an unconfigured row cannot produce output.
  // Refetched on every panel open: MediaBin (and this hook) mount at app
  // start, so a key first saved in Settings afterwards would otherwise
  // leave the panel showing "No configured providers" until a type change
  // (Settings refreshes only its own list after a save). Opening the
  // panel is the refresh trigger; the retained draft/run state is untouched.
  useEffect(() => {
    if (!open) return;
    void fetchUsableProviders(type).then((usable) => {
      if (usable !== null) setProviders(usable);
      setLoaded(true);
    });
  }, [open, type]);

  // Default the provider whenever the usable list changes shape.
  useEffect(() => {
    if (!providers.some((p) => p.id === providerId)) setProviderId(providers[0]?.id ?? '');
  }, [providers, providerId]);

  // Reset the model when provider/type changes; default to catalog head.
  useEffect(() => {
    const provider = providers.find((p) => p.id === providerId);
    const models = provider?.models[type] ?? [];
    if (!models.includes(modelId)) setModelId(models[0] ?? '');
  }, [providerId, type, providers, modelId]);

  // Live progress for the in-flight request.
  useEffect(() => {
    if (!requestId) return;
    const unsub = window.palmier.on('generation:progress', (data: unknown) => {
      const p = data as { id?: string; percent?: number; message?: string };
      if (p.id !== requestId) return;
      setProgressPercent(p.percent ?? 0);
      if (p.message) setProgressMessage(p.message);
    });
    return unsub;
  }, [requestId]);

  const submit = useCallback(async () => {
    setError('');
    setRunning(true);
    setProgressPercent(0);
    setProgressMessage('Submitting…');

    const started = await window.palmier.generation.start(generationStartRequest({
      type,
      prompt,
      providerId,
      modelId,
      durationSeconds,
      referenceImagePath: referencePath,
    })) as { success: boolean; id?: string; error?: string };

    if (!started.success || !started.id) {
      setRunning(false);
      setProgressMessage('');
      setError(started.error ?? 'Generation failed to start.');
      return;
    }
    const startedId = started.id;
    setRequestId(startedId);

    const result = await new Promise<{
      outputPath?: string;
      costCredits?: number;
      error?: string;
      cancelled?: boolean;
    }>((resolve) => {
      let settled = false;
      let unsubProgress = () => {};
      let unsubComplete = () => {};
      const finish = (value: {
        outputPath?: string;
        costCredits?: number;
        error?: string;
        cancelled?: boolean;
      }) => {
        if (settled) return;
        settled = true;
        unsubProgress();
        unsubComplete();
        cancelWaiters.current.delete(startedId);
        resolve(value);
      };

      // A timeout is a terminal local failure, not a late provider result.
      unsubProgress = window.palmier.on('generation:progress', (data: unknown) => {
        const p = data as { id?: string; status?: string; message?: string };
        if (p.id !== startedId || p.status !== 'failed') return;
        finish({ error: p.message ?? 'Generation timed out.' });
      });
      unsubComplete = window.palmier.on('generation:complete', (data: unknown) => {
        const r = data as {
          id?: string;
          outputPath?: string;
          costCredits?: number;
          error?: string;
        };
        if (r.id !== startedId) return;
        finish(r);
      });
      cancelWaiters.current.set(startedId, () => finish({ cancelled: true }));
    });

    setRunning(false);
    setRequestId('');
    setProgressMessage('');

    if (result.cancelled) return;

    if (!result.outputPath) {
      setError(result.error ?? 'Generation produced no output.');
      return;
    }

    const probed = await window.palmier.media.probe(result.outputPath) as {
      success: boolean; info?: MediaProbeResult; error?: string;
    };
    if (!probed.success || !probed.info) {
      setError(probed.error ?? 'Generated file could not be read.');
      return;
    }
    onImported(generatedMediaAssetFromProbe(probed.info, {
      provider: providerId,
      model: modelId,
      costCredits: result.costCredits,
      referenceImagePath: referencePath,
    }, projectFps));
    onClose();
  }, [type, prompt, providerId, modelId, durationSeconds, referencePath, projectFps, onImported, onClose]);

  const cancel = useCallback(async () => {
    if (!requestId) return;
    // The panel stops waiting immediately. The main process independently
    // suppresses any late completion, so neither path can probe/import it.
    cancelWaiters.current.get(requestId)?.();

    const provider = providers.find((p) => p.id === providerId);
    try {
      const response = await window.palmier.generation.cancel(requestId) as {
        success: boolean;
        remoteCancellation?: 'confirmed' | 'unsupported' | 'pending' | 'failed' | 'not-found';
        error?: string;
      };
      if (!response.success) {
        setError(response.error ?? 'Generation cancellation failed.');
      } else if (response.remoteCancellation === 'unsupported') {
        setError(
          `Stopped waiting, but ${provider?.name ?? 'The provider'} has no remote cancel API. `
          + 'Its job may continue and incur provider charges.',
        );
      } else if (response.remoteCancellation === 'failed') {
        setError(
          `Stopped waiting, but remote cancellation was not confirmed${response.error ? `: ${response.error}` : '.'}`,
        );
      } else if (response.remoteCancellation === 'pending') {
        setError('Stopped waiting. Remote cancellation is pending the provider job id.');
      }
    } catch {
      setError('Stopped waiting, but the provider could not be contacted to cancel remotely.');
    }
  }, [providerId, providers, requestId]);

  const remoteCancellationUnavailable = providers.find((p) => p.id === providerId)
    ?.cancellationSupport === 'local-only';

  const canSubmit = loaded
    && !running
    && prompt.trim().length > 0
    && Boolean(providerId)
    && Boolean(modelId);

  const selectedProvider = providers.find((p) => p.id === providerId);
  const modelGroups = groupModelsByCapability(
    selectedProvider?.models[type] ?? [],
    selectedProvider?.modelCapabilities,
  );
  const selectedCapabilities = selectedProvider?.modelCapabilities?.[modelId];

  const onTypeChange = (next: GenType) => {
    setType(next);
    // Only image models read a reference, so leaving the type drops the
    // selection rather than carrying it invisibly.
    if (next !== 'image') setReferenceId('');
  };

  return {
    providers,
    type,
    onTypeChange,
    prompt,
    onPromptChange: setPrompt,
    referenceId,
    onReferenceChange: setReferenceId,
    referenceChoices,
    providerId,
    onProviderChange: setProviderId,
    modelId,
    onModelChange: setModelId,
    modelGroups,
    selectedCapabilities,
    durationSeconds,
    onDurationChange: setDurationSeconds,
    running,
    progressPercent,
    progressMessage,
    error,
    canSubmit,
    remoteCancellationUnavailable,
    requestedHeight,
    onRequestedHeightChange: setRequestedHeight,
    onSubmit: submit,
    onCancel: cancel,
  };
}

export function GeneratePanel({
  generation,
  onClose,
}: {
  generation: GeneratePanelController;
  onClose: () => void;
}) {
  const {
    providers,
    type,
    onTypeChange,
    prompt,
    onPromptChange,
    referenceId,
    onReferenceChange,
    referenceChoices,
    providerId,
    onProviderChange,
    modelId,
    onModelChange,
    modelGroups,
    selectedCapabilities,
    durationSeconds,
    onDurationChange,
    running,
    progressPercent,
    progressMessage,
    error,
    canSubmit,
    remoteCancellationUnavailable,
    requestedHeight,
    onRequestedHeightChange,
    onSubmit,
    onCancel,
  } = generation;
  const panelRef = useRef<HTMLElement>(null);
  const panelDragRef = useRef<{ startY: number; startHeight: number } | null>(null);
  const [containerHeight, setContainerHeight] = useState(0);

  // Track the media column height (the MediaGrid ResizeObserver pattern)
  // so the effective panel height is clamped on open, on reset and on
  // container resize — not only while dragging — leaving the grid above
  // its share at small window heights.
  useEffect(() => {
    const container = panelRef.current?.parentElement;
    if (!container) return;
    setContainerHeight(container.clientHeight);
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) setContainerHeight(entry.contentRect.height);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  const effectivePanelHeight = clampGeneratePanelHeight(requestedHeight, containerHeight);

  return (
    <section
      ref={panelRef}
      data-generate-panel
      aria-labelledby="generate-title"
      className="relative flex shrink-0 flex-col border-t border-white/10 bg-surface-1"
      style={{ height: effectivePanelHeight }}
    >
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize generation panel"
        aria-valuemin={GENERATE_PANEL_MIN_HEIGHT}
        aria-valuemax={generatePanelMaxHeight(containerHeight)}
        aria-valuenow={effectivePanelHeight}
        aria-valuetext={`${effectivePanelHeight} pixels`}
        tabIndex={0}
        data-generate-resize-handle
        className="h-[5px] shrink-0 cursor-row-resize rounded bg-transparent transition-colors hover:bg-white/15 focus-visible:bg-white/15 focus-visible:outline-none"
        onDoubleClick={() => onRequestedHeightChange(GENERATE_PANEL_DEFAULT_HEIGHT)}
        onKeyDown={(event) => {
          const next = generatePanelHeightForKey(
            event.key, event.shiftKey, effectivePanelHeight, containerHeight,
          );
          if (next === null) return;
          event.preventDefault();
          // The global shortcut listener does not check defaultPrevented, so a
          // handled resize key must not also run a timeline shortcut (Home
          // jumps the playhead to 0). Unhandled keys keep propagating.
          event.stopPropagation();
          onRequestedHeightChange(next);
        }}
        onPointerDown={(event) => {
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          panelDragRef.current = { startY: event.clientY, startHeight: effectivePanelHeight };
        }}
        onPointerMove={(event) => {
          const drag = panelDragRef.current;
          if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          onRequestedHeightChange(clampGeneratePanelHeight(drag.startHeight + (drag.startY - event.clientY), containerHeight));
        }}
        onPointerUp={() => {
          panelDragRef.current = null;
        }}
        onPointerCancel={() => {
          panelDragRef.current = null;
        }}
      />
        <div className="panel-header flex items-center justify-between px-3">
          <h2 id="generate-title" className="text-[11px] font-medium text-text-primary">
            AI Generate
          </h2>
          <button onClick={onClose} aria-label="Close" className="rounded p-0.5 text-text-muted hover:bg-white/10 hover:text-text-primary">
            <X size={14} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
          <Field label="Type">
            <div className="flex gap-1.5">
              {(Object.keys(TYPE_LABELS) as GenType[]).map((t) => (
                <button
                  key={t}
                  disabled={running}
                  onClick={() => onTypeChange(t)}
                  className={`flex-1 rounded border px-2 py-1 text-[11px] transition ${
                    type === t
                      ? 'border-accent bg-accent/10 text-accent'
                      : 'border-surface-3 bg-surface-2 text-text-secondary hover:border-surface-4'
                  }`}
                >
                  {TYPE_LABELS[t]}
                </button>
              ))}
            </div>
          </Field>

          <Field label="Prompt">
            <textarea
              value={prompt}
              onChange={(event) => onPromptChange(event.target.value)}
              rows={3}
              maxLength={2000}
              placeholder="Describe what to generate…"
              className="w-full resize-none rounded-lg border border-surface-3 bg-surface-2 px-2 py-1.5 text-[11px] text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
            />
          </Field>

          {type === 'image' && referenceChoices.length > 0 && (
            <Field label="Reference image">
              <select
                value={referenceId}
                onChange={(event) => onReferenceChange(event.target.value)}
                className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-[11px] text-text-primary focus:border-accent focus:outline-none"
              >
                <option value="">None (text-to-image)</option>
                {referenceChoices.map((asset) => (
                  <option key={asset.id} value={asset.id} className="bg-surface-2">{asset.filename}</option>
                ))}
              </select>
            </Field>
          )}

          <Field label="Provider">
            <select
              value={providerId}
              onChange={(event) => onProviderChange(event.target.value)}
              className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-[11px] text-text-primary focus:border-accent focus:outline-none"
            >
              {providers.length === 0 && <option value="">No configured providers</option>}
              {providers.map((p) => (
                <option key={p.id} value={p.id} className="bg-surface-2">{p.name}</option>
              ))}
            </select>
          </Field>

          {modelId && (
            <Field label="Model">
              <select
                value={modelId}
                onChange={(event) => onModelChange(event.target.value)}
                className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 font-mono text-[11px] text-text-primary focus:border-accent focus:outline-none"
              >
                {modelGroups.map((group) => (group.label ? (
                  <optgroup key={group.label} label={group.label}>
                    {group.models.map((m) => (
                      <option key={m} value={m} className="bg-surface-2">{m}</option>
                    ))}
                  </optgroup>
                ) : (
                  group.models.map((m) => (
                    <option key={m} value={m} className="bg-surface-2">{m}</option>
                  ))
                )))}
              </select>
              {selectedCapabilities?.description && (
                <p className="mt-1 text-[10px] text-text-muted">{selectedCapabilities.description}</p>
              )}
            </Field>
          )}

          {type !== 'image' && (
            <Field label={`Duration · ${durationSeconds}s`}>
              <input
                type="range"
                min={1}
                max={30}
                step={1}
                value={durationSeconds}
                disabled={running}
                onChange={(event) => onDurationChange(Number(event.target.value))}
                className="w-full accent-[var(--color-accent)]"
              />
            </Field>
          )}

          {running && (
            <div>
              <div className="mb-1 flex justify-between text-[10px] text-text-secondary">
                <span>{progressMessage || 'Generating…'}</span>
                <span>{progressPercent}%</span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
                <div className="h-full bg-accent transition-all" style={{ width: `${progressPercent}%` }} />
              </div>
            </div>
          )}

          {error && (
            <p role="alert" className="rounded border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-[10px] text-red-400">
              {error}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-white/10 px-3 py-3">
          {running ? (
            <button
              onClick={() => void onCancel()}
              title={remoteCancellationUnavailable
                ? 'This provider has no remote cancel API. The provider job may continue.'
                : undefined}
              className="rounded border border-red-500/50 px-3 py-1.5 text-xs text-red-400 hover:bg-red-500/10"
            >
              {remoteCancellationUnavailable ? 'Stop Waiting' : 'Cancel Generation'}
            </button>
          ) : (
            <>
              <button
                onClick={onClose}
                className="rounded px-3 py-1.5 text-xs text-text-secondary hover:bg-surface-3"
              >
                Cancel
              </button>
              <button
                onClick={() => void onSubmit()}
                disabled={!canSubmit}
                className="flex items-center gap-1.5 rounded bg-accent px-3 py-1.5 text-xs font-medium text-surface-0 hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                {running && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
                Generate
              </button>
            </>
          )}
        </div>
    </section>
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
