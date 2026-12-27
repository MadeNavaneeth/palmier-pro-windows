import { beforeEach, describe, it, expect, vi } from 'vitest';
import { EditorController } from '../../shared/editor/controller';
import { ToolExecutor } from './executor';
import { resetSilenceSettingsCache } from '../media/silence-settings';

const { detect } = vi.hoisted(() => ({ detect: vi.fn() }));
vi.mock('../media/audio-envelope', () => ({ detectSilenceForFile: detect }));
const spans = [{ startSec: 2, endSec: 4 }];
function fixture() {
  const editor = new EditorController();
  for (const [id, path] of [['assetA', 'A:/old.wav'], ['assetB', 'B:/other.wav']]) {
    editor.addMedia({ id, path, filename: path, type: 'audio', duration: 600, fileSize: 1, addedAt: '2026-12-27T00:00:00Z' });
  }
  const a = editor.addClip({ assetId: 'assetA', trackId: 'a1', startFrame: 0, durationFrames: 300 }) as string;
  const b = editor.addClip({ assetId: 'assetB', trackId: 'a1', startFrame: 300, durationFrames: 300 }) as string;
  return { editor, a, b, executor: new ToolExecutor(editor) };
}
function waitForDetection(callNumber: number) {
  let release!: (value: typeof spans) => void;
  let began!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const pending = new Promise<typeof spans>(resolve => { release = resolve; });
  let calls = 0;
  detect.mockImplementation(async () => {
    if (++calls !== callNumber) return spans;
    began();
    return pending;
  });
  return { started, release: () => release(spans) };
}
beforeEach(() => { detect.mockReset(); resetSilenceSettingsCache(); });
const modes = ['legacy', 'scoped', 'whole'] as const;
function argsFor(mode: typeof modes[number], a: string, b: string) {
  return mode === 'legacy' ? { clipId: a } : mode === 'scoped' ? { clipIds: [a, b] } : {};
}
describe.each(modes)('remove_silence %s async guard', (mode) => {
  it.each(['switch', 'identical reopen', 'move'] as const)('refuses %s during detection without changing the edited project/history', async (change) => {
    const { editor, a, b, executor } = fixture();
    const gate = waitForDetection(mode === 'legacy' ? 1 : 2);
    const pending = executor.execute('remove_silence', argsFor(mode, a, b));
    await gate.started;
    if (change === 'switch' || change === 'identical reopen') {
      const next = structuredClone(editor.getProject());
      if (change === 'switch') { next.name = 'Different project'; next.media[0]!.path = 'C:/new.wav'; }
      editor.loadProject(next);
    } else editor.moveClip(a, 30);
    const snapshot = editor.serialize();
    const undo = editor.getUndoEntryId();
    gate.release();
    expect(await pending).toMatchObject({ success: false, error: expect.stringContaining('no cuts were applied') });
    expect(editor.serialize()).toBe(snapshot);
    expect(editor.getUndoEntryId()).toBe(undo);
  });
  it('still cuts when only the playhead and marks changed', async () => {
    const { editor, a, b, executor } = fixture();
    const gate = waitForDetection(mode === 'legacy' ? 1 : 2);
    const pending = executor.execute('remove_silence', argsFor(mode, a, b));
    await gate.started;
    editor.setPlayhead(200);
    editor.setMarkedRange(1, 20);
    gate.release();
    expect(await pending).toMatchObject({ success: true, data: { removed: mode === 'legacy' ? 1 : 2 } });
    expect(editor.getPlayhead()).toBe(200);
  });
});
it('refuses navigation to a different timeline during legacy detection', async () => {
  const { editor, a, b, executor } = fixture();
  const nest = editor.nestClips([b], { name: 'Nested' });
  const gate = waitForDetection(1);
  const pending = executor.execute('remove_silence', { clipId: a });
  await gate.started;
  editor.openCompoundClip(nest.compoundClipId);
  const snapshot = editor.serialize();
  const undo = editor.getUndoEntryId();
  gate.release();
  expect(await pending).toMatchObject({ success: false, error: expect.stringContaining('no cuts were applied') });
  expect(editor.serialize()).toBe(snapshot);
  expect(editor.getUndoEntryId()).toBe(undo);
});
