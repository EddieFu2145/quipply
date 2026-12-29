import { describe, expect, it } from 'vitest';
import {
  pruneReadySelection,
  resolvePickedIds,
  selectAllReady,
  toggleReadyJob,
  uncheckAllReady,
  type ReadySelection,
} from '../web/src/pages/applying/ready-store';

const EMPTY: ReadySelection = { v: 1, selected: null, seen: [] };

describe('Ready to fill selection persistence', () => {
  it('defaults to selecting up to perClick jobs before any explicit edit', () => {
    const picked = resolvePickedIds([1, 2, 3, 4], 2, EMPTY);
    expect([...picked]).toEqual([1, 2]);
  });

  it('keeps all jobs unchecked once every checkmark is removed, even when more than perClick exist', () => {
    const ids = [1, 2, 3, 4];
    let state = toggleReadyJob(EMPTY, ids, 2, 1);
    expect([...resolvePickedIds(ids, 2, state)]).toEqual([2]);

    state = toggleReadyJob(state, ids, 2, 2);
    expect([...resolvePickedIds(ids, 2, state)]).toEqual([]);
    // Simulating leaving the page and coming back with the same jobs: 3 & 4 stay unchecked.
    expect([...resolvePickedIds(ids, 2, state)]).toEqual([]);
  });

  it('supports Uncheck all and Select all while keeping jobs in the tray', () => {
    const ids = [10, 20, 30];
    const unchecked = uncheckAllReady(EMPTY, ids);
    expect([...resolvePickedIds(ids, 25, unchecked)]).toEqual([]);

    const selected = selectAllReady(unchecked, ids, 2);
    expect([...resolvePickedIds(ids, 2, selected)]).toEqual([10, 20]);
  });

  it('auto-checks only newly added jobs without re-checking previously unchecked ones', () => {
    const state = uncheckAllReady(EMPTY, [1, 2, 3]);
    const picked = resolvePickedIds([1, 2, 3, 4], 25, state);
    expect([...picked]).toEqual([4]);
  });

  it('keeps remaining jobs unchecked when one job is removed or submitted', () => {
    const ids = [1, 2, 3];
    const unchecked = uncheckAllReady(EMPTY, ids);
    const afterRemove = pruneReadySelection(unchecked, [2]);
    expect([...resolvePickedIds([1, 3], 25, afterRemove)]).toEqual([]);

    // Undoing the Remove keeps 1, 2, 3 unchecked.
    expect([...resolvePickedIds([1, 2, 3], 25, afterRemove)]).toEqual([]);
  });
});
