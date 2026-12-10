import type { Project, SessionSummary } from '@shared/agent-host'
import { isProjectPinned } from '@shared/session-pin'
import {
  nodeSortTime,
  projectGroupSummaries,
  rowHasDraft,
  sessionSortTime,
  type SessionNode,
  type SidebarRow,
} from '@renderer/stores/sessions'

/** How many of a project's sessions show before "Show N more". */
export const ROWS_SHOWN = 5
const DAY_MS = 24 * 60 * 60 * 1000

/** Most recent completion/activity timestamp for a sidebar row. */
export function rowSortTime(row: SidebarRow): number {
  return row.kind === 'session'
    ? nodeSortTime(row.node)
    : Math.max(row.task.updatedAt, row.origin ? nodeSortTime(row.origin) : 0)
}

/**
 * Splits a project's rows into recent rows and older rows past `olderThanDays`.
 * Rows that must stay in sight (running, waiting for approval, or currently open) always remain
 * in `recent` regardless of age.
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
 * Sorts projects so those with the most recently completed non-archived session appear first,
 * preserving manual order for ties or projects with no sessions yet.
 */
export function sortProjectsByLatestCompleted(
  projects: readonly Project[],
  byId: Record<string, SessionSummary>,
  allProjects?: readonly Project[],
): Project[] {
  const indexOf = new Map<string, number>()
  const latestOf = new Map<string, number>()
  projects.forEach((project, idx) => {
    indexOf.set(project.path, idx)
    let latest = 0
    for (const s of projectGroupSummaries(byId, project, null, allProjects)) {
      if (s.archivedAt != null) continue
      const t = sessionSortTime(s)
      if (t > latest) latest = t
    }
    latestOf.set(project.path, latest)
  })
  return [...projects].sort((a, b) => {
    const diff = (latestOf.get(b.path) ?? 0) - (latestOf.get(a.path) ?? 0)
    if (diff !== 0) return diff
    return (indexOf.get(a.path) ?? 0) - (indexOf.get(b.path) ?? 0)
  })
}

/**
 * A group's rows: the first few, and past them any that must stay in sight, such as one waiting
 * for an answer or the one in front; every row once the group shows them all.
 */
export function limitRows<T>(
  tree: readonly T[],
  all: boolean,
  keep: (row: T) => boolean,
): { rows: T[]; hidden: number } {
  if (all || tree.length <= ROWS_SHOWN) return { rows: [...tree], hidden: 0 }
  const rows = tree.filter((node, i) => i < ROWS_SHOWN || keep(node))
  return { rows, hidden: tree.length - rows.length }
}

/** Whether a row stays in sight past the first few: pinned in project, waiting, running or in front. */
export function keepInSight(node: SessionNode, shownId: string | null): boolean {
  return (
    isProjectPinned(node.summary) ||
    node.permissionCount > 0 ||
    node.running ||
    node.summary.id === shownId ||
    node.children.some((child) => child.summary.id === shownId)
  )
}

/** Whether a session's or a task's row stays in sight: it waits, runs, holds a draft or is in front. */
export function rowInSight(
  row: SidebarRow,
  shownId: string | null,
  draftedIds?: ReadonlySet<string>,
): boolean {
  if (draftedIds && draftedIds.size > 0 && rowHasDraft(row, draftedIds)) return true
  if (row.kind === 'session') return keepInSight(row.node, shownId)
  const { task, origin } = row
  return (
    task.id === shownId ||
    (origin !== undefined && keepInSight(origin, shownId)) ||
    (task.status === 'running' && (task.needsYou || task.running)) ||
    task.steps.some((step) => step.sessionId !== null && step.sessionId === shownId)
  )
}
