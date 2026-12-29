import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { matchShortcut, shortcutConflicts, shortcutsForPreset } from '../../shared/editor/shortcuts';
import { captureNestKeyboardAuthority as keyboard, captureNestSelection, commitNestShortcut, nestSelectionIsCurrent } from './nest-shortcut';
import { dispatchShortcut } from './shortcut-dispatcher';
import { controller, key, media, seedNest, shell, snapshot, timelineStore as store, ui, workspace } from './nest-shortcut.test-fixture';

beforeEach(seedNest);
afterEach(() => vi.restoreAllMocks());

function unchanged(action: () => void) {
  const before = snapshot();
  action();
  const after = snapshot();
  expect(after).toEqual(before);
  expect(after.project).toBe(before.project);
  expect(after.selection).toBe(before.selection);
}

it('adds only a Default Alt+G chord and preserves the public guide and Select Forward bindings', () => {
  const defs = shortcutsForPreset('default');
  const fcp = shortcutsForPreset('fcp');
  expect(defs.find(d => d.id === 'nestSelected')).toMatchObject({ label: 'Nest selected into sequence', bindings: [{ key: 'g', alt: true }] });
  expect(fcp.find(d => d.id === 'nestSelected')?.bindings).toEqual([]);
  expect(shortcutConflicts(defs)).toEqual([]);
  expect(shortcutConflicts(fcp)).toEqual([]);
  expect(matchShortcut({ key: 'G', altKey: true }, defs)?.id).toBe('nestSelected');
  expect(matchShortcut({ key: 'G', altKey: true }, fcp)).toBeUndefined();
  expect(matchShortcut({ key: 'g' }, defs)?.id).toBe('toggleThirds');
  expect(matchShortcut({ key: 'G', shiftKey: true }, defs)?.id).toBe('toggleSafeAreas');
  expect(matchShortcut({ key: 'a' }, defs)?.id).toBe('selectForwardOnTrack');
  expect(matchShortcut({ key: 'A', shiftKey: true }, defs)?.id).toBe('selectForwardOnAllTracks');
  expect(matchShortcut({ key: 'a' }, fcp)).toBeUndefined();
  expect(matchShortcut({ key: 'A', shiftKey: true }, fcp)).toBeUndefined();
  for (const preset of [defs, fcp]) {
    expect(matchShortcut({ key: 'a', ctrlKey: true }, preset)?.id).toBe('selectAll');
    // This public Select Forward base has no private Q/W trim bindings.
    for (const key of ['q', 'w']) {
      expect(matchShortcut({ key }, preset)).toBeUndefined();
      expect(matchShortcut({ key, altKey: true }, preset)).toBeUndefined();
    }
  }
});

it('calls existing Nest once: two hidden-track titles, the same single history identity on Undo and Redo', () => {
  const { doc } = workspace();
  const c = controller();
  const api = store.getState().nestSelected;
  const nest = vi.fn(api);
  store.setState({ nestSelected: nest });
  const called = vi.spyOn(c, 'nestClips');
  const before = snapshot();
  const auth = keyboard(key(doc.body));
  expect(auth).not.toBeNull();
  dispatchShortcut('nestSelected', auth!);
  expect(nest).toHaveBeenCalledTimes(1);
  expect(called).toHaveBeenCalledTimes(1);
  expect(called).toHaveBeenCalledWith(['a', 'b']);
  const authored = snapshot();
  expect(authored.undo).toEqual([{ kind: 'local', name: 'replaceProject', id: expect.any(Number) }]);
  expect(authored.revision).toBe(before.revision + 1);
  expect(authored.epoch).toBe(before.epoch);
  expect(authored.writes).toBe(before.writes);
  expect(authored.redo).toEqual([]);
  const [id] = authored.ids;
  expect(authored.ids).toHaveLength(1);
  const compound = authored.project.timeline.clips.find(clip => clip.id === id)!;
  expect(compound).toMatchObject({ type: 'compound', trackId: 'v1', startFrame: 30, durationFrames: 110, inPoint: 0, outPoint: 110 });
  const child = authored.project.timelines![compound.compoundTimelineId!];
  expect(Object.keys(authored.project.timelines!)).toEqual([compound.compoundTimelineId]);
  expect(child).toMatchObject({ name: 'Compound 1', playheadFrame: 0, tracks: [before.project.timeline.tracks[0]] });
  const [a, b, keep] = before.project.timeline.clips;
  expect(child.clips).toEqual([
    { ...a, startFrame: 0, opacityTrack: a.opacityTrack!.map(point => ({ ...point, frame: point.frame - 30 })) },
    { ...b, startFrame: 70 },
  ]);
  expect(authored.project.timeline.clips).toEqual([keep, compound]);
  expect(authored.project.timeline.clips[0]).toBe(keep);
  expect(authored.project.timeline.tracks).toBe(before.project.timeline.tracks);
  expect(authored.project.timeline.markers).toBe(before.project.timeline.markers);
  expect(authored.project.settings).toBe(before.project.settings);
  expect(authored.project.media).toBe(before.project.media);
  expect(authored.project.timeline.playheadFrame).toBe(0);
  // The next keydown sees the newly selected compound, not the old titles.
  const repeat = keyboard(key(doc.body, { repeat: true }));
  expect(repeat).not.toBeNull();
  unchanged(() => {
    // The public keyboard hook suppresses Nest repeats before dispatch.
    // A repeated token also cannot author if passed directly to the dispatcher.
    dispatchShortcut('nestSelected', repeat!);
    expect(commitNestShortcut(repeat!)).toBe(false);
    dispatchShortcut('nestSelected', auth!); // consumed original
    dispatchShortcut('nestSelected');       // unissued generic dispatch
  });
  expect(nest).toHaveBeenCalledTimes(1);
  store.getState().undo();
  expect(c.getProject()).toBe(before.project);
  expect(JSON.stringify(c.getProject())).toBe(before.bytes);
  expect(c.getHistoryRedoSnapshot()).toEqual(authored.undo);
  expect(c.getHistorySnapshot()).toEqual([]);
  // Existing selection is not part of ReplaceProjectCommand's document snapshot.
  expect([...store.getState().selectedClipIds]).toEqual([id]);
  expect(c.getClips().some(clip => clip.id === id)).toBe(false);
  expect(keyboard(key(doc.body))).toBeNull();
  store.getState().redo();
  expect(c.getProject()).toBe(authored.project);
  expect(JSON.stringify(c.getProject())).toBe(authored.bytes);
  expect(c.getHistorySnapshot()).toEqual(authored.undo);
  expect(c.getHistoryRedoSnapshot()).toEqual([]);
  expect([...store.getState().selectedClipIds]).toEqual([id]);
});

it('includes a live linked partner, even when only the other member is selected', () => {
  const c = controller();
  const [a, b] = c.getClips();
  a.linkGroupId = b.linkGroupId = 'pair';
  store.setState({ selectedClipIds: new Set(['a']) });
  const { doc } = workspace();
  expect(commitNestShortcut(keyboard(key(doc.body))!)).toBe(true);
  const child = Object.values(c.getProject().timelines!)[0];
  expect(child.clips.map(clip => [clip.id, clip.linkGroupId])).toEqual([['a', 'pair'], ['b', 'pair']]);
});

const invalidModel = {
  'empty selection': () => store.setState({ selectedClipIds: new Set() }),
  'stale selected ID': () => store.setState({ selectedClipIds: new Set(['a', 'missing']) }),
  'empty selected ID': () => store.setState({ selectedClipIds: new Set(['']) }),
  'duplicate clip ID': () => { controller().getClips()[1].id = 'a'; },
  'duplicate track ID': () => { controller().getTracks()[1].id = 'v1'; },
  'missing track': () => { controller().getClips()[0].trackId = 'missing'; },
  'selected track locked': () => { controller().getTracks()[0].locked = true; },
  'expanded partner locked': () => {
    const [a, b] = controller().getClips();
    a.linkGroupId = b.linkGroupId = 'pair';
    b.trackId = 'a1';
    controller().getTracks()[1].locked = true;
    store.setState({ selectedClipIds: new Set(['a']) });
  },
  'zero span': () => { controller().getClips()[0].durationFrames = 0; },
  'invalid compound': () => { Object.assign(controller().getClips()[0], { type: 'compound', compoundTimelineId: 'gone' }); },
  'missing root': () => { Reflect.deleteProperty(controller().getProject(), 'timeline'); },
  'malformed clips': () => { Reflect.set(controller().getProject().timeline, 'clips', null); },
  'malformed tracks': () => { Reflect.set(controller().getProject().timeline, 'tracks', {}); },
  'nested renderer scope': () => store.setState({ activeTimelineId: 'gone' }),
  'project ref divergence': () => store.setState({ project: { ...controller().getProject() } }),
  'playing': () => store.setState({ isPlaying: true }),
  'drag': () => store.setState(s => ({ drag: { ...s.drag, mode: 'move' } })),
  'before staging': () => store.setState(s => ({ drag: { ...s.drag, frameBefore: s.project.timeline } })),
  'after staging': () => store.setState(s => ({ drag: { ...s.drag, frameAfter: s.project.timeline } })),
  'scope staging': () => store.setState(s => ({ drag: { ...s.drag, frameScopeId: null } })),
  'marquee base': () => store.setState({ marqueeBaseIds: new Set<string>() }),
  'marquee anchor': () => store.setState({ marqueeAnchorIds: new Set<string>() }),
  'marker selected': () => store.setState({ selectedMarkerIds: new Set(['m']) }),
  'gap selected': () => store.setState({ selectedGap: { trackId: 'v1', startFrame: 70, endFrame: 100 } }),
  'in mark': () => { controller().getProject().timeline.inFrame = 0; },
  'out mark': () => { controller().getProject().timeline.outFrame = 70; },
  'unloaded': () => shell.setState({ isLoaded: false }),
  'dropped edit': () => shell.getState().recordDroppedSync('edit'),
  'shortcut help': () => ui.setState({ shortcutHelpOpen: true }),
  'caption preview': () => ui.setState({ captionPreviewEngaged: true }),
  'armed swap': () => media.setState({ armedSwap: { clipId: 'a', fingerprint: 'test' } }),
  'media selected': () => media.getState().adoptSelectionIds(['elsewhere']),
};
describe('root selection refusals', () => {
  it.each(Object.entries(invalidModel))('does not author with %s', (_label, change) => {
    change();
    unchanged(() => {
      expect(captureNestSelection()).toBeNull();
      expect(keyboard(key(workspace().doc.body))).toBeNull();
    });
  });
  it('refuses actual controller preview and an actually open child', () => {
    const c = controller();
    c.previewFrame(() => unchanged(() => expect(captureNestSelection()).toBeNull()));
    const receipt = c.nestClips(['a']);
    expect(store.getState().openCompoundClip(receipt.compoundClipId)).toBe(true);
    store.getState().selectClip('a');
    unchanged(() => expect(captureNestSelection()).toBeNull());
  });
});

it.each([
  ['untrusted', { isTrusted: false }], ['claimed', { defaultPrevented: true }], ['not cancelable', { cancelable: false }],
  ['composing', { isComposing: true }], ['keyup', { type: 'keyup' }], ['wrong key', { key: 'e' }],
  ['bare', { altKey: false }], ['with Ctrl', { ctrlKey: true }], ['with Meta', { metaKey: true }],
  ['with Shift', { shiftKey: true }], ['AltGraph', { getModifierState: () => true }],
] as const)('refuses %s key event', (_name, props) => {
  unchanged(() => expect(keyboard(key(workspace().doc.body, props))).toBeNull());
});

it('accepts body, document element and a visible timeline owner; rejects foreign, stale, hidden or editing focus', () => {
  const { doc, section, lane, grid } = workspace();
  for (const focus of [doc.body, doc.documentElement, lane]) {
    doc.activeElement = focus;
    expect(keyboard(key(focus))).not.toBeNull(); // unfocused, persistent Media grid alone is fine
  }
  const insideInput = doc.node('input', lane);
  const editable = doc.node('span', lane); editable.isContentEditable = true;
  const disabled = doc.node('button', lane, { disabled: '' });
  for (const focus of [insideInput, editable, disabled, grid, doc.node('button')]) {
    doc.activeElement = focus;
    expect(keyboard(key(focus))).toBeNull();
  }
  doc.activeElement = doc.body;
  expect(keyboard(key(lane))).toBeNull();
  const menu = doc.node('div', doc.body, { role: 'menu' });
  expect(keyboard(key(doc.body))).toBeNull();
  menu.style.display = 'none';
  expect(keyboard(key(doc.body))).not.toBeNull();
  const renaming = doc.node('input', doc.node('div', lane, { 'data-clip-id': 'a' }));
  expect(keyboard(key(doc.body))).toBeNull();
  renaming.parentElement = null;
  doc.focused = false;
  expect(keyboard(key(doc.body))).toBeNull();
  doc.focused = true;
  doc.body.style.userSelect = 'none';
  expect(keyboard(key(doc.body))).toBeNull();
  doc.body.style.userSelect = '';
  section.attrs.set('inert', '');
  expect(keyboard(key(doc.body))).toBeNull();
  section.attrs.delete('inert');
  section.rect.left = 1250; section.rect.right = 1500;
  expect(keyboard(key(doc.body))).toBeNull();
  section.parentElement = null;
  expect(keyboard(key(doc.body))).toBeNull();
});

it('pins keyboard owner and Default preset rather than authoring on a replacement or in FCP', () => {
  const { doc, lane } = workspace();
  const authority = keyboard(key(doc.body))!;
  doc.activeElement = lane;
  unchanged(() => expect(commitNestShortcut(authority)).toBe(false));
  ui.setState({ shortcutPreset: 'fcp' });
  expect(keyboard(key(lane))).toBeNull();
});

it.each([
  ['selected Set replacement', () => store.setState({ selectedClipIds: new Set(['a', 'b']) })],
  ['selected Set mutated', () => { store.getState().selectedClipIds.delete('a'); }],
  ['selected member replaced', () => { const r = controller().getProject().timeline; r.clips[0] = { ...r.clips[0] }; }],
  ['selected member moved in place', () => { controller().getClips()[0].startFrame++; }],
  ['track renamed in place', () => { controller().getTracks()[0].name += ' changed'; }],
  ['expanded target added', () => { const clips = controller().getClips(); clips[0].linkGroupId = clips[2].linkGroupId = 'pair'; }],
  ['undo changes history revision even at identical project ref', () => {
    const receipt = controller().nestClips(['a']);
    expect(receipt.compoundClipId).toBeTruthy();
    controller().undo();
  }],
  ['unhistoryed write changes', () => { controller().removeMedia('no-real-media'); }],
  ['forgotten history', () => { controller().forgetHistory(); }],
  ['shell reidentified', () => shell.setState({ name: 'Other fixture' })],
] as const)('rejects captured authority after %s, without undoing the intervening change', (_name, change) => {
  const { doc } = workspace();
  const authority = keyboard(key(doc.body))!;
  expect(authority).toBeTruthy();
  change();
  unchanged(() => {
    expect(nestSelectionIsCurrent(authority.model)).toBe(false);
    expect(commitNestShortcut(authority)).toBe(false);
  });
});
