import { useMemo } from 'react'
import { create } from 'zustand'
import { isAway, shownHosts, useOtherHosts } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import {
  activitySessions,
  countActivitySessions,
  type ActivityCounts,
  type ActivitySession,
} from './activity-sessions'

interface ActivityDismissStore {
  /** Maps sessionId -> updatedAt at the moment the user clicked a completed item in Activity. */
  dismissed: Record<string, number>
}

export const useActivityDismissStore = create<ActivityDismissStore>()(() => ({
  dismissed: {},
}))

/** Dismisses a completed session from Activity after the user clicks to open it. */
export function dismissActivityCompleted(sessionId: string, updatedAt: number): void {
  useActivityDismissStore.setState((state) => {
    if ((state.dismissed[sessionId] ?? -1) >= updatedAt) return state
    return { dismissed: { ...state.dismissed, [sessionId]: updatedAt } }
  })
}

/** Clears any local Activity dismissal (for example when a session is explicitly marked unread). */
export function clearActivityDismissed(sessionId: string): void {
  useActivityDismissStore.setState((state) => {
    if (!(sessionId in state.dismissed)) return state
    const next = { ...state.dismissed }
    delete next[sessionId]
    return { dismissed: next }
  })
}

/**
 * Active and unviewed-completed sessions scoped to the sidebar's visible hosts (this computer plus
 * connected remote hosts), along with bucket counts and whether multiple hosts are in view.
 */
export function useActivitySessions(): {
  items: ActivitySession[]
  counts: ActivityCounts
  showHost: boolean
} {
  const byId = useSessionsStore((s) => s.byId)
  const projects = useProjectsStore((s) => s.projects)
  const others = useOtherHosts()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const hostOrder = useViewStore((s) => s.hostOrder)
  const dismissed = useActivityDismissStore((s) => s.dismissed)

  const hosts = useMemo(
    () => (others.length > 0 ? shownHosts(others, hostFilter, hostOrder) : null),
    [others, hostFilter, hostOrder],
  )
  const away = useMemo(
    () => others.filter((host) => isAway(host.connection)).map((host) => host.id),
    [others],
  )
  const items = useMemo(
    () => activitySessions(byId, projects, { hosts, away, dismissed }),
    [byId, projects, hosts, away, dismissed],
  )
  const counts = useMemo(() => countActivitySessions(items), [items])

  return { items, counts, showHost: hosts !== null }
}
