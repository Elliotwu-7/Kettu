import {
  keepInSight as keepNodeInSight,
  limitSidebarRows,
  resolveSidebarGroupRows,
  rowInSight as sidebarRowInSight,
} from '@shared/sidebar-drafts'
import { SIDEBAR_MIN_HIDDEN_ROWS, SIDEBAR_ROWS_SHOWN } from '@shared/sidebar-reveal'
import { nodeSortTime, type SessionNode, type SidebarRow } from '@renderer/stores/sessions'

/** How many of a project's sessions show before "Show N more". */
export const ROWS_SHOWN = SIDEBAR_ROWS_SHOWN
const DAY_MS = 24 * 60 * 60 * 1000

/** Most recent completion/activity timestamp for a sidebar row. */
export function rowSortTime(row: SidebarRow): number {
  if (row.kind === 'session') return nodeSortTime(row.node)
  if (row.kind === 'bot-work') {
    return row.nodes.reduce((latest, node) => Math.max(latest, nodeSortTime(node)), 0)
  }
  return Math.max(row.task.updatedAt, row.origin ? nodeSortTime(row.origin) : 0)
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

/** Minimum hidden rows required before showing a collapse toggle. */
export const MIN_HIDDEN_ROWS = SIDEBAR_MIN_HIDDEN_ROWS

/**
 * A group's rows: the first few, and past them any that must stay in sight, such as one waiting
 * for an answer, holding an unsent draft, or the one in front; every row once the group shows them
 * all or fewer than MIN_HIDDEN_ROWS would be hidden.
 */
export function limitRows<T>(
  tree: readonly T[],
  all: boolean,
  keep: (row: T) => boolean,
): { rows: T[]; hidden: number } {
  return limitSidebarRows(tree, all, keep, ROWS_SHOWN, MIN_HIDDEN_ROWS)
}

/** Resolves visible rows and toggle visibility for a sidebar project group. */
export function resolveGroupRows(
  rows: readonly SidebarRow[],
  options: {
    allShown: boolean
    shownId: string | null
    draftedIds?: ReadonlySet<string>
  },
): { rows: SidebarRow[]; hidden: number; collapsible: boolean } {
  return resolveSidebarGroupRows(rows, {
    ...options,
    rowsShown: ROWS_SHOWN,
    minHidden: MIN_HIDDEN_ROWS,
  })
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
