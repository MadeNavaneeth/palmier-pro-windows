/**
 * UI store — visibility of app-level overlays.
 *
 * These flags used to be `useState` inside App, which meant only App's own
 * buttons could open a dialog. The keyboard layer (upstream #164) lives outside
 * that component and needs the same switches, so ownership moved here rather
 * than threading callbacks down through the tree.
 *
 * Workspace arrangement lives here for a different reason: it is persisted, so it
 * has to outlive any one component's mount.
 */

import { create } from 'zustand';
import {
  DEFAULT_APPEARANCE,
  narrowAppearance,
  type Appearance,
} from '../lib/appearance';
import {
  narrowLocalePreference,
  type LocalePreference,
} from '../../shared/localization/localization';
import {
  DEFAULT_SHORTCUT_PRESET,
  asShortcutPresetId,
  type ShortcutPresetId,
} from '../../shared/editor/shortcuts';
import { asGuideKind, type GuideKind } from '../../shared/preview/guides';
import {
  CAPTION_PREVIEW_DEFAULT_CENTER,
  snappedCaptionPreviewCenter,
  type CaptionPreviewCenter,
} from '../../shared/captions/preview';
import {
  TITLE_TEXT_ANIMATION_DEFAULT_HIGHLIGHT,
  sanitizeTitleTextAnimationHighlightColor,
  type TitleTextAnimationChoice,
} from '../../shared/editor/title';
import {
  isDetachablePanel,
  type DetachablePanel,
} from '../../shared/ui/detached-panels';
import {
  DEFAULT_PANEL_GROUPS,
  PANEL_KEYS,
  assignPanelToGroup,
  isPanelKey,
  normalizePanelGroups,
  samePanelGroups,
  type PanelGroup,
  type PanelKey,
  type PanelVisibility,
} from '../../shared/ui/panel-groups';
import {
  DEFAULT_LAYOUT,
  asLayoutPreset,
  type LayoutPreset,
} from '../../shared/ui/workspace-layout';

const GUIDES_STORAGE_KEY = 'palmier.preview.guides';
const PANELS_STORAGE_KEY = 'palmier.layout.panels';
const PANEL_GROUPS_STORAGE_KEY = 'palmier.layout.panelGroups';
const LAYOUT_STORAGE_KEY = 'palmier.layout.preset';
const SPLITS_STORAGE_KEY = 'palmier.layout.splits';
const SHORTCUT_PRESET_STORAGE_KEY = 'palmier.shortcuts.preset';
const APPEARANCE_STORAGE_KEY = 'palmier.ui.appearance';
const LANGUAGE_STORAGE_KEY = 'palmier.ui.language';

// Re-exported so callers keep importing the panel vocabulary from the store.
export type { PanelKey, PanelVisibility } from '../../shared/ui/panel-groups';

/** Persisted layout preset, or the default when unset or unrecognized. */
function loadLayout(): LayoutPreset {
  try {
    return asLayoutPreset(window.localStorage?.getItem(LAYOUT_STORAGE_KEY)) ?? DEFAULT_LAYOUT;
  } catch {
    return DEFAULT_LAYOUT;
  }
}

function saveLayout(preset: LayoutPreset): void {
  try {
    window.localStorage?.setItem(LAYOUT_STORAGE_KEY, preset);
  } catch {
    // A full or unavailable storage quota must not break the switch itself.
  }
}

/** Persisted keyboard preset, or the default when unset or unrecognized (#579). */
function loadShortcutPreset(): ShortcutPresetId {
  try {
    return asShortcutPresetId(window.localStorage?.getItem(SHORTCUT_PRESET_STORAGE_KEY))
      ?? DEFAULT_SHORTCUT_PRESET;
  } catch {
    return DEFAULT_SHORTCUT_PRESET;
  }
}

function saveShortcutPreset(preset: ShortcutPresetId): void {
  try {
    window.localStorage?.setItem(SHORTCUT_PRESET_STORAGE_KEY, preset);
  } catch {
    // A full or unavailable storage quota must not break the switch itself.
  }
}

/** Persisted appearance, or follow-the-system when unset or unrecognized. */
function loadAppearance(): Appearance {
  try {
    return narrowAppearance(window.localStorage?.getItem(APPEARANCE_STORAGE_KEY));
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

function saveAppearance(appearance: Appearance): void {
  try {
    window.localStorage?.setItem(APPEARANCE_STORAGE_KEY, appearance);
  } catch {
    // A full or unavailable storage quota must not break the switch itself.
  }
}

/** Persisted language preference, or follow-the-system when unset or unrecognized. */
function loadLanguagePreference(): LocalePreference {
  try {
    return narrowLocalePreference(window.localStorage?.getItem(LANGUAGE_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

function saveLanguagePreference(preference: LocalePreference): void {
  try {
    window.localStorage?.setItem(LANGUAGE_STORAGE_KEY, preference);
  } catch {
    // A full or unavailable storage quota must not break the switch itself.
  }
}

/** Media and Inspector in, Agent and Export out — the first-run editing layout. */
const DEFAULT_PANELS: PanelVisibility = { media: true, inspector: true, agent: false, export: false };

/**
 * Read the persisted panel layout, keeping only recognized boolean flags.
 *
 * Same treatment as the guide set: the stored value is user-writable and may
 * have been written by a build with a different set of panels, so each key is
 * narrowed rather than trusted. Anything unusable falls back to that panel's
 * default instead of preventing the app from starting.
 */
/**
 * The stored layout, or null when storage cannot be read (no window or
 * localStorage, a throwing getItem, or malformed JSON). Empty storage is a
 * successful read of the defaults, not a failure — togglePanel needs that
 * distinction, because on failure only this window's in-memory layout can
 * be trusted. loadPanels maps null back to the defaults for startup, which
 * keeps the previous fallback behaviour there.
 */
function readStoredPanels(): PanelVisibility | null {
  try {
    const storage = window.localStorage;
    if (!storage) return null;
    const raw = storage.getItem(PANELS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PANELS };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const stored = parsed as Partial<Record<PanelKey, unknown>>;
    const panels = { ...DEFAULT_PANELS };
    for (const key of PANEL_KEYS) {
      if (typeof stored[key] === 'boolean') panels[key] = stored[key];
    }
    return panels;
  } catch {
    return null;
  }
}

function loadPanels(): PanelVisibility {
  return readStoredPanels() ?? { ...DEFAULT_PANELS };
}

/**
 * Whether the last savePanels write actually landed. While writes are
 * failing, the stored layout is stale relative to this window's session
 * toggles, so togglePanel falls back to in-memory state and retries the
 * persist on every toggle instead of flipping from an unchanged stored
 * value forever.
 */
let panelsWriteOk = true;

function savePanels(panels: PanelVisibility): boolean {
  try {
    const storage = window.localStorage;
    if (!storage) return false;
    storage.setItem(PANELS_STORAGE_KEY, JSON.stringify(panels));
    return true;
  } catch {
    // A full or unavailable storage quota must not break the toggle itself.
    return false;
  }
}

/**
 * Read persisted tab grouping, degrading to independent columns on anything
 * unusable. `normalizePanelGroups` owns the narrowing rules (unknown keys
 * dropped, no duplicates, omitted panels restored to their own region).
 */
function loadPanelGroups(): PanelGroup[] {
  try {
    const raw = window.localStorage?.getItem(PANEL_GROUPS_STORAGE_KEY);
    if (!raw) return normalizePanelGroups(DEFAULT_PANEL_GROUPS);
    return normalizePanelGroups(JSON.parse(raw));
  } catch {
    return normalizePanelGroups(DEFAULT_PANEL_GROUPS);
  }
}

function savePanelGroups(groups: readonly PanelGroup[]): void {
  try {
    window.localStorage?.setItem(PANEL_GROUPS_STORAGE_KEY, JSON.stringify(groups));
  } catch {
    // A full or unavailable storage quota must not break regrouping.
  }
}

/** Order-sensitive equality, so a redundant broadcast does not repaint. */
function sameDetachables(a: readonly DetachablePanel[], b: readonly DetachablePanel[]): boolean {
  return a.length === b.length && a.every((panel, index) => panel === b[index]);
}

/**
 * Read persisted guide selection, discarding anything unrecognized.
 *
 * The stored value is user-writable and may have been written by a different
 * build, so each entry is narrowed rather than trusted. A parse failure falls
 * back to no guides instead of preventing the app from starting.
 */
function loadGuides(): Set<GuideKind> {
  try {
    const raw = window.localStorage?.getItem(GUIDES_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const kinds = parsed.map(asGuideKind).filter((kind): kind is GuideKind => kind !== null);
    return new Set(kinds);
  } catch {
    return new Set();
  }
}

function saveGuides(guides: ReadonlySet<GuideKind>): void {
  try {
    window.localStorage?.setItem(GUIDES_STORAGE_KEY, JSON.stringify([...guides]));
  } catch {
    // A full or unavailable storage quota must not break the toggle itself.
  }
}

/**
 * Draggable workspace dividers (upstream #286's resizable-splitters gap).
 *
 * Each key is one divider position in px. Defaults match the recorded
 * first-run rendered matrix so enabling dragging changes nothing until the
 * user actually drags.
 */
export type SplitKey = 'mediaWidth' | 'inspectorWidth' | 'previewWidth' | 'timelineHeight';

const SPLIT_KEYS: readonly SplitKey[] = ['mediaWidth', 'inspectorWidth', 'previewWidth', 'timelineHeight'];

export const SPLITS_DEFAULTS: Record<SplitKey, number> = {
  mediaWidth: 480,
  inspectorWidth: 320,
  previewWidth: 608,
  timelineHeight: 350,
};

/** Floors mirror the panel/preview/timeline minimums the layout already enforces. */
export const SPLITS_LIMITS: Record<SplitKey, { min: number; max: number }> = {
  mediaWidth: { min: 200, max: 720 },
  inspectorWidth: { min: 200, max: 560 },
  previewWidth: { min: 300, max: 1100 },
  timelineHeight: { min: 160, max: 600 },
};

function clampSplit(key: SplitKey, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return SPLITS_DEFAULTS[key];
  const { min, max } = SPLITS_LIMITS[key];
  return Math.min(max, Math.max(min, Math.round(value)));
}

function loadSplits(): Record<SplitKey, number> {
  try {
    const raw = window.localStorage?.getItem(SPLITS_STORAGE_KEY);
    if (!raw) return { ...SPLITS_DEFAULTS };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return { ...SPLITS_DEFAULTS };
    const stored = parsed as Partial<Record<SplitKey, unknown>>;
    const splits = { ...SPLITS_DEFAULTS };
    for (const key of SPLIT_KEYS) {
      // Present-but-unusable falls back to the default; a usable value is
      // clamped into range rather than rejected, matching main's settings.
      if (stored[key] !== undefined) splits[key] = clampSplit(key, stored[key]);
    }
    return splits;
  } catch {
    return { ...SPLITS_DEFAULTS };
  }
}

function saveSplits(splits: Record<SplitKey, number>): void {
  try {
    window.localStorage?.setItem(SPLITS_STORAGE_KEY, JSON.stringify(splits));
  } catch {
    // A full or unavailable storage quota must not break the drag itself.
  }
}

interface UiState {
  /** Keyboard shortcut reference (F1 or ?). */
  shortcutHelpOpen: boolean;
  /** Command palette (Ctrl+K) — searchable inventory of every editing command. */
  commandPaletteOpen: boolean;
  /**
   * Composition guides drawn over the preview (#167).
   *
   * View-only: the set is read by the preview overlay and never reaches the
   * compositor or the exporter, so guides cannot be baked into an output file.
   */
  guides: ReadonlySet<GuideKind>;
  /**
   * Which side panels are showing (upstream #286).
   *
   * Persisted, because the request is to be able to work in a reduced layout —
   * "only the timeline and video in view" — and a layout that resets on every
   * launch means re-hiding the same panels each time. Ownership sits here rather
   * than in App so the state survives a remount and can be read from anywhere.
   */
  panels: PanelVisibility;
  /**
   * Which panels share a region as tabs (upstream #286).
   *
   * Orthogonal to both `panels` and `layout`: a partition of the panels into
   * ordered groups, the first entry of each being the region anchor. Persisted
   * for the same reason as everything else here — a user who tabs the Agent and
   * Media together expects that to survive a restart — and narrowed on read.
   */
  groups: PanelGroup[];
  /**
   * Panels currently living in their own OS window (upstream #286).
   *
   * Never persisted: windows die with the process, so a stored set would
   * suppress a panel that is actually docked. The main process is the source
   * of truth; this mirrors `panels:list-detached` on boot and every
   * `panels:detached-changed` broadcast. A detached panel is suppressed in the
   * main workspace — moved, never rendered twice — and the Agent moves only
   * with a transcript hand-off (see `ai:get-session`).
   */
  detached: DetachablePanel[];
  /**
   * How the workspace is arranged (upstream PR #430).
   *
   * Orthogonal to `panels`: the preset decides where things sit, the toggles
   * decide which of them are present.
   */
  layout: LayoutPreset;
  /**
   * Divider positions for the workspace (upstream #286), in px. Persisted so
   * a resized workspace survives a restart, like the panel flags above.
   */
  splits: Record<SplitKey, number>;
  /**
   * Which keyboard preset the handler and help sheet read (upstream #579).
   *
   * Persisted like the layout: FCP muscle memory is a per-machine choice, not a
   * per-project one, and it must survive a restart. UI-only — switching never
   * reaches the project, so it produces no undo entry.
   */
  shortcutPreset: ShortcutPresetId;
  /**
   * Theme preference (upstream PR #430's Theme half): follow the OS, or an
   * explicit light/dark override. Persisted like the layout, UI-only, no undo
   * entry.
   */
  appearance: Appearance;
  /**
   * Language preference (upstream PR #431): follow the system languages, or
   * an explicitly chosen supported locale. Persisted like the appearance,
   * UI-only, no undo entry. The active locale is derived from this plus the
   * OS list (see lib/localization), never stored resolved. A save from
   * another window reaches this renderer through the storage listener at
   * the bottom of this module, so a panel detached before a switch follows
   * it live instead of keeping its startup preference.
   */
  languagePreference: LocalePreference;
  /**
   * Tracks whose keyframe lane stack is open on the timeline (upstream
   * #535-541 remainder).
   *
   * Session only, and empty by default: the stack is a transient inspection
   * surface, so a restart must not change the timeline's layout. The lanes are
   * read-only in this slice; the Inspector remains the editor.
   */
  expandedKeyframeTrackIds: ReadonlySet<string>;

  /**
   * Caption style preview over the timeline viewer (upstream PR #511).
   *
   * Session only, like the keyframe lane set: the Captions panel publishes
   * an engaged preview while its tab is shown, the preview canvas draws the
   * sample caption at this center, and nothing here is persisted, mutates
   * the timeline, or can reach an export. Enabled defaults on (upstream's
   * session flag), a successful generate turns it off, and leaving the
   * Captions tab clears the engagement and restores the default center.
   */
  captionPreviewEngaged: boolean;
  captionPreviewEnabled: boolean;
  captionPreviewCenter: CaptionPreviewCenter;
  /** Previewed text animation (the Captions tab's gallery choice). */
  captionPreviewAnimation: TitleTextAnimationChoice;
  /** Previewed highlight tint, canonical #rrggbbaa. */
  captionPreviewHighlight: string;

  openShortcutHelp: () => void;  closeShortcutHelp: () => void;
  toggleShortcutHelp: () => void;
  openCommandPalette: () => void; closeCommandPalette: () => void;
  toggleCommandPalette: () => void;
  toggleGuide: (kind: GuideKind) => void;
  /** Show or hide both safe-area guides together. */
  setSafeAreaGuides: (visible: boolean) => void;
  clearGuides: () => void;
  togglePanel: (panel: PanelKey) => void;
  /** Restore the first-run layout. */
  resetPanels: () => void;
  /** Put `panel` in the same region as `anchor`; anchoring it to itself ungroups. */
  assignPanel: (panel: PanelKey, anchor: PanelKey) => void;
  /** Mirror an announced detached set, narrowed; re-attached panels go standalone. */
  setDetachedPanels: (value: unknown) => void;
  setLayout: (preset: LayoutPreset) => void;
  /** Move one divider; the value is clamped into range and persisted. */
  setSplit: (key: SplitKey, value: number) => void;
  /** Restore every divider to its default position. */
  resetSplits: () => void;
  /** Switch keyboard preset; the value is narrowed and persisted. */
  setShortcutPreset: (preset: ShortcutPresetId) => void;
  /** Switch appearance; the value is narrowed and persisted. */
  setAppearance: (appearance: Appearance) => void;
  /** Switch language preference; the value is narrowed and persisted. */
  setLanguagePreference: (preference: LocalePreference) => void;
  /**
   * Adopt a language preference another window saved (the storage event),
   * narrowed without persisting: the originating window already wrote the
   * key, so re-saving would only echo the change back. Equal values are a
   * no-op, like the setter.
   */
  adoptLanguagePreference: (preference: unknown) => void;
  /** Open or close one track's keyframe lane stack (session only). */
  toggleKeyframeTrackLanes: (trackId: string) => void;
  /** Publish the caption preview (Captions tab shown), session only. */
  engageCaptionPreview: () => void;
  /** Withdraw the caption preview (tab left): unengaged, default center. */
  releaseCaptionPreview: () => void;
  /** The panel Preview switch (upstream's persistent-in-session toggle). */
  setCaptionPreviewEnabled: (enabled: boolean) => void;
  /** Dismiss the preview: generate success, Escape, or the close button. */
  dismissCaptionPreview: () => void;
  /** Move the preview center (drag or arrow keys), snapped, session only. */
  setCaptionPreviewCenter: (center: CaptionPreviewCenter) => void;
  /** Preview one text animation preset ('off' = static sample). */
  setCaptionPreviewAnimation: (animation: TitleTextAnimationChoice) => void;
  /** Preview a highlight tint; unusable values keep the current one. */
  setCaptionPreviewHighlight: (color: string) => void;
}

export const useUiStore = create<UiState>((set) => ({
  shortcutHelpOpen: false,
  commandPaletteOpen: false,
  guides: loadGuides(),
  panels: loadPanels(),
  groups: loadPanelGroups(),
  detached: [],
  layout: loadLayout(),
  splits: loadSplits(),
  shortcutPreset: loadShortcutPreset(),
  appearance: loadAppearance(),
  languagePreference: loadLanguagePreference(),
  expandedKeyframeTrackIds: new Set(),
  captionPreviewEngaged: false,
  captionPreviewEnabled: true,
  captionPreviewCenter: { ...CAPTION_PREVIEW_DEFAULT_CENTER },
  captionPreviewAnimation: 'off',
  captionPreviewHighlight: TITLE_TEXT_ANIMATION_DEFAULT_HIGHLIGHT,

  openShortcutHelp: () => set({ shortcutHelpOpen: true }),
  closeShortcutHelp: () => set({ shortcutHelpOpen: false }),
  toggleShortcutHelp: () => set((state) => ({ shortcutHelpOpen: !state.shortcutHelpOpen })),

  openCommandPalette: () => set({ commandPaletteOpen: true }),
  closeCommandPalette: () => set({ commandPaletteOpen: false }),
  toggleCommandPalette: () => set((state) => ({ commandPaletteOpen: !state.commandPaletteOpen })),

  // Replaced rather than mutated, so subscribers actually see the change.
  toggleGuide: (kind) =>
    set((state) => {
      const next = new Set(state.guides);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      saveGuides(next);
      return { guides: next };
    }),

  setSafeAreaGuides: (visible) =>
    set((state) => {
      const next = new Set(state.guides);
      for (const kind of ['actionSafe', 'titleSafe'] as const) {
        if (visible) next.add(kind);
        else next.delete(kind);
      }
      saveGuides(next);
      return { guides: next };
    }),

  clearGuides: () =>
    set(() => {
      const next = new Set<GuideKind>();
      saveGuides(next);
      return { guides: next };
    }),

  togglePanel: (panel) =>
    set((state) => {
      // Windows share local storage but nothing listens for storage events,
      // so this window's state can be stale by the time it toggles. Compose
      // the next layout from both sources: start from a fresh stored read
      // so another window's unrelated saves since this window loaded are
      // preserved (and returning `next` refreshes this window's state from
      // that read), but invert the clicked panel from what THIS window
      // shows — otherwise a click on a panel another window already hid
      // would compute the same value it already displays and do nothing.
      // When storage cannot be read, or the last write failed (so the
      // stored layout no longer reflects this session's toggles), the
      // in-memory panels are the base instead: toggles keep alternating
      // within the session and every toggle retries the persist.
      const stored = panelsWriteOk ? readStoredPanels() : null;
      const base = stored ?? state.panels;
      const next = { ...base, [panel]: !state.panels[panel] };
      panelsWriteOk = savePanels(next);
      return { panels: next };
    }),

  resetPanels: () =>
    set(() => {
      const next = { ...DEFAULT_PANELS };
      panelsWriteOk = savePanels(next);
      return { panels: next };
    }),

  assignPanel: (panel, anchor) =>
    set((state) => {
      // Both ends are guarded so an untyped caller cannot persist a grouping
      // the renderer could not place.
      if (!isPanelKey(panel) || !isPanelKey(anchor)) return {};
      const next = assignPanelToGroup(state.groups, panel, anchor);
      if (samePanelGroups(next, state.groups)) return {};
      savePanelGroups(next);
      return { groups: next };
    }),

  setDetachedPanels: (value) =>
    set((state) => {
      // The main process narrows too, but an IPC payload is untrusted input:
      // unknown keys are dropped and duplicates collapse. Garbage degrades to
      // nothing-detached, which restores panels rather than hiding them.
      const next = Array.isArray(value)
        ? [...new Set(value.filter(isDetachablePanel))]
        : [];
      if (sameDetachables(next, state.detached)) return {};
      // A panel coming back renders standalone instead of rejoining the group
      // it left: that group may not exist any more, and guessing is how a
      // panel silently lands somewhere the user never put it.
      let groups = state.groups;
      for (const panel of state.detached) {
        if (!next.includes(panel)) groups = assignPanelToGroup(groups, panel, panel);
      }
      return {
        detached: next,
        groups: samePanelGroups(groups, state.groups) ? state.groups : groups,
      };
    }),

  setLayout: (preset) =>
    set((state) => {
      // Guarded so a bad value from a caller cannot persist and then be read
      // back as the active layout on the next launch.
      const next = asLayoutPreset(preset);
      if (next === null || next === state.layout) return {};
      saveLayout(next);
      return { layout: next };
    }),

  setSplit: (key, value) =>
    set((state) => {
      const clamped = clampSplit(key, value);
      if (clamped === state.splits[key]) return {};
      const next = { ...state.splits, [key]: clamped };
      saveSplits(next);
      return { splits: next };
    }),

  resetSplits: () =>
    set(() => {
      const next = { ...SPLITS_DEFAULTS };
      saveSplits(next);
      return { splits: next };
    }),

  setShortcutPreset: (preset) =>
    set((state) => {
      // Guarded like setLayout: a bad value from an untyped caller cannot
      // persist and then be read back as the active preset on the next launch.
      const next = asShortcutPresetId(preset);
      if (next === null || next === state.shortcutPreset) return {};
      saveShortcutPreset(next);
      return { shortcutPreset: next };
    }),

  setAppearance: (appearance) =>
    set((state) => {
      // Guarded like setLayout: a bad value cannot persist and then be read
      // back as the active theme on the next launch.
      const next = narrowAppearance(appearance);
      if (next === state.appearance) return {};
      saveAppearance(next);
      return { appearance: next };
    }),

  setLanguagePreference: (preference) =>
    set((state) => {
      // Guarded like setAppearance: narrowing canonicalizes legacy stored
      // identifiers and degrades anything unrecognized to following the
      // system, so a bad value cannot persist as the active language.
      const next = narrowLocalePreference(preference);
      if (next === state.languagePreference) return {};
      saveLanguagePreference(next);
      return { languagePreference: next };
    }),

  adoptLanguagePreference: (preference) =>
    set((state) => {
      // Same narrowing and equality guard as the setter, minus the save:
      // the value arrived precisely because another window persisted it.
      const next = narrowLocalePreference(preference);
      if (next === state.languagePreference) return {};
      return { languagePreference: next };
    }),

  toggleKeyframeTrackLanes: (trackId) =>
    set((state) => {
      const next = new Set(state.expandedKeyframeTrackIds);
      if (next.has(trackId)) next.delete(trackId);
      else next.add(trackId);
      return { expandedKeyframeTrackIds: next };
    }),

  engageCaptionPreview: () =>
    set((state) => (state.captionPreviewEngaged ? {} : { captionPreviewEngaged: true })),

  // Leaving the tab withdraws the published configuration and restores the
  // default center as transient state, while the on/off choice survives the
  // session like upstream's editor-level flag: returning to the tab shows
  // the preview again only if it was left on.
  releaseCaptionPreview: () =>
    set(() => ({
      captionPreviewEngaged: false,
      captionPreviewCenter: { ...CAPTION_PREVIEW_DEFAULT_CENTER },
    })),

  setCaptionPreviewEnabled: (enabled) =>
    set((state) =>
      state.captionPreviewEnabled === enabled ? {} : { captionPreviewEnabled: enabled }),

  dismissCaptionPreview: () =>
    set((state) => (state.captionPreviewEnabled ? { captionPreviewEnabled: false } : {})),

  setCaptionPreviewCenter: (center) =>
    set((state) => {
      const next = snappedCaptionPreviewCenter(center);
      if (next.x === state.captionPreviewCenter.x && next.y === state.captionPreviewCenter.y) {
        return {};
      }
      return { captionPreviewCenter: next };
    }),

  setCaptionPreviewAnimation: (animation) =>
    set((state) =>
      state.captionPreviewAnimation === animation ? {} : { captionPreviewAnimation: animation }),

  setCaptionPreviewHighlight: (color) => {
    const clean = sanitizeTitleTextAnimationHighlightColor(color);
    if (clean === undefined) return;
    set((state) =>
      state.captionPreviewHighlight === clean ? {} : { captionPreviewHighlight: clean });
  },
}));

/**
 * Follow language-preference writes from other windows (detached panels).
 *
 * A detached renderer boots from the same localStorage, so it starts with
 * the current preference — but its zustand state is a snapshot, and nothing
 * updated it when the main window later switched languages: the panel kept
 * its startup locale until reattached or reloaded. The storage event is the
 * live counterpart of that shared storage: it fires in every other document
 * sharing the storage area, never in the one that wrote, so single-window
 * behavior is unchanged (the writer's own setter already applied the change)
 * and adoption — which deliberately does not re-save — cannot echo back.
 * Handled events re-read the currently saved preference rather than
 * adopting the event's snapshot: events are queued at write time, so an
 * older event delivered after this window saved a newer preference would
 * otherwise regress it (and no correcting event follows, since this
 * window never receives its own writes). A storage clear (`key === null`)
 * re-reads the now-empty key, landing on follow-the-system exactly as a
 * fresh boot would.
 */
function installLanguagePreferenceStorageSync(): void {
  try {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    window.addEventListener('storage', (event) => {
      if (event.key !== null && event.key !== LANGUAGE_STORAGE_KEY) return;
      useUiStore.getState().adoptLanguagePreference(loadLanguagePreference());
    });
  } catch {
    // Storage events unavailable in this host: the preference still loads
    // on boot and persists from this window's own setter, as before.
  }
}

installLanguagePreferenceStorageSync();
