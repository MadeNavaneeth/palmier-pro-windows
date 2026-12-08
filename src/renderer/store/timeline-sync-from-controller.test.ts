/**
 * A silent adoption replaces the project without a controller notification,
 * so the store has to refresh everything the notification would have carried.
 * Leaving the scope fields behind showed the old breadcrumb over the root
 * timeline after an undo closed a nested scope.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTimelineStore } from './timeline';
import type { TimelineBreadcrumb } from '../../shared/editor/compound';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('syncFromController', () => {
  it('refreshes the project together with the active scope and breadcrumbs', () => {
    const controller = useTimelineStore.getState().controller;
    const adopted = { ...controller.getProject(), name: 'Adopted' };
    const breadcrumbs: TimelineBreadcrumb[] = [{ id: 'nested-1', name: 'Nested' }];
    vi.spyOn(controller, 'getProject').mockReturnValue(adopted);
    vi.spyOn(controller, 'getActiveTimelineId').mockReturnValue('nested-1');
    vi.spyOn(controller, 'getTimelineBreadcrumbs').mockReturnValue(breadcrumbs);

    useTimelineStore.getState().syncFromController();

    const state = useTimelineStore.getState();
    expect(state.project.name).toBe('Adopted');
    expect(state.activeTimelineId).toBe('nested-1');
    expect(state.timelinePath).toEqual(breadcrumbs);
  });
});
