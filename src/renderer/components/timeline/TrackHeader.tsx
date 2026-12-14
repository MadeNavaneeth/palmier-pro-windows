import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Link2,
  LockKeyhole,
  LockKeyholeOpen,
  Unlink2,
  Volume2,
  VolumeX,
  Headphones,
} from 'lucide-react';
import type { Track } from '../../../shared/types/project';
import { useTimelineStore } from '../../store/timeline';
import { useUiStore } from '../../store/ui';
import { useTranslation } from '../../lib/localization';

interface TrackHeaderProps {
  track: Track;
  /**
   * Keyframe mini-lanes available for the selected clips on this track. The
   * disclosure control only exists when there is something to disclose.
   */
  laneRowCount?: number;
}

export function TrackHeader({ track, laneRowCount = 0 }: TrackHeaderProps) {
  const t = useTranslation();
  const isAudio = track.type === 'audio';
  const tint = isAudio ? '#2e7765' : '#1d5878';
  const setTrackLocked = useTimelineStore((state) => state.setTrackLocked);
  const setTrackVisible = useTimelineStore((state) => state.setTrackVisible);
  const toggleTrackSolo = useTimelineStore((state) => state.toggleTrackSolo);
  const setTrackSyncLocked = useTimelineStore((state) => state.setTrackSyncLocked);
  const setTrackName = useTimelineStore((state) => state.setTrackName);
  const selectAllClipsOnTrack = useTimelineStore((state) => state.selectAllClipsOnTrack);
  const anySoloed = useTimelineStore((state) => state.getTracks().some((t) => t.soloed));
  const controller = useTimelineStore((state) => state.controller);
  const clipCount = useTimelineStore(
    (state) => state.getClips().filter((clip) => clip.trackId === track.id).length,
  );
  const keyframeLanesOpen = useUiStore(
    (state) => state.expandedKeyframeTrackIds.has(track.id),
  );
  const toggleKeyframeTrackLanes = useUiStore((state) => state.toggleKeyframeTrackLanes);
  const syncLocked = track.syncLocked !== false;
  const soloDim = anySoloed && !track.soloed;
  const controlClass =
    'flex size-4 shrink-0 items-center justify-center text-text-muted transition hover:bg-white/[0.08] hover:text-text-primary';

  // Inline rename (#520). Editing state lives here, not in the store: a
  // rename in progress is view state, and tearing it down on any store change
  // would lose a half-typed name.
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState('');
  const renameRef = useRef<HTMLInputElement>(null);

  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (renaming) {
      renameRef.current?.focus();
      renameRef.current?.select();
    }
  }, [renaming]);

  const commitRename = () => {
    if (renaming) {
      setTrackName(track.id, draft);
      setRenaming(false);
    }
  };

  return (
    <div
      className={`relative flex h-12 items-center gap-0.5 border-b border-white/10 px-1.5 ${soloDim ? 'opacity-30' : ''}`}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuOpen(true);
      }}
    >
      <span
        className="absolute inset-y-1 left-0 w-0.5 rounded-r"
        style={{ backgroundColor: tint }}
      />
      {laneRowCount > 0 && (
        <button
          type="button"
          onClick={() => toggleKeyframeTrackLanes(track.id)}
          aria-expanded={keyframeLanesOpen}
          aria-controls={`track-keyframe-lanes-${track.id}`}
          aria-label={keyframeLanesOpen ? t('Hide keyframes') : t('Show keyframes')}
          title={keyframeLanesOpen ? t('Hide keyframe lanes') : t('Show keyframe lanes')}
          data-keyframe-lanes-toggle
          className={`flex size-3 shrink-0 items-center justify-center rounded transition hover:bg-white/[0.08] hover:text-text-primary ${
            keyframeLanesOpen ? 'text-accent' : 'text-text-muted'
          }`}
        >
          {keyframeLanesOpen ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
        </button>
      )}
      {renaming ? (
        <input
          ref={renameRef}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commitRename}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commitRename();
            if (event.key === 'Escape') setRenaming(false);
          }}
          maxLength={200}
          aria-label={t('Track name')}
          className="min-w-0 flex-1 rounded-sm border border-accent/60 bg-surface-0 px-1 py-0.5 text-[10px] text-text-primary outline-none"
        />
      ) : (
        <span
          className="min-w-0 flex-1 cursor-text truncate text-[10px] font-medium text-text-secondary"
          title={t('{name} - double-click to rename', { name: track.name })}
          onDoubleClick={(event) => {
            event.stopPropagation();
            setDraft(track.name);
            setRenaming(true);
          }}
        >
          {track.name}
        </span>
      )}
      <button
        type="button"
        className={controlClass}
        onClick={() => setTrackSyncLocked(track.id, !syncLocked)}
        title={syncLocked ? t('Disable sync lock') : t('Enable sync lock')}
        aria-label={syncLocked ? t('Disable sync lock') : t('Enable sync lock')}
      >
        {syncLocked ? <Link2 size={11} /> : <Unlink2 size={11} />}
      </button>
      <button
        type="button"
        className={controlClass}
        onClick={() => setTrackLocked(track.id, !track.locked)}
        title={track.locked ? t('Unlock track') : t('Lock track')}
        aria-label={track.locked ? t('Unlock track') : t('Lock track')}
      >
        {track.locked ? <LockKeyhole size={11} /> : <LockKeyholeOpen size={11} />}
      </button>
      <button
        type="button"
        className={controlClass}
        onClick={() => setTrackVisible(track.id, !track.visible)}
        title={
          isAudio
            ? track.visible ? t('Mute track') : t('Unmute track')
            : track.visible ? t('Hide track') : t('Show track')
        }
        aria-label={
          isAudio
            ? track.visible ? t('Mute track') : t('Unmute track')
            : track.visible ? t('Hide track') : t('Show track')
        }
      >
        {isAudio
          ? track.visible ? <Volume2 size={11} /> : <VolumeX size={11} />
          : track.visible ? <Eye size={11} /> : <EyeOff size={11} />}
      </button>
      <button
        type="button"
        className={track.soloed ? controlClass + " text-yellow-400" : controlClass}
        onClick={() => toggleTrackSolo(track.id)}
        title={track.soloed ? t('Unsolo track') : t('Solo track')}
        aria-label={track.soloed ? t('Unsolo track') : t('Solo track')}
      >
        <Headphones size={11} />
      </button>

      {menuOpen && (
        <>
          {/* Click-away layer so the menu closes without a global listener. */}
          <div className="fixed inset-0 z-20" onClick={() => setMenuOpen(false)} />
          <div
            role="menu"
            className="absolute left-1 top-7 z-30 min-w-36 rounded border border-white/15 bg-surface-2 py-0.5 shadow-lg"
          >
            <button
              role="menuitem"
              disabled={clipCount === 0}
              onClick={() => {
                setMenuOpen(false);
                selectAllClipsOnTrack(track.id);
              }}
              className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10 disabled:cursor-default disabled:text-text-muted disabled:hover:bg-transparent"
            >
              {t('Select all clips on track')}
            </button>
            <button
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                setDraft(track.name);
                setRenaming(true);
              }}
              className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
            >
              {t('Rename track')}
            </button>
            {isAudio && clipCount > 0 && (
              <button
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  useTimelineStore.getState().autoCrossfadeAudio(track.id);
                }}
                className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
              >
                {t('Auto-crossfade audio')}
              </button>
            )}
            <MoveUpDownItems track={track} onDone={() => setMenuOpen(false)} />
            {clipCount === 0 && (
              <button
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  try {
                    controller.manageTracks({ remove: [track.id] });
                  } catch {
                    // Last-of-type refusal is non-actionable from the menu.
                  }
                }}
                className="block w-full px-2 py-1 text-left text-[10px] text-red-300 hover:bg-red-500/10"
              >
                {t('Delete track')}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function MoveUpDownItems({ track, onDone }: { track: Track; onDone: () => void }) {
  const t = useTranslation();
  const controller = useTimelineStore((s) => s.controller);
  const allTracks = controller.getTracks();
  const sameType = allTracks.filter((t) => t.type === track.type);
  if (sameType.length <= 1) return null;

  const idx = sameType.findIndex((t) => t.id === track.id);
  const canUp = idx > 0;
  const canDown = idx < sameType.length - 1;
  if (!canUp && !canDown) return null;

  const move = (dir: -1 | 1): void => {
    onDone();
    // Swap with the adjacent same-type track via manageTracks reorder.
    const target = sameType[idx + dir];
    if (!target) return;
    // manageTracks reorder uses absolute array index.
    const absTarget = allTracks.findIndex((t) => t.id === target.id);
    try {
      controller.manageTracks({ reorder: [{ trackId: track.id, to: absTarget }] });
    } catch { /* non-actionable */ }
  };

  return (
    <>
      <button
        role="menuitem"
        disabled={!canUp}
        onClick={() => move(-1)}
        className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10 disabled:text-text-muted disabled:hover:bg-transparent"
      >
        {t('Move up')}
      </button>
      <button
        role="menuitem"
        disabled={!canDown}
        onClick={() => move(1)}
        className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10 disabled:text-text-muted disabled:hover:bg-transparent"
      >
        {t('Move down')}
      </button>
    </>
  );
}
