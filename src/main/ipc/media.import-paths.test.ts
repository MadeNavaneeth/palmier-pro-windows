/** Actual preload + main import handlers, real filesystem classification.
 * Only the media probe is simulated; no FFmpeg binary or real video fixture
 * is needed to test each path's result and the shared readable skip summary.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { PalmierAPI } from '../../preload/index';
import type * as ProbeModule from '../media/probe';
import { formatImportErrors } from '../../shared/media/import-summary';

type Handler = (event: { sender: { id: number } }, ...args: unknown[]) => unknown;
type ImportResult = { success: boolean; files: ProbeModule.MediaProbeResult[]; errors: string[] };
const state = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  exposed: new Map<string, unknown>(),
  invocations: [] as unknown[][],
  openPaths: [] as string[],
  dir: '',
  probe: vi.fn<(filePath: string) => Promise<ProbeModule.MediaProbeResult>>(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => state.handlers.set(channel, handler) },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => {
      state.invocations.push([channel, ...args]);
      const handler = state.handlers.get(channel);
      if (!handler) throw new Error(`Missing handler: ${channel}`);
      return handler({ sender: { id:1 } }, ...args);
    },
  },
  contextBridge: { exposeInMainWorld: (key: string, api: unknown) => state.exposed.set(key, api) },
  dialog: { showOpenDialog: async () => ({ canceled:false, filePaths:state.openPaths }) },
  BrowserWindow: { getFocusedWindow: () => null },
  app: { getPath: () => state.dir },
  webUtils: { getPathForFile: () => '' },
}));
vi.mock('../media/probe', async importOriginal => ({
  ...(await importOriginal<typeof ProbeModule>()),
  probeMedia: state.probe,
}));

const { registerMediaHandlers } = await import('./media');
await import('../../preload/index');
const api = state.exposed.get('palmier') as PalmierAPI;

beforeAll(() => { registerMediaHandlers(); });
beforeEach(async () => {
  state.dir = await fs.mkdtemp(path.join(os.tmpdir(),'palmier-media-import-'));
  state.invocations.length=0; state.openPaths=[];
  state.probe.mockReset();
  state.probe.mockImplementation(async filePath => ({
    path:filePath, filename:path.basename(filePath), type:'video', duration:1, fileSize:1,
  }));
});
afterEach(async () => { await fs.rm(state.dir,{recursive:true,force:true}); });

async function touch(...parts: string[]): Promise<string> {
  const filePath=path.join(state.dir,...parts);
  await fs.mkdir(path.dirname(filePath),{recursive:true});
  await fs.writeFile(filePath,'');
  return filePath;
}

describe('real media import skip reporting', () => {
  it('keeps a successful picker import and names the missing selected media without probing it', async () => {
    const good=await touch('good.mp4');
    const missing=path.join(state.dir,'missing.mp4');
    state.openPaths=[good,missing];
    const result=await api.media.import() as ImportResult;
    expect(state.invocations[0]).toEqual(['media:import']);
    expect(result.success).toBe(true);
    expect(result.files.map(f=>f.path)).toEqual([good]);
    expect(state.probe).toHaveBeenCalledTimes(1);
    expect(state.probe).toHaveBeenCalledWith(good);
    expect(result.errors).toEqual(['Could not access file missing.mp4']);
    expect(formatImportErrors(result.errors)).toBe('Could not access file missing.mp4');
  });

  it('returns a readable refusal for a vanished drop', async () => {
    const missing=path.join(state.dir,'gone.wav');
    const result=await api.media.importPaths([missing]) as ImportResult;
    expect(state.invocations[0]).toEqual(['media:import-paths',[missing]]);
    expect(result).toEqual({success:false,files:[],errors:['Could not access file gone.wav']});
    expect(state.probe).not.toHaveBeenCalled();
  });

  it('names the unsupported item in an otherwise unusable dropped folder', async () => {
    await touch('nonmedia','nested','notes.txt');
    const result=await api.media.importPaths([path.join(state.dir,'nonmedia')]) as ImportResult;
    expect(result).toEqual({success:false,files:[],errors:['notes.txt is not a supported media file']});
    expect(formatImportErrors(result.errors)).toContain('notes.txt');
    expect(state.probe).not.toHaveBeenCalled();
  });

  it('keeps camera sidecar noise out of a successful media import', async () => {
    const video=await touch('camera','clip.mp4');
    await touch('camera','clip.thm');
    await touch('camera','notes.txt');
    const result=await api.media.importPaths([path.join(state.dir,'camera')]) as ImportResult;
    expect(result.success).toBe(true);
    expect(result.files.map(f=>f.path)).toEqual([video]);
    expect(result.errors).toEqual([]);
    expect(state.probe).toHaveBeenCalledTimes(1);
  });

  it('keeps the existing real probe-failure reporting rather than replacing it with sidecar warnings', async () => {
    const broken=await touch('camera-bad','broken.mp4');
    await touch('camera-bad','broken.thm');
    state.probe.mockRejectedValueOnce(new Error('Synthetic invalid media'));
    const result=await api.media.importPaths([path.join(state.dir,'camera-bad')]) as ImportResult;
    expect(result).toEqual({success:false,files:[],errors:['Could not import broken.mp4']});
    expect(state.probe).toHaveBeenCalledTimes(1);
    expect(state.probe).toHaveBeenCalledWith(broken);
  });
});
