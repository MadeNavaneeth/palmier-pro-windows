import { it, expect } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { EditorController } from '../../shared/editor/controller';
import { createEmptyProject } from '../../shared/types/project';
import { buildFfmpegArgs } from './export-args';
import { prepareFfmpegArgsForSpawn } from './ffmpeg-spawn-args';

const execFileAsync = promisify(execFile);
const WIDTH = 320;
const HEIGHT = 180;
const FPS = 30;
const PROCESS_TIMEOUT = 30_000;

const FIXTURE_FONT = 'fixture.ttf';

async function windowsFontFixture(tmpDir: string): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined;

  const readEnv = (name: string) =>
    Object.entries(process.env).find(([key]) => key.toUpperCase() === name)?.[1];
  const windowsRoot = readEnv('SYSTEMROOT') ?? readEnv('WINDIR');
  if (!windowsRoot || !path.isAbsolute(windowsRoot)) {
    throw new Error('Cannot locate the Windows system font directory');
  }

  const systemFonts = path.join(windowsRoot, 'Fonts');
  const candidates = [
    { file: 'arial.ttf', family: 'Arial' },
    { file: 'segoeui.ttf', family: 'Segoe UI' },
    { file: 'tahoma.ttf', family: 'Tahoma' },
  ];
  let selected: { file: string; family: string; source: string } | undefined;
  for (const candidate of candidates) {
    const source = path.join(systemFonts, candidate.file);
    try {
      if ((await fs.stat(source)).isFile()) {
        selected = { ...candidate, source };
        break;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  if (!selected) {
    throw new Error(`No expected test font found in ${systemFonts}`);
  }

  // Drawtext can open an explicit file directly through FreeType. Copy an
  // existing installed font locally to avoid the independent Windows runner
  // Fontconfig setup (and Windows path escaping inside a filter expression).
  await fs.copyFile(selected.source, path.join(tmpDir, FIXTURE_FONT));
  return selected.family;
}

async function runFfmpeg(args: string[], cwd?: string): Promise<void> {
  try {
    await execFileAsync('ffmpeg', args, {
      timeout: PROCESS_TIMEOUT,
      killSignal: 'SIGKILL',
      ...(cwd ? { cwd } : {}),
    });
  } catch (err) {
    const failure = err as {
      code?: number | string;
      signal?: string;
      killed?: boolean;
      stderr?: string;
    };
    const code = typeof failure.code === 'number'
      ? `${failure.code} (0x${(failure.code >>> 0).toString(16).padStart(8,'0')})`
      : failure.code ?? 'unknown';
    throw new Error(`FFmpeg failed: code=${code}, signal=${failure.signal ?? 'none'}, killed=${failure.killed ?? false}\n${failure.stderr ?? ''}\n${String(err)}`, { cause: err });
  }
}

function occupiedRowBands(pixels: Buffer): Array<{ first: number; last: number; left: number; right: number }> {
  expect(pixels.length).toBe(WIDTH * HEIGHT);
  const bands: Array<{ first: number; last: number; left: number; right: number }> = [];
  for (let y = 0; y < HEIGHT; y++) {
    let brightPixels = 0;
    let left = WIDTH;
    let right = -1;
    for (let x = 0; x < WIDTH; x++) {
      if (pixels[y * WIDTH + x]! > 128) {
        brightPixels++;
        left = Math.min(left, x);
        right = x;
      }
    }
    if (brightPixels < 2) continue;
    const previous = bands[bands.length - 1];
    if (previous && y === previous.last + 1) {
      previous.last = y;
      previous.left = Math.min(previous.left, left);
      previous.right = Math.max(previous.right, right);
    } else {
      bands.push({ first: y, last: y, left, right });
    }
  }
  return bands;
}

const cases = [
  { kind: 'title', text: 'MMMMMMMM\nII', script: false, bands: 2 },
  { kind: 'caption', text: 'MMMMMMMM\nII', script: true, bands: 2 },
  { kind: 'title', text: String.raw`MMMMMMMM\nII`, script: false, bands: 1 },
  { kind: 'caption', text: String.raw`MMMMMMMM\nII`, script: true, bands: 1 },
] as const;

it.each(cases)(
  'renders $kind through script=$script with $bands text rows',
  async ({ kind, text, script, bands }) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-multiline-export-'));
    let scriptDir: string | undefined;
    try {
      const fixtureFamily = await windowsFontFixture(tmpDir);
      const project = createEmptyProject();
      project.settings.width = WIDTH;
      project.settings.height = HEIGHT;
      project.settings.fps = FPS;
      const editor = new EditorController(project);
      const track = editor.getTracks().find((candidate) => candidate.type === 'video' && !candidate.locked);
      expect(track).toBeDefined();
      const clipId = kind === 'title'
        ? editor.addTitleClip({ trackId: track!.id, startFrame: 0, durationFrames: FPS, text })
        : editor.importSrt(track!.id, `1\n00:00:00,000 --> 00:00:01,000\n${text}\n\n`, 0)[0];
      expect(clipId).toBeTruthy();
      const clip = editor.getClips().find((candidate) => candidate.id === clipId);
      expect(clip?.type).toBe('title');
      expect(clip?.text).toBe(text);
      if (kind === 'caption') expect(clip?.captionGroupId).toBeTruthy();

      editor.applyClipProperties([clipId!], 'Set test title styling', (draft) => {
        draft.x = 0;
        draft.y = 0;
        draft.width = WIDTH;
        draft.height = HEIGHT;
        draft.titleAlign = 'center';
        draft.titleSizeRatio = 24 / HEIGHT;
        draft.titleColor = '#ffffff';
        draft.titleLineSpacing = 12;
        if (fixtureFamily !== undefined) draft.titleFontFamily = fixtureFamily;
        return true;
      });
      const outputPath = path.join(tmpDir, 'title.mp4');
      const args = buildFfmpegArgs(
        editor.getProject(), { outputPath, format: 'mp4', quality: 'draft' },
        WIDTH, HEIGHT, FPS, FPS,
      );
      const graphIndex = args.indexOf('-filter_complex');
      expect(graphIndex).toBeGreaterThanOrEqual(0);
      if (fixtureFamily !== undefined) {
        // Keep the application's generated text/options; only supply a known
        // test font file at the existing family option before real transport.
        // This tests multiline rendering, not OS font-family discovery.
        const fontOption = `:font='${fixtureFamily}'`;
        const graph = args[graphIndex + 1]!;
        expect(graph.split(fontOption)).toHaveLength(2);
        args[graphIndex + 1] = graph.replace(fontOption, `${fontOption}:fontfile=${FIXTURE_FONT}`);
      }
      const originalGraph = args[graphIndex + 1]!;

      // Exercise the real transport, including UTF-8 script writing.
      const prepared = await prepareFfmpegArgsForSpawn(args, script ? 0 : undefined);
      if (prepared.tempFile) scriptDir = path.dirname(prepared.tempFile);
      if (script) {
        expect(prepared.tempFile).toBeDefined();
        expect(await fs.readFile(prepared.tempFile!, 'utf8')).toBe(originalGraph);
      } else {
        expect(prepared.tempFile).toBeUndefined();
      }

      // Render the app-generated graph with only the explicit test font
      // dependency described above. The file's basename is relative to cwd.
      await runFfmpeg(
        ['-nostdin', '-hide_banner', '-loglevel', 'verbose', ...prepared.args],
        fixtureFamily !== undefined ? tmpDir : undefined,
      );
      const rawPath = path.join(tmpDir, 'frame.gray');
      await runFfmpeg([
        '-nostdin', '-hide_banner', '-loglevel', 'error',
        '-y', '-i', outputPath, '-frames:v', '1', '-f', 'rawvideo',
        '-pix_fmt', 'gray', rawPath,
      ]);
      const observed = occupiedRowBands(await fs.readFile(rawPath));
      expect(observed).toHaveLength(bands);
      for (const band of observed) expect(band.last - band.first + 1).toBeGreaterThan(5);
      if (bands === 2) {
        expect(observed[1]!.first - observed[0]!.last).toBeGreaterThan(4);
        // The wider MMMMMMMM must be above the narrower II, not swapped.
        expect(observed[0]!.right - observed[0]!.left)
          .toBeGreaterThan(observed[1]!.right - observed[1]!.left);
      }
    } finally {
      if (scriptDir) await fs.rm(scriptDir, { recursive: true, force: true, maxRetries: 3 });
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  2 * PROCESS_TIMEOUT + 5_000,
);
