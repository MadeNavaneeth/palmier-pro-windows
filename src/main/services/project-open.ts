/** Prepared project opens: no path or project mutation until one validated
 * selection is committed against the same sender, session and document.
 */
import { randomUUID } from 'crypto';
import { EditorController, sameProjectExceptPlayhead } from '../../shared/editor/controller';
import { migrateProject } from '../../shared/editor/migrations';
import type { Project } from '../../shared/types/project';
import { isUsableProjectSnapshot } from '../../shared/project/usable-snapshot';
import { getSessionForSender, NO_SESSION_ERROR, type Session, type SessionSender, type SessionWindow } from '../sessions';
import { isSessionFilePath, markSessionDocumentSwitch, sessionPathRevisionOf, sessionDocumentEpochOf, sessionProjectPathOf } from '../session-project-path';
import { readProjectFile } from './project-writer';
import { recordRecentProject } from './recent-projects';

const SUPERSEDED_OPEN = 'Project open was superseded. Please open the project again.';

interface PendingOpen {
  token: string;
  senderId: number;
  window: SessionWindow;
  revision: number;
  historyEpoch: number;
  historyRevision: number;
  original: Project;
  selected?: { filePath: string; project: Project };
}
const pendingOpens = new WeakMap<Session, PendingOpen>();

type OpenFailure = { success: false; error?: string; data?: null };
type OpenPreparation = OpenFailure | { success: true; data: string; path: string; openToken: string };
export type CommittedProjectOpen = OpenFailure | {
  success: true;
  session: Session;
  project: Project;
  data: string;
  path: string;
  documentEpoch: number;
  sessionPathReceipt: number;
};

function ownerMatches(session: Session, pending: PendingOpen, sender: SessionSender | null | undefined): boolean {
  return sender?.id === pending.senderId
    && getSessionForSender(sender) === session
    && session.windows.get(pending.senderId) === pending.window
    && !pending.window.isDestroyed();
}

function isCurrent(session: Session, pending: PendingOpen, sender: SessionSender | null | undefined): boolean {
  if (pendingOpens.get(session) !== pending || !ownerMatches(session, pending, sender)
    || sessionPathRevisionOf(session) !== pending.revision
    || session.controller.getHistoryEpoch() !== pending.historyEpoch
    || session.controller.getHistoryRevision() !== pending.historyRevision) return false;
  const live = session.controller.getProject();
  return sameProjectExceptPlayhead({ ...pending.original, updatedAt: live.updatedAt }, live);
}

function retire(session: Session, pending: PendingOpen): void {
  if (pendingOpens.get(session) === pending) pendingOpens.delete(session);
}

/** chooseFile is owned by main (native picker or explicitly checked recent). */
export async function prepareProjectOpen(
  sender: SessionSender | null | undefined,
  chooseFile: () => Promise<string | null>,
  baseline: unknown,
): Promise<OpenPreparation> {
  const session = getSessionForSender(sender);
  const window = sender && session?.windows.get(sender.id);
  if (!sender || !session || !window || window.isDestroyed()) return { success: false, error: NO_SESSION_ERROR };
  if (typeof baseline !== 'object' || baseline === null || Array.isArray(baseline)) {
    return { success: false, error: 'Invalid project open baseline.' };
  }
  const expected = baseline as { documentEpoch?: unknown; filePath?: unknown; data?: unknown };
  const live = session.controller.getProject();
  try {
    if (typeof expected.data !== 'string' || typeof expected.documentEpoch !== 'number'
      || !Number.isSafeInteger(expected.documentEpoch) || expected.documentEpoch < 0
      || expected.documentEpoch !== sessionDocumentEpochOf(session)
      || expected.filePath !== sessionProjectPathOf(session)
      || !sameProjectExceptPlayhead({ ...(JSON.parse(expected.data) as Project), updatedAt: live.updatedAt }, live)) {
      return { success: false, error: SUPERSEDED_OPEN };
    }
  } catch {
    return { success: false, error: 'Invalid project open baseline.' };
  }
  const pending: PendingOpen = {
    token: randomUUID(),
    senderId: sender.id,
    window,
    revision: sessionPathRevisionOf(session),
    historyEpoch: session.controller.getHistoryEpoch(),
    historyRevision: session.controller.getHistoryRevision(),
    original: JSON.parse(session.controller.serialize()) as Project,
  };
  // One pending request per session; a newer picker supersedes an older one
  // even if its own selection is later cancelled or invalid.
  pendingOpens.set(session, pending);
  try {
    const filePath = await chooseFile();
    if (filePath === null) {
      retire(session, pending);
      return { success: false, data: null };
    }
    if (!isSessionFilePath(filePath)) throw new Error('Invalid project file path.');
    if (!isCurrent(session, pending, sender)) throw new Error(SUPERSEDED_OPEN);
    const content = await readProjectFile(filePath);
    if (!isCurrent(session, pending, sender)) throw new Error(SUPERSEDED_OPEN);
    const project = validateOpenedProject(content);
    pending.selected = { filePath, project };
    // Original bytes remain the public prepared-read response; the isolated
    // validated, migrated project is retained only for the one atomic commit.
    return { success: true, data: content, path: filePath, openToken: pending.token };
  } catch (error: unknown) {
    retire(session, pending);
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Retire a selected token the renderer will not adopt; never cancel a newer
 * request or one owned by another window. */
export function discardPreparedProjectOpen(
  sender: SessionSender | null | undefined, token: unknown,
): { success: boolean } {
  const session = getSessionForSender(sender);
  const pending = session && pendingOpens.get(session);
  if (!session || !pending || pending.token !== token || !ownerMatches(session, pending, sender)) {
    return { success: false };
  }
  retire(session, pending);
  return { success: true };
}

/** Atomic main-side commit; there must be no await between the last check,
 * controller replacement, path/epoch change and recent record. */
export function commitPreparedProjectOpen(
  sender: SessionSender | null | undefined, token: unknown,
): CommittedProjectOpen {
  const session = getSessionForSender(sender);
  if (!session) return { success: false, error: NO_SESSION_ERROR };
  const pending = pendingOpens.get(session);
  if (!pending || pending.token !== token || !ownerMatches(session, pending, sender)) {
    return { success: false, error: SUPERSEDED_OPEN };
  }
  if (!pending.selected || !isCurrent(session, pending, sender)) {
    retire(session, pending);
    return { success: false, error: SUPERSEDED_OPEN };
  }
  retire(session, pending);
  const { filePath, project } = pending.selected;
  try {
    session.controller.loadProject(project);
  } catch (error: unknown) {
    // loadProject's normalizers run before assignment and history clear.
    // After that clear, only notification can throw; the project has
    // already been replaced and must still receive its correct path.
    if (session.controller.getHistoryEpoch() === pending.historyEpoch) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
    console.warn('[project] Project opened but a document listener failed:', error);
  }
  const documentEpoch = markSessionDocumentSwitch(session, filePath);
  recordRecentProject(filePath);
  const current = session.controller.getProject();
  return {
    success: true,
    session,
    project: current,
    data: session.controller.serialize(),
    path: filePath,
    documentEpoch,
    sessionPathReceipt: sessionPathRevisionOf(session),
  };
}

/** Check the current core document shape and exercise the editor's load path.
 * Do not rewrite original bytes or apply edit-time caps to legacy projects.
 * Optional feature fields remain the responsibility of the normalizers.
 */
function validateOpenedProject(content: string): Project {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  const positive = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0;
  const records = (value: unknown): boolean => Array.isArray(value) && value.every(isRecord);
  const raw: unknown = JSON.parse(content);
  if (!isRecord(raw)) throw new Error('Invalid Palmier project document.');
  const project = migrateProject(raw);
  const { settings, timeline } = project;
  if (
    typeof project.name !== 'string' || !isRecord(settings) ||
    !positive(settings.width) || !positive(settings.height) ||
    !positive(settings.fps) || !positive(settings.sampleRate) ||
    typeof settings.backgroundColor !== 'string' ||
    !records(project.media) || !isRecord(timeline) ||
    !records(timeline.tracks) || !records(timeline.clips) ||
    typeof timeline.playheadFrame !== 'number' ||
    !Number.isFinite(timeline.playheadFrame) || timeline.playheadFrame < 0
  ) {
    throw new Error('Invalid Palmier project document.');
  }
  // This isolated controller uses the same normalizers as an actual load,
  // without mutating the live editor or registering a new session.
  const normalized = new EditorController(project as unknown as Project).getProject();
  if (!isUsableProjectSnapshot(normalized)) throw new Error('Invalid Palmier project document.');
  return normalized;
}
