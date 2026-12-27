import { describe, expect, it } from 'vitest';
import { EditorController } from '../editor/controller';
import { applyFcpxmlPlan } from './apply';
import { exportFcpxml } from './exporter';
import { parseFcpxml, type ParsedFcpxml } from './importer';

// The public last-GPL exporter (FCPXMLExporter.swift:330–352, 731–757)
// writes sequence → spine → ONE zero-origin Timeline gap, its flat story
// children, and media-rep original-media resources. Use synthetic assets.
const resources = '<resources><format id="r1" frameDuration="1/30s" width="1920" height="1080"/>'
  + '<asset id="r2" name="synthetic.mp4" start="0s" duration="10s" hasVideo="1" videoSources="1" format="r1">'
  + '<media-rep kind="original-media" src="file:///X:/synthetic.mp4"/></asset>'
  + '<asset id="r3" name="silent.wav" start="0s" duration="10s" hasAudio="1" audioSources="1" audioChannels="2" audioRate="48000">'
  + '<media-rep kind="original-media" src="file:///X:/silent.wav"/></asset>'
  + '<effect id="titleBasic" name="Basic Title" uid=".../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti"/>'
  + '</resources>';
const picture = '<asset-clip ref="r2" name="Shot" lane="1" offset="2s" start="1s" duration="3s" enabled="1">'
  + '<adjust-conform type="fit"/></asset-clip>';
const audio = '<asset-clip ref="r3" name="Sound" lane="-1" offset="1s" start="0s" duration="2s" enabled="1">'
  + '<adjust-volume amount="-6dB"/></asset-clip>';
const title = '<title ref="titleBasic" name="Label" lane="2" offset="0s" start="0s" duration="1s" enabled="1">'
  + '<text><text-style ref="textStyle1">Label</text-style></text>'
  + '<text-style-def id="textStyle1"><text-style font="Verdana" fontSize="72" fontColor="#FFFFFF" alignment="CENTER"/></text-style-def></title>';
const nested = '<media id="nest1" name="Nested"><sequence format="r1" duration="5s" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">'
  + '<spine><gap name="Timeline" offset="0s" start="0s" duration="5s">'
  + '<asset-clip ref="r2" name="Nested shot" lane="1" offset="0s" start="1s" duration="2s"/>'
  + '</gap></spine></sequence></media>';
const reference = '<ref-clip ref="nest1" name="Nested" lane="3" offset="1s" start="1s" duration="2s" enabled="1"><adjust-conform type="fit"/></ref-clip>';

function gap(children: string, attrs = 'name="Timeline" offset="0s" start="0s" duration="5s"'): string {
  return '<gap ' + attrs + '>' + children + '</gap>';
}
function document(body: string, extraResources = ''): string {
  return '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE fcpxml><fcpxml version="1.10">'
    + resources.replace('</resources>', extraResources + '</resources>')
    + '<library><event name="Palmier Export"><project name="Test">'
    + '<sequence format="r1" duration="5s" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">'
    + '<spine>\n' + body + '\n</spine></sequence></project></event></library></fcpxml>';
}
function seededEditor() {
  const editor = new EditorController();
  editor.addMedia({
    id: 'v', path: 'X:/synthetic.mp4', filename: 'synthetic.mp4', type: 'video',
    duration: 300, width: 1920, height: 1080, fileSize: 1, addedAt: '2026-01-01T00:00:00.000Z',
  });
  editor.addMedia({
    id: 'a', path: 'X:/silent.wav', filename: 'silent.wav', type: 'audio',
    duration: 300, fileSize: 1, addedAt: '2026-01-01T00:00:00.000Z',
  });
  return editor;
}
function materialize(plan: ParsedFcpxml) {
  const editor = seededEditor();
  const result = applyFcpxmlPlan(editor, plan, new Map([
    ['X:/synthetic.mp4', 'v'], ['X:/silent.wav', 'a'],
  ]));
  return { editor, result };
}
function hasGapNote(plan: ParsedFcpxml): boolean {
  return plan.unsupported.some((note) => note.includes('noncanonical spine gap'));
}

describe('FCPXML root Timeline gap from public GPL Palmier (#154)', () => {
  it('imports and places actual upstream-shaped zero-origin picture, audio and title', () => {
    const plan = parseFcpxml(document(gap(picture + audio + title)));
    expect(plan.assets).toHaveLength(2);
    expect(plan.clips).toEqual([
      expect.objectContaining({ kind: 'video', lane: 1, startFrame: 60, durationFrames: 90, sourceInFrame: 30 }),
      expect.objectContaining({ kind: 'audio', lane: -1, startFrame: 30, durationFrames: 60, sourceInFrame: 0 }),
      expect.objectContaining({ kind: 'title', lane: 2, startFrame: 0, durationFrames: 30, text: 'Label' }),
    ]);
    expect(hasGapNote(plan)).toBe(false);
    const { editor, result } = materialize(plan);
    expect(result).toMatchObject({ placedClips: 2, titles: 1, skippedOffline: 0 });
    const [shot, sound, caption] = editor.getClips();
    expect(shot).toMatchObject({ type: 'video', startFrame: 60, durationFrames: 90, inPoint: 30, outPoint: 120 });
    expect(sound).toMatchObject({ type: 'audio', startFrame: 30, durationFrames: 60, inPoint: 0, outPoint: 60 });
    expect(sound.volume).toBeCloseTo(Math.pow(10, -6 / 20), 6);
    expect(caption).toMatchObject({ type: 'title', startFrame: 0, durationFrames: 30, text: 'Label' });
    expect(caption.trackId).not.toBe(shot.trackId);
  });

  it.each(['wrapped', 'flat'])('preserves existing compound graph and source window in a %s root', (mode) => {
    const body = picture + reference;
    const plan = parseFcpxml(document(mode === 'wrapped' ? gap(body) : body, nested));
    expect(plan.clips).toHaveLength(2);
    expect(plan.sequences).toHaveLength(1);
    expect(plan.sequences?.[0].clips).toEqual([expect.objectContaining({ label: 'Nested shot', sourceInFrame: 30, durationFrames: 60 })]);
    expect(plan.clips[1]).toMatchObject({ compoundSequenceRef: 'nest1', startFrame: 30, sourceInFrame: 30, durationFrames: 60 });
    const { editor, result } = materialize(plan);
    expect(result.placedClips).toBe(2);
    expect(editor.getClips()[1]).toMatchObject({ type: 'compound', startFrame: 30, inPoint: 30, durationFrames: 60 });
  });

  it('keeps an audio-lane compound carrier on an audio track', () => {
    const plan = parseFcpxml(document(gap(reference.replace('lane="3"', 'lane="-3"')), nested));
    expect(plan.clips).toEqual([expect.objectContaining({ compoundSequenceRef: 'nest1', lane: -3 })]);
    const { editor, result } = materialize(plan);
    expect(result.placedClips).toBe(1);
    const clip = editor.getClips()[0];
    expect(clip).toMatchObject({ type: 'compound', startFrame: 30, inPoint: 30, durationFrames: 60 });
    expect(editor.getTracks().find((track) => track.id === clip.trackId)?.type).toBe('audio');
  });

  it.each([
    title.replace('lane="2"', 'lane="-2"'),
    picture.replaceAll('asset-clip', 'video').replace('lane="1"', 'lane="-1"'),
    picture.replace('lane="1"', 'lane="-1"'),
    audio.replace('lane="-1"', 'lane="1"'),
  ])('reports a wrapped story whose lane sign contradicts its media type', (body) => {
    const plan = parseFcpxml(document(gap(body)));
    expect(plan.clips).toEqual([]);
    expect(plan.unsupported.join('\n')).toContain('lane sign inconsistent with its media type');
  });

  it('preserves quoted > in a complete self-closing story before a paired sibling', () => {
    const first = picture.replace('name="Shot"', 'name="A > B"')
      .replace('enabled="1"><adjust-conform type="fit"/></asset-clip>', 'enabled="1"/>')
      .replace('offset="2s"', 'offset="0s"')
      .replace('duration="3s"', 'duration="1s"');
    const plan = parseFcpxml(document(gap(first + picture)));
    expect(plan.clips).toEqual([expect.objectContaining({ label: 'A > B' }), expect.objectContaining({ label: 'Shot' })]);
    expect(materialize(plan).result.placedClips).toBe(2);
  });

  it.each(['asset-clip:foreign', 'asset-clip.foreign'])('refuses an unknown complete element name %s', (kind) => {
    const story = picture.replace('<asset-clip', '<' + kind)
      .replace('enabled="1"><adjust-conform type="fit"/></asset-clip>', 'enabled="1"/>');
    const plan = parseFcpxml(document(gap(story)));
    expect(plan.clips).toEqual([]);
    expect(hasGapNote(plan)).toBe(true);
  });

  it.each([
    picture.replace('lane="1"', 'otherlane="1"'),
    picture.replace('lane="1"', 'otherlane="9" lane="1"'),
    picture.replace('lane="1"', 'lane="1" lane="1"'),
  ])('does not interpret a missing, conflicting or duplicate story attribute as the required lane', (story) => {
    const plan = parseFcpxml(document(gap(story)));
    expect(plan.clips).toEqual([]);
    expect(hasGapNote(plan)).toBe(true);
  });

  it('does not interpret an aliased wrapper name as the Palmier Timeline gap', () => {
    const plan = parseFcpxml(document(gap(picture, 'othername="Timeline" offset="0s" start="0s" duration="5s"')));
    expect(plan.clips).toEqual([]);
    expect(hasGapNote(plan)).toBe(true);
  });

  it('refuses a root gap with mismatched closing tag names', () => {
    const plan = parseFcpxml(document(gap(picture.replace('<adjust-conform type="fit"/>', '<adjust-conform type="fit"></wrong>'))));
    expect(plan.clips).toEqual([]);
    expect(plan.unsupported.join('\n')).toContain('malformed XML');
  });

  it.each([
    gap('<spine>' + picture + '</spine>'),
    gap('<transition name="Unsupported" offset="0s" duration="1s"/>'),
  ])('retains a valid root sibling beyond an unsupported occupied gap', (occupied) => {
    const plan = parseFcpxml(document(occupied + audio));
    expect(plan.clips).toEqual([expect.objectContaining({ kind: 'audio', label: 'Sound' })]);
    expect(hasGapNote(plan)).toBe(true);
  });

  it('refuses a still-image story referencing a known audio-only resource', () => {
    const plan = parseFcpxml(document(gap(audio.replaceAll('asset-clip', 'video').replace('lane="-1"', 'lane="1"'))));
    expect(plan.clips).toEqual([]);
    expect(plan.unsupported.join('\n')).toContain('lane sign inconsistent');
  });

  it('retains a matching audio-only compound lane and reports independent stream selection loss', () => {
    const selection = reference.replace('enabled="1"', 'enabled="1" srcEnable="audio"');
    const plan = parseFcpxml(document(gap(selection.replace('lane="3"', 'lane="-3"')), nested));
    expect(materialize(plan).result.placedClips).toBe(1);
    expect(plan.unsupported.join('\n')).toContain('source-enable selection');
    const wrongSign = parseFcpxml(document(gap(selection), nested));
    expect(wrongSign.clips).toEqual([]);
    expect(wrongSign.unsupported.join('\n')).toContain('inconsistent lane sign');
  });

  it.each(['comment', 'CDATA', 'processing instruction'])('does not select an apparent gap spine in opaque %s text', (kind) => {
    const fakeSpine = '<spine>' + gap(picture) + '</spine>';
    const opaque = kind === 'comment' ? '<!-- ' + fakeSpine + ' -->'
      : kind === 'CDATA' ? '<![CDATA[' + fakeSpine + ']]>'
        : '<?fake ' + fakeSpine + '?>';
    const xml = document(audio).replace('<spine>\n', opaque + '<spine>\n');
    const plan = parseFcpxml(xml);
    expect(plan.clips).toEqual([expect.objectContaining({ kind: 'audio', label: 'Sound' })]);
    expect(materialize(plan).result.placedClips).toBe(1);
  });

  it.each(['comment', 'CDATA', 'processing instruction'])('does not select a later apparent gap project in opaque %s text', (kind) => {
    const fakeProject = '<project name="Fake"><sequence><spine>' + gap(picture) + '</spine></sequence></project>';
    const opaque = kind === 'comment' ? '<!-- ' + fakeProject + ' -->'
      : kind === 'CDATA' ? '<![CDATA[' + fakeProject + ']]>'
        : '<?fake ' + fakeProject + '?>';
    const xml = document(audio).replace('</event>', opaque + '</event>');
    const plan = parseFcpxml(xml);
    expect(plan.clips).toEqual([expect.objectContaining({ kind: 'audio', label: 'Sound' })]);
    expect(materialize(plan).result.placedClips).toBe(1);
  });

  it('does not author a story inside an opaque apparent gap in the real spine', () => {
    const plan = parseFcpxml(document('<!-- ' + gap(picture) + ' -->' + audio));
    expect(plan.clips).toEqual([expect.objectContaining({ kind: 'audio', label: 'Sound' })]);
  });

  it('refuses an apparent gap when the project has ambiguous direct spines', () => {
    const xml = document(gap(picture)).replace('</spine>', '</spine><spine>' + audio + '</spine>');
    const plan = parseFcpxml(xml);
    expect(plan.clips).toEqual([]);
    expect(plan.unsupported.join('\n')).toContain('no unambiguous direct spine');
  });

  it('leaves the real Windows flat exporter/parser/controller path unchanged', () => {
    const source = seededEditor();
    const id = source.addClip({ assetId: 'v', trackId: 'v1', startFrame: 60, durationFrames: 90 });
    source.trimClip(id, 30, 120);
    const plan = parseFcpxml(exportFcpxml(source.getProject()));
    expect(plan.clips).toEqual([expect.objectContaining({ kind: 'video', lane: 0, startFrame: 60, durationFrames: 90, sourceInFrame: 30 })]);
    expect(hasGapNote(plan)).toBe(false);
    const { editor, result } = materialize(plan);
    expect(result.placedClips).toBe(1);
    expect(editor.getClips()[0]).toMatchObject({ startFrame: 60, durationFrames: 90, inPoint: 30, outPoint: 120 });
  });

  it('keeps flat story timing and ordinary empty gaps without reporting them', () => {
    const plan = parseFcpxml(document('<gap offset="0s" duration="1s"/>' + picture
      + '<gap offset="1s" duration="1s"></gap>'));
    expect(plan.clips).toEqual([expect.objectContaining({ label: 'Shot', lane: 1, startFrame: 60 })]);
    expect(hasGapNote(plan)).toBe(false);
  });

  it.each([
    'name="Timeline" offset="1s" start="0s" duration="5s"',
    'name="Timeline" offset="0s" start="1s" duration="5s"',
    'name="Timeline" offset="0s" duration="5s"',
    'name="Other" offset="0s" start="0s" duration="5s"',
  ])('does not guess a foreign or nonzero gap origin (%s)', (attrs) => {
    const plan = parseFcpxml(document(gap(picture, attrs)));
    expect(plan.clips).toEqual([]);
    expect(hasGapNote(plan)).toBe(true);
  });

  it.each(['before', 'after', 'nested'])('keeps a true root sibling around a noncanonical occupied gap (%s)', (mode) => {
    const occupied = mode === 'nested' ? gap(gap(picture) + picture) : gap(picture);
    const plan = parseFcpxml(document(mode === 'before' ? audio + occupied : occupied + audio));
    expect(plan.clips).toEqual([expect.objectContaining({ kind: 'audio', label: 'Sound', startFrame: 30 })]);
    expect(hasGapNote(plan)).toBe(true);
  });

  it.each([
    gap(gap(picture) + picture),
    gap(picture.replace('</asset-clip>', audio + '</asset-clip>')),
    gap('<spine>' + picture + '</spine>'),
  ])('does not flatten nested or anchored story layers in a gap', (body) => {
    const plan = parseFcpxml(document(body));
    expect(plan.clips).toEqual([]);
    expect(hasGapNote(plan)).toBe(true);
  });

  it.each([
    ['offset="2s"', 'offset="3s"'],
    ['offset="2s"', 'offset="-1s"'],
    ['duration="3s"', 'duration="0s"'],
    ['lane="1"', 'lane="1000000000"'],
    ['lane="1"', 'lane="1.5"'],
    ['lane="1"', 'lane="0"'],
    ['start="1s"', 'start="-1s"'],
  ])('refuses invalid wrapped timing/lanes (%s -> %s)', (from, to) => {
    const plan = parseFcpxml(document(gap(picture.replace(from, to))));
    expect(plan.clips).toEqual([]);
    expect(hasGapNote(plan)).toBe(true);
    if (to === 'lane="1000000000"') {
      expect(plan.unsupported.join('\n')).toContain('magnitude at most 512');
    }
  });
});
