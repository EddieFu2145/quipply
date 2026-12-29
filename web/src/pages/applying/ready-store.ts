import { useCallback, useSyncExternalStore } from 'react';

/**
 * Persists which jobs in the Ready to fill tray are checked/unchecked, in memory and in localStorage.
 * Keeping `seen` alongside `selected` ensures jobs you unchecked stay unchecked across tab switches,
 * reloads, and Remove/Fill actions, even when the tray holds more than `perClick` jobs.
 */

export type ReadySelection = {
  v: 1;
  /** null means default (first `perClick` jobs checked); an array is the user's explicit selection. */
  selected: number[] | null;
  /** Job IDs that have already been presented in the tray under the explicit selection. */
  seen: number[];
};

const EMPTY: ReadySelection = { v: 1, selected: null, seen: [] };
const KEY = 'quipply.ready-to-fill.v1';
const MAX_SEEN = 1000;

function load(): ReadySelection {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ReadySelection>;
      if (parsed && parsed.v === 1 && (parsed.selected === null || Array.isArray(parsed.selected)) && Array.isArray(parsed.seen)) {
        return {
          v: 1,
          selected: parsed.selected === null ? null : parsed.selected.filter((n): n is number => typeof n === 'number'),
          seen: parsed.seen.filter((n): n is number => typeof n === 'number').slice(-MAX_SEEN),
        };
      }
    }
  } catch {
    // blocked or corrupt storage: fall back to in-memory state
  }
  return EMPTY;
}

let store: ReadySelection | null = null;
const listeners = new Set<() => void>();
const get = () => (store ??= load());

function save(next: ReadySelection) {
  store = { v: 1, selected: next.selected, seen: next.seen.slice(-MAX_SEEN) };
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    // private window or full storage: in-memory copy still persists for this session
  }
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Compute which job IDs are currently checked given the tray list, per-click cap, and saved state. */
export function resolvePickedIds(jobIds: number[], perClick: number, state: ReadySelection): Set<number> {
  if (state.selected === null) return new Set(jobIds.slice(0, perClick));
  const selectedSet = new Set(state.selected);
  const seenSet = new Set(state.seen);
  const picked = new Set<number>();
  for (const id of jobIds) {
    if (selectedSet.has(id) && picked.size < perClick) picked.add(id);
  }
  // Newly added Interested jobs (not yet seen in the tray) are checked if there is room under perClick.
  for (const id of jobIds) {
    if (!seenSet.has(id) && !picked.has(id) && picked.size < perClick) picked.add(id);
  }
  return picked;
}

export function toggleReadyJob(state: ReadySelection, jobIds: number[], perClick: number, id: number): ReadySelection {
  const next = resolvePickedIds(jobIds, perClick, state);
  if (next.has(id)) next.delete(id);
  else if (next.size < perClick) next.add(id);
  return { v: 1, selected: jobIds.filter((j) => next.has(j)), seen: mergeSeen(state.seen, jobIds) };
}

export function uncheckAllReady(state: ReadySelection, jobIds: number[]): ReadySelection {
  return { v: 1, selected: [], seen: mergeSeen(state.seen, jobIds) };
}

export function selectAllReady(state: ReadySelection, jobIds: number[], perClick: number): ReadySelection {
  return { v: 1, selected: jobIds.slice(0, perClick), seen: mergeSeen(state.seen, jobIds) };
}

/** Update stored selection after jobs are queued to fill or unmarked Interested. */
export function pruneReadySelection(state: ReadySelection, removedIds: number[]): ReadySelection {
  if (state.selected === null) return state;
  const removed = new Set(removedIds);
  return { v: 1, selected: state.selected.filter((id) => !removed.has(id)), seen: state.seen };
}

function mergeSeen(prev: number[], current: number[]): number[] {
  const seen = new Set(prev);
  for (const id of current) seen.add(id);
  return Array.from(seen).slice(-MAX_SEEN);
}

/** Test-only helper to reset the module cache between simulated reloads. */
export function resetReadyStoreCacheForTest() {
  store = null;
}

export function useReadySelection(jobIds: number[], perClick: number) {
  const state = useSyncExternalStore(subscribe, get);
  const pickedIds = resolvePickedIds(jobIds, perClick, state);

  const toggle = useCallback((id: number) => save(toggleReadyJob(get(), jobIds, perClick, id)), [jobIds, perClick]);
  const uncheckAll = useCallback(() => save(uncheckAllReady(get(), jobIds)), [jobIds]);
  const selectAll = useCallback(() => save(selectAllReady(get(), jobIds, perClick)), [jobIds, perClick]);
  const prune = useCallback((removedIds: number[]) => save(pruneReadySelection(get(), removedIds)), []);

  return { pickedIds, toggle, uncheckAll, selectAll, prune };
}
