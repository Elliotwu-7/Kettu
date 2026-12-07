// Bot Progress Board ("看板"): gives the user a single structured overview after work finishes:
// 1. Completed this session / today  2. Modified branches & deliverables  3. Remaining / next work
// 4. Needs review / approval         5. Attention / warnings              6. Previously completed

import { useMemo } from 'react'
import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  GitBranchIcon,
  Idea01Icon,
  Task01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { botDeliveryMerged } from '@shared/bot-delivery'
import {
  BOT_WORKING_STATUSES,
  type BotMemoryProposal,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import { Icon } from '@renderer/components/affect/app-shell'
import { setBotPanelView } from '@renderer/stores/bot-panel'

const RECENT_WINDOW_MS = 12 * 60 * 60_000

export interface BotBoardBuckets {
  completedNow: BotRequest[]
  modified: BotRequest[]
  toAdvance: BotRequest[]
  needsReview: BotRequest[]
  attention: BotRequest[]
  completedBefore: BotRequest[]
}

/** Pure classifier splitting a Bot's requests into the 6 board sections. */
function classifyBotBoard(
  requests: readonly BotRequest[],
  now: number,
): BotBoardBuckets {
  const sorted = [...requests]
    .filter((r) => !r.supersededBy)
    .sort((a, b) => (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt))

  const completedNow: BotRequest[] = []
  const completedBefore: BotRequest[] = []
  const modified: BotRequest[] = []
  const toAdvance: BotRequest[] = []
  const needsReview: BotRequest[] = []
  const attention: BotRequest[] = []

  for (const r of sorted) {
    const branch = r.fleet?.pushedBranch ?? r.branch
    const hasDeliveryReview =
      r.delivery !== undefined &&
      !botDeliveryMerged(r.delivery) &&
      r.delivery.choice !== 'discard' &&
      r.delivery.cleanedAt === undefined

    if (r.status === 'waiting_user' || r.escalatedEntryId !== null || hasDeliveryReview) {
      needsReview.push(r)
    }

    if (
      r.status === 'failed' ||
      r.status === 'cancelled' ||
      r.cutAt !== undefined ||
      Boolean(r.error)
    ) {
      attention.push(r)
    }

    if (
      BOT_WORKING_STATUSES.has(r.status) ||
      r.status === 'queued' ||
      r.status === 'waiting_host' ||
      r.status === 'received'
    ) {
      toAdvance.push(r)
    }

    if (r.status === 'delivered') {
      const doneAt = r.endedAt ?? r.updatedAt
      if (r.archivedAt === null && now - doneAt <= RECENT_WINDOW_MS) {
        completedNow.push(r)
      } else {
        completedBefore.push(r)
      }
      if (branch || r.delivery) {
        modified.push(r)
      }
    } else if (branch && BOT_WORKING_STATUSES.has(r.status)) {
      modified.push(r)
    }
  }

  return {
    completedNow,
    modified,
    toAdvance,
    needsReview,
    attention,
    completedBefore,
  }
}

export function BotBoardView({
  bot,
  requests,
  proposals,
  now,
  onSelectRequest,
}: {
  bot: BotView
  requests: readonly BotRequest[]
  proposals: readonly BotMemoryProposal[]
  now: number
  onSelectRequest: (requestId: string) => void
}) {
  const { t } = useTranslation('bots')
  const buckets = useMemo(() => classifyBotBoard(requests, now), [requests, now])
  const reviewCount = buckets.needsReview.length + proposals.length

  return (
    <div className="flex flex-1 flex-col gap-3 overflow-y-auto px-3 py-3 text-xs">
      {/* Compact top KPI summary strip */}
      <div className="grid grid-cols-3 gap-1.5">
        <SummaryTile label={t('board.completedNow')} count={buckets.completedNow.length} />
        <SummaryTile label={t('board.toAdvance')} count={buckets.toAdvance.length} />
        <SummaryTile label={t('board.needsReview')} count={reviewCount} />
      </div>

      {/* 1. 需要审核 */}
      <BoardSection
        icon={Idea01Icon}
        title={t('board.needsReview')}
        count={reviewCount}
        empty={t('board.emptyReview')}
      >
        {buckets.needsReview.map((req) => (
          <BoardRow
            key={req.id}
            req={req}
            badge={
              req.status === 'waiting_user'
                ? t('board.badgeApproval')
                : t('board.badgeDelivery')
            }
            onClick={() => onSelectRequest(req.id)}
          />
        ))}
        {proposals.map((prop) => (
          <button
            key={`${prop.sessionId}:${prop.entryId}`}
            type="button"
            onClick={() => setBotPanelView(bot.id, 'memory')}
            className="flex w-full flex-col gap-0.5 rounded border border-[var(--border-subtle)] px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-medium text-[var(--text-primary)]">{prop.title}</span>
              <span className="shrink-0 text-[10px] text-[var(--text-tertiary)]">
                {t('board.badgeMemory')}
              </span>
            </div>
            {prop.description && (
              <span className="truncate text-[var(--text-secondary)]">{prop.description}</span>
            )}
          </button>
        ))}
      </BoardSection>

      {/* 2. 需要注意 */}
      <BoardSection
        icon={Alert02Icon}
        title={t('board.attention')}
        count={buckets.attention.length}
        empty={t('board.emptyAttention')}
      >
        {buckets.attention.slice(0, 10).map((req) => (
          <BoardRow
            key={req.id}
            req={req}
            badge={req.status}
            detail={req.error ?? undefined}
            onClick={() => onSelectRequest(req.id)}
          />
        ))}
      </BoardSection>

      {/* 3. 本次已完成 */}
      <BoardSection
        icon={CheckmarkCircle02Icon}
        title={t('board.completedNow')}
        count={buckets.completedNow.length}
        empty={t('board.emptyCompletedNow')}
      >
        {buckets.completedNow.slice(0, 12).map((req) => (
          <BoardRow
            key={req.id}
            req={req}
            detail={req.summary ?? undefined}
            onClick={() => onSelectRequest(req.id)}
          />
        ))}
      </BoardSection>

      {/* 4. 修改了哪些（项目 & 分支/交付） */}
      <BoardSection
        icon={GitBranchIcon}
        title={t('board.modified')}
        count={buckets.modified.length}
        empty={t('board.emptyModified')}
      >
        {buckets.modified.slice(0, 12).map((req) => {
          const branch = req.fleet?.pushedBranch ?? req.branch
          return (
            <BoardRow
              key={req.id}
              req={req}
              badge={branch ?? t('board.badgeWorktree')}
              detail={req.delivery?.summary ?? req.summary ?? undefined}
              onClick={() => onSelectRequest(req.id)}
            />
          )
        })}
      </BoardSection>

      {/* 5. 还需要推进哪些 */}
      <BoardSection
        icon={Task01Icon}
        title={t('board.toAdvance')}
        count={buckets.toAdvance.length}
        empty={t('board.emptyToAdvance')}
      >
        {buckets.toAdvance.slice(0, 12).map((req) => (
          <BoardRow
            key={req.id}
            req={req}
            badge={req.waitsFor ? t('board.badgeWaitingDep') : req.status}
            onClick={() => onSelectRequest(req.id)}
          />
        ))}
      </BoardSection>

      {/* 6. 之前已经做完了哪些 */}
      <BoardSection
        icon={Clock01Icon}
        title={t('board.completedBefore')}
        count={buckets.completedBefore.length}
        empty={t('board.emptyCompletedBefore')}
      >
        {buckets.completedBefore.slice(0, 15).map((req) => (
          <BoardRow
            key={req.id}
            req={req}
            detail={req.summary ?? undefined}
            onClick={() => onSelectRequest(req.id)}
          />
        ))}
      </BoardSection>
    </div>
  )
}

function SummaryTile({ label, count }: { label: string; count: number }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-md border border-[var(--border-subtle)] px-2.5 py-1.5">
      <span className="text-[10px] text-[var(--text-tertiary)] truncate">{label}</span>
      <span className="text-sm font-semibold text-[var(--text-primary)]">{count}</span>
    </div>
  )
}

function BoardSection({
  icon,
  title,
  count,
  empty,
  children,
}: {
  icon: typeof Task01Icon
  title: string
  count: number
  empty: string
  children: React.ReactNode
}) {
  return (
    <section className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)]">
        <span className="inline-flex items-center gap-1.5">
          <Icon icon={icon} size={13} />
          {title}
        </span>
        <span className="text-[var(--text-tertiary)]">{count}</span>
      </div>
      {count === 0 ? (
        <div className="rounded border border-[var(--border-subtle)] px-2.5 py-1.5 text-[var(--text-tertiary)]">
          {empty}
        </div>
      ) : (
        <div className="flex flex-col gap-1">{children}</div>
      )}
    </section>
  )
}

function BoardRow({
  req,
  badge,
  detail,
  onClick,
}: {
  req: BotRequest
  badge?: string
  detail?: string
  onClick: () => void
}) {
  const cleanDetail = detail ? detail.replace(/\s+/g, ' ').trim().slice(0, 120) : null
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full flex-col gap-0.5 rounded border border-[var(--border-subtle)] px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-medium text-[var(--text-primary)]">{req.title}</span>
        {badge && (
          <span className="max-w-[120px] shrink-0 truncate text-[10px] text-[var(--text-tertiary)]">
            {badge}
          </span>
        )}
      </div>
      <div className="truncate text-[11px] text-[var(--text-tertiary)]">
        {req.targetHostName} · {req.projectName}
      </div>
      {cleanDetail && (
        <div className="line-clamp-2 text-[11px] text-[var(--text-secondary)]">{cleanDetail}</div>
      )}
    </button>
  )
}
