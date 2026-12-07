import { describe, expect, it } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import {
  byActivity,
  nodeSortTime,
  prioritizeDraftRows,
  projectListedSession,
  sessionSortTime,
  sessionTree,
  sidebarRows,
  visibleOrder,
  type SessionNode,
  type SidebarRow,
} from '@renderer/stores/sessions'
import {
  partitionRowsByAge,
  rowInSight,
  sortProjectsByLatestCompleted,
} from '@renderer/features/sidebar/row-limit'

function fakeSummary(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    agentId: 'antigravity',
    projectPath: '/repo',
    status: 'ready',
    title: overrides.id,
    createdAt: 1_000,
    updatedAt: 1_000,
    unread: false,
    attention: null,
    permissionCount: 0,
    parentId: null,
    origin: 'user',
    pinnedAt: null,
    archivedAt: null,
    ...overrides,
  } as SessionSummary
}

function fakeNode(summary: SessionSummary, children: SessionNode[] = []): SessionNode {
  return {
    summary,
    children,
    subagents: [],
    permissionCount: summary.permissionCount,
    running: summary.status === 'running',
    own: {
      permissionCount: summary.permissionCount,
      running: summary.status === 'running',
    },
  }
}

describe('sidebar completion sorting and age folding', () => {
  it('orders most recently completed conversations first using lastTurn.endedAt and child completion', () => {
    const a = fakeNode(
      fakeSummary({
        id: 'a',
        updatedAt: 100,
        lastTurn: { reason: 'end_turn', endedAt: 500 },
      }),
    )
    const b = fakeNode(
      fakeSummary({
        id: 'b',
        updatedAt: 300,
        lastTurn: { reason: 'end_turn', endedAt: 300 },
      }),
    )
    const child = fakeNode(
      fakeSummary({
        id: 'c-child',
        parentId: 'c',
        updatedAt: 900,
        lastTurn: { reason: 'end_turn', endedAt: 900 },
      }),
    )
    const c = fakeNode(fakeSummary({ id: 'c', updatedAt: 200 }), [child])

    expect(sessionSortTime(a.summary)).toBe(500)
    expect(nodeSortTime(c)).toBe(900)

    const rows = sidebarRows([b, a, c], [], byActivity)
    expect(rows.map((r) => r.id)).toEqual(['c', 'a', 'b'])
  })

  it('collapses sessions older than configured days while keeping active or viewed rows visible', () => {
    const day = 24 * 60 * 60 * 1000
    const now = 100 * day
    const recentRow: SidebarRow = {
      kind: 'session',
      id: 'recent',
      node: fakeNode(fakeSummary({ id: 'recent', updatedAt: now - 2 * day })),
    }
    const oldIdleRow: SidebarRow = {
      kind: 'session',
      id: 'old-idle',
      node: fakeNode(fakeSummary({ id: 'old-idle', updatedAt: now - 10 * day })),
    }
    const oldOpenRow: SidebarRow = {
      kind: 'session',
      id: 'old-open',
      node: fakeNode(fakeSummary({ id: 'old-open', updatedAt: now - 20 * day })),
    }

    const split = partitionRowsByAge(
      [recentRow, oldIdleRow, oldOpenRow],
      7,
      now,
      (row) => row.id === 'old-open',
    )
    expect(split.recent.map((r) => r.id)).toEqual(['recent', 'old-open'])
    expect(split.older.map((r) => r.id)).toEqual(['old-idle'])

    const off = partitionRowsByAge([recentRow, oldIdleRow, oldOpenRow], 0, now, () => false)
    expect(off.recent).toHaveLength(3)
    expect(off.older).toHaveLength(0)
  })

  it('sorts projects by most recently completed session while keeping manual order on ties', () => {
    const p1 = { path: '/p1', name: 'P1', missing: false } as Project
    const p2 = { path: '/p2', name: 'P2', missing: false } as Project
    const p3 = { path: '/p3', name: 'P3', missing: false } as Project
    const p4 = { path: '/p4', name: 'P4', missing: false } as Project
    const byId: Record<string, SessionSummary> = {
      s1: fakeSummary({
        id: 's1',
        projectPath: '/p1',
        updatedAt: 100,
        lastTurn: { reason: 'end_turn', endedAt: 100 },
      }),
      s2: fakeSummary({
        id: 's2',
        projectPath: '/p3',
        updatedAt: 500,
        lastTurn: { reason: 'end_turn', endedAt: 900 },
      }),
      s3: fakeSummary({
        id: 's3',
        projectPath: '/p2',
        updatedAt: 400,
        lastTurn: { reason: 'end_turn', endedAt: 400 },
      }),
      sArchived: fakeSummary({
        id: 'sArchived',
        projectPath: '/p4',
        updatedAt: 9999,
        archivedAt: 9999,
      }),
    }
    const sorted = sortProjectsByLatestCompleted([p1, p2, p3, p4], byId, [p1, p2, p3, p4])
    expect(sorted.map((p) => p.path)).toEqual(['/p3', '/p2', '/p1', '/p4'])
  })

  it('pins drafted sessions (and parents of drafted sub-sessions) to the top and keeps aged drafted rows visible', () => {
    const day = 24 * 60 * 60 * 1000
    const now = 100 * day
    const newest = fakeSummary({ id: 'newest', projectPath: '/repo', updatedAt: now - 1_000 })
    const middle = fakeSummary({ id: 'middle', projectPath: '/repo', updatedAt: now - 10_000 })
    const oldDrafted = fakeSummary({
      id: 'old-drafted',
      projectPath: '/repo',
      updatedAt: now - 20 * day,
    })
    const parentOfDraftChild = fakeSummary({
      id: 'parent',
      projectPath: '/repo',
      updatedAt: now - 30_000,
    })
    const draftChild = fakeSummary({
      id: 'draft-child',
      projectPath: '/repo',
      parentId: 'parent',
      updatedAt: now - 29_000,
    })

    const rows = sidebarRows(
      [
        fakeNode(newest),
        fakeNode(middle),
        fakeNode(oldDrafted),
        fakeNode(parentOfDraftChild, [fakeNode(draftChild)]),
      ],
      [],
      byActivity,
    )
    const draftedIds = new Set(['old-drafted', 'draft-child'])
    const ordered = prioritizeDraftRows(rows, draftedIds)
    expect(ordered.map((r) => r.id)).toEqual(['parent', 'old-drafted', 'newest', 'middle'])

    const split = partitionRowsByAge(ordered, 7, now, (row) => rowInSight(row, null, draftedIds))
    expect(split.recent.map((r) => r.id)).toEqual(['parent', 'old-drafted', 'newest', 'middle'])
    expect(split.older).toEqual([])

    const project = { path: '/repo', name: 'Repo', missing: false } as Project
    const order = visibleOrder(
      {
        main: { kind: 'new', agentId: null, noProject: false },
        collapsedProjects: {},
        expandedParents: {},
      },
      { newest, middle, 'old-drafted': oldDrafted, parent: parentOfDraftChild, 'draft-child': draftChild },
      [project],
      {},
      {},
      draftedIds,
    )
    expect(order).toEqual(['parent', 'old-drafted', 'newest', 'middle'])
  })

  it('lists finished Bot work sessions under their project while keeping fresh in-flight Bot work hidden', () => {
    const userChat = fakeSummary({ id: 'u1', projectPath: '/repo', updatedAt: 1_000 })
    const freshBotWork = fakeSummary({
      id: 'bw-fresh',
      origin: 'bot_work',
      projectPath: '/repo',
      status: 'running',
      updatedAt: 3_000,
    })
    const finishedBotWork = fakeSummary({
      id: 'bw-done',
      origin: 'bot_work',
      projectPath: '/repo',
      status: 'ready',
      updatedAt: 2_000,
      lastTurn: { reason: 'end_turn', endedAt: 2_000 },
    })
    const reworkedBotWork = fakeSummary({
      id: 'bw-rework',
      origin: 'bot_work',
      projectPath: '/repo',
      status: 'running',
      updatedAt: 4_000,
      lastTurn: { reason: 'end_turn', endedAt: 2_500 },
    })

    expect(projectListedSession(freshBotWork)).toBe(false)
    expect(projectListedSession(finishedBotWork)).toBe(true)
    expect(projectListedSession(reworkedBotWork)).toBe(true)

    const tree = sessionTree(
      { u1: userChat, 'bw-fresh': freshBotWork, 'bw-done': finishedBotWork, 'bw-rework': reworkedBotWork },
      '/repo',
    )
    expect(tree.map((node) => node.summary.id)).toEqual(['bw-rework', 'bw-done', 'u1'])
  })
})
