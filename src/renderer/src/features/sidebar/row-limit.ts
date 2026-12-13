import {
  keepInSight as keepNodeInSight,
  limitSidebarRows,
  rowInSight as sidebarRowInSight,
} from '@shared/sidebar-drafts'
import { SIDEBAR_ROWS_SHOWN } from '@shared/sidebar-reveal'
import { nodeSortTime, type SessionNode, type SidebarRow } from '@renderer/stores/sessions'

/** How many of a project's sessions show before "Show N more". */
export const ROWS_SHOWN = SIDEBAR_ROWS_SHOWN
const DAY_MS = 24 * 60 * 60 * 1000

/** Most recent completion/activity timestamp for a sidebar row. */
export function rowSortTime(row: SidebarRow): number {
  return row.kind === 'session'
    ? nodeSortTime(row.node)
    : Math.max(row.task.updatedAt, row.origin ? nodeSortTime(row.origin) : 0)
}

/**
 * Splits a project's rows into recent rows and older rows past `olderThanDays`.
 * Rows that must stay in sight (pinned, running, waiting for approval, drafted, or currently open)
 * always remain in `recent` regardless of age.
 */
export function partitionRowsByAge(
  rows: readonly SidebarRow[],
  olderThanDays: number,
  now: number,
  keep: (row: SidebarRow) => boolean,
): { recent: SidebarRow[]; older: SidebarRow[] } {
  if (olderThanDays <= 0) return { recent: [...rows], older: [] }
  const cutoff = now - olderThanDays * DAY_MS
  const recent: SidebarRow[] = []
  const older: SidebarRow[] = []
  for (const row of rows) {
    if (rowSortTime(row) >= cutoff || keep(row)) recent.push(row)
    else older.push(row)
  }
  return { recent, older }
}

/**
 * A group's rows: the first few, and past them any that must stay in sight, such as one waiting
 * for an answer, holding an unsent draft, or the one in front; every row once the group shows them
 * all.
 */
export function limitRows<T>(
  tree: readonly T[],
  all: boolean,
  keep: (row: T) => boolean,
): { rows: T[]; hidden: number } {
  return limitSidebarRows(tree, all, keep, ROWS_SHOWN)
}

/**
 * Whether a row stays in sight past the first few: pinned in project, waiting, running, in front,
 * or holding an unsent composer draft (itself or in a sub-session).
 */
export function keepInSight(
  node: SessionNode,
  shownId: string | null,
  draftedIds?: ReadonlySet<string>,
): boolean {
  return keepNodeInSight(node, shownId, draftedIds)
}

/** Whether a session's or a task's row stays in sight: it waits, runs, has a draft, or is in front. */
export function rowInSight(
  row: SidebarRow,
  shownId: string | null,
  draftedIds?: ReadonlySet<string>,
): boolean {
  return sidebarRowInSight(row, shownId, draftedIds)
}
