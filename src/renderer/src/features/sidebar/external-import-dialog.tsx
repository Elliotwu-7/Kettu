import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert02Icon,
  Folder01Icon,
  FolderImportIcon,
  RefreshIcon,
  Search01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  ExternalImportProject,
  ExternalImportScan,
  ExternalImportSession,
  ExternalImportSource,
} from '@shared/agent-host'
import type { HarnessId } from '@shared/agents'
import { EXTERNAL_IMPORT_SOURCES } from '@shared/external-import'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@renderer/components/ui/input-group'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { hostPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useAgentsStore } from '@renderer/stores/agents'
import { useSettingsStore } from '@renderer/stores/settings'

type SourceFilter = 'all' | ExternalImportSource
type ActiveTab = 'projects' | 'sessions'

function formatRelativeTime(timestamp: number): string {
  const diffMs = Math.max(0, Date.now() - timestamp)
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return '<1m'
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d`
  return new Date(timestamp).toLocaleDateString()
}

/** Button placed beside AddProjectButton in the sidebar to import from T3, Paseo, Codex & Claude. */
export function ExternalImportButton({ hostId = null }: { hostId?: string | null }) {
  const { t } = useTranslation('sidebar')
  const [open, setOpen] = useState(false)
  const label = t('externalImport.button')
  return (
    <>
      <button
        type="button"
        tabIndex={-1}
        aria-label={label}
        title={label}
        onClick={() => setOpen(true)}
        className="ui-as-chat-row__tool kettu-add-project"
      >
        <Glyph icon={FolderImportIcon} size={15} />
      </button>
      {open && <ExternalImportDialog hostId={hostId} open={open} onOpenChange={setOpen} />}
    </>
  )
}

export function ExternalImportDialog({
  hostId = null,
  open,
  onOpenChange,
}: {
  hostId?: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const [scan, setScan] = useState<ExternalImportScan | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
  const [tab, setTab] = useState<ActiveTab>('projects')
  const [query, setQuery] = useState('')
  const [includeProjectSessions, setIncludeProjectSessions] = useState(true)
  const [selectedProjects, setSelectedProjects] = useState<ReadonlySet<string>>(() => new Set())
  const [selectedSessions, setSelectedSessions] = useState<ReadonlySet<string>>(() => new Set())
  const [excludedSessions, setExcludedSessions] = useState<ReadonlySet<string>>(() => new Set())
  const [importing, setImporting] = useState(false)

  const applyScanResult = useCallback((result: ExternalImportScan) => {
    setScan(result)
    const unimportedByProject = new Set(
      result.sessions
        .filter((s) => s.projectExists && !s.alreadyImported && s.suggestedAgentId)
        .map((s) => s.projectPath),
    )
    setSelectedProjects((prev) => {
      const valid = new Set(
        result.projects
          .filter((p) => p.exists && (!p.alreadyInKettu || unimportedByProject.has(p.path)))
          .map((p) => p.path),
      )
      return new Set([...prev].filter((p) => valid.has(p)))
    })
    setSelectedSessions((prev) => {
      const valid = new Set(
        result.sessions
          .filter((s) => s.projectExists && !s.alreadyImported && s.suggestedAgentId)
          .map((s) => s.id),
      )
      return new Set([...prev].filter((s) => valid.has(s)))
    })
  }, [])

  const runScan = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const result = await hostAt(hostId, 'externalImport.scan', {})
      applyScanResult(result)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [hostId, applyScanResult])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    hostAt(hostId, 'externalImport.scan', {})
      .then((result) => {
        if (!cancelled) applyScanResult(result)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [open, hostId, applyScanResult])

  const initialScanning = open && scan === null && error === null

  const normalizedQuery = query.trim().toLowerCase()

  const filteredProjects = useMemo(() => {
    if (!scan) return [] as ExternalImportProject[]
    return scan.projects.filter((project) => {
      if (sourceFilter !== 'all' && !project.sources.includes(sourceFilter)) return false
      if (!normalizedQuery) return true
      return (
        project.name.toLowerCase().includes(normalizedQuery) ||
        project.path.toLowerCase().includes(normalizedQuery)
      )
    })
  }, [scan, sourceFilter, normalizedQuery])

  const filteredSessions = useMemo(() => {
    if (!scan) return [] as ExternalImportSession[]
    return scan.sessions.filter((session) => {
      if (sourceFilter !== 'all' && session.source !== sourceFilter) return false
      if (!normalizedQuery) return true
      return (
        session.title.toLowerCase().includes(normalizedQuery) ||
        session.projectName.toLowerCase().includes(normalizedQuery) ||
        session.projectPath.toLowerCase().includes(normalizedQuery) ||
        (session.accountHint?.toLowerCase().includes(normalizedQuery) ?? false)
      )
    })
  }, [scan, sourceFilter, normalizedQuery])

  const unimportedByProject = useMemo(() => {
    const counts = new Map<string, number>()
    for (const session of filteredSessions) {
      if (!session.projectExists || session.alreadyImported || !session.suggestedAgentId) continue
      counts.set(session.projectPath, (counts.get(session.projectPath) ?? 0) + 1)
    }
    return counts
  }, [filteredSessions])

  const effectiveSessionIds = useMemo(() => {
    const ids = new Set(selectedSessions)
    if (includeProjectSessions && selectedProjects.size > 0) {
      for (const session of filteredSessions) {
        if (
          session.projectExists &&
          !session.alreadyImported &&
          session.suggestedAgentId &&
          selectedProjects.has(session.projectPath) &&
          !excludedSessions.has(session.id)
        ) {
          ids.add(session.id)
        }
      }
    }
    return [...ids]
  }, [
    selectedSessions,
    excludedSessions,
    includeProjectSessions,
    selectedProjects,
    filteredSessions,
  ])

  const setProjectSelected = (projectPath: string, checked: boolean) => {
    setSelectedProjects((prev) => {
      const next = new Set(prev)
      if (checked) next.add(projectPath)
      else next.delete(projectPath)
      return next
    })
  }

  const setSessionSelected = (session: ExternalImportSession, checked: boolean) => {
    const includedViaProject = includeProjectSessions && selectedProjects.has(session.projectPath)
    setSelectedSessions((prev) => {
      const next = new Set(prev)
      if (checked) next.add(session.id)
      else next.delete(session.id)
      return next
    })
    setExcludedSessions((prev) => {
      const next = new Set(prev)
      if (!checked && includedViaProject) next.add(session.id)
      else next.delete(session.id)
      return next
    })
  }

  const selectAllVisible = () => {
    if (tab === 'projects') {
      const next = new Set(selectedProjects)
      for (const project of filteredProjects) {
        const unimported = unimportedByProject.get(project.path) ?? 0
        if (
          project.exists &&
          (!project.alreadyInKettu || (includeProjectSessions && unimported > 0))
        ) {
          next.add(project.path)
        }
      }
      setSelectedProjects(next)
      setExcludedSessions(new Set())
    } else {
      const next = new Set(selectedSessions)
      for (const session of filteredSessions) {
        if (session.projectExists && !session.alreadyImported && session.suggestedAgentId) {
          next.add(session.id)
        }
      }
      setSelectedSessions(next)
      setExcludedSessions(new Set())
    }
  }

  const clearSelection = () => {
    setSelectedProjects(new Set())
    setSelectedSessions(new Set())
    setExcludedSessions(new Set())
  }

  const handleImport = async () => {
    const projectPaths = [...selectedProjects].map(hostPath)
    const sessionIds = effectiveSessionIds
    if (projectPaths.length === 0 && sessionIds.length === 0) return
    setImporting(true)
    try {
      // On local desktop, auto-enable any built-in harness needed by the imported sessions so
      // freshly installed Kettu (macOS/Linux/Windows) can open & continue them right away.
      if (!isWeb && hostId === null && scan && sessionIds.length > 0) {
        const chosenSet = new Set(sessionIds)
        const agentsState = useAgentsStore.getState().byId
        const toEnable: Partial<Record<HarnessId, { enabled: true; hidden: false }>> = {}
        for (const session of scan.sessions) {
          if (!chosenSet.has(session.id)) continue
          const targetId = session.suggestedAgentId ?? session.harnessId
          if (
            targetId === session.harnessId &&
            (!agentsState[targetId] || agentsState[targetId].registered === false)
          ) {
            toEnable[session.harnessId] = { enabled: true, hidden: false }
          }
        }
        if (Object.keys(toEnable).length > 0) {
          await useSettingsStore
            .getState()
            .update({ agents: toEnable })
            .catch(() => {})
        }
      }

      const result = await hostAt(hostId, 'externalImport.run', { projectPaths, sessionIds })
      const skipped = result.projectsSkipped + result.sessionsSkipped
      if (skipped > 0) {
        toast(
          t('externalImport.doneWithSkipped', {
            projects: result.projectsAdded,
            sessions: result.sessionsImported,
            skipped,
          }),
        )
      } else {
        toast(
          t('externalImport.done', {
            projects: result.projectsAdded,
            sessions: result.sessionsImported,
          }),
        )
      }
      if (result.failed.length > 0) {
        toast(
          `${t('externalImport.failedCount', { count: result.failed.length })}: ${result.failed[0]!.error}`,
        )
      }
      setSelectedProjects(new Set())
      setSelectedSessions(new Set())
      setExcludedSessions(new Set())
      await runScan()
    } catch (err) {
      toast(errorMessage(err))
    } finally {
      setImporting(false)
    }
  }

  const totalSelected = selectedProjects.size + effectiveSessionIds.length

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[82vh] w-[min(92vw,760px)] flex-col gap-3 overflow-hidden p-5 sm:max-w-3xl">
        <DialogHeader className="flex flex-row items-start justify-between gap-3 space-y-0 pr-8">
          <div className="min-w-0">
            <DialogTitle>{t('externalImport.title')}</DialogTitle>
            <DialogDescription className="mt-1">
              {t('externalImport.description')}
            </DialogDescription>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0"
            disabled={loading || importing}
            onClick={() => void runScan()}
          >
            <Glyph icon={RefreshIcon} size={14} className={cn(loading && 'animate-spin')} />
            <span>{t('externalImport.refresh')}</span>
          </Button>
        </DialogHeader>

        {/* Source filter strip */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSourceFilter('all')}
            className={cn(
              'rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
              sourceFilter === 'all'
                ? 'border-foreground/20 bg-foreground text-background'
                : 'border-border bg-muted/40 text-secondary hover:bg-muted hover:text-foreground',
            )}
          >
            {t('externalImport.allSources')}
            {scan && (
              <span className="ml-1.5 opacity-75">
                {scan.projects.length} / {scan.sessions.length}
              </span>
            )}
          </button>
          {EXTERNAL_IMPORT_SOURCES.map((source) => {
            const summary = scan?.sources.find((item) => item.source === source)
            const active = sourceFilter === source
            return (
              <button
                key={source}
                type="button"
                onClick={() => setSourceFilter(source)}
                className={cn(
                  'rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                  active
                    ? 'border-foreground/20 bg-foreground text-background'
                    : 'border-border bg-muted/40 text-secondary hover:bg-muted hover:text-foreground',
                  summary && !summary.available && !active && 'opacity-50',
                )}
              >
                {t(`externalImport.sources.${source}`)}
                {summary && (
                  <span className="ml-1.5 opacity-75">
                    {summary.projectCount} / {summary.sessionCount}
                  </span>
                )}
              </button>
            )
          })}
        </div>

        {/* Search + bulk actions */}
        <div className="flex items-center gap-2">
          <InputGroup className="flex-1">
            <InputGroupAddon align="inline-start">
              <Glyph icon={Search01Icon} size={14} className="text-tertiary" />
            </InputGroupAddon>
            <InputGroupInput
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('externalImport.searchPlaceholder')}
            />
          </InputGroup>
          <Button
            variant="outline"
            size="sm"
            onClick={selectAllVisible}
            disabled={loading || importing}
          >
            {t('externalImport.selectAllNew')}
          </Button>
          {totalSelected > 0 && (
            <Button variant="ghost" size="sm" onClick={clearSelection} disabled={importing}>
              {t('externalImport.clearSelection')}
            </Button>
          )}
        </div>

        {error && (
          <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs text-danger">
            <Glyph icon={Alert02Icon} size={14} />
            <span className="min-w-0 truncate">{t('externalImport.scanFailed', { error })}</span>
          </div>
        )}

        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as ActiveTab)}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <TabsList className="w-fit">
              <TabsTrigger value="projects">
                {t('externalImport.tabs.projects', { count: filteredProjects.length })}
              </TabsTrigger>
              <TabsTrigger value="sessions">
                {t('externalImport.tabs.sessions', { count: filteredSessions.length })}
              </TabsTrigger>
            </TabsList>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-secondary select-none">
              <Checkbox
                checked={includeProjectSessions}
                disabled={importing}
                onCheckedChange={(checked) => setIncludeProjectSessions(Boolean(checked))}
              />
              <span>{t('externalImport.includeProjectSessions')}</span>
            </label>
          </div>

          {(loading || initialScanning) && !scan ? (
            <div className="flex flex-1 items-center justify-center gap-2 py-12 text-sm text-secondary">
              <Spinner />
              <span>{t('externalImport.scanning')}</span>
            </div>
          ) : (
            <>
              <TabsContent
                value="projects"
                className="mt-2 min-h-0 flex-1 overflow-y-auto rounded-lg border border-border"
              >
                {filteredProjects.length === 0 ? (
                  <div className="py-10 text-center text-sm text-tertiary">
                    {t('externalImport.noProjects')}
                  </div>
                ) : (
                  <div className="divide-y divide-border">
                    {filteredProjects.map((project) => {
                      const unimported = unimportedByProject.get(project.path) ?? 0
                      const canImportMoreSessions = includeProjectSessions && unimported > 0
                      const disabled =
                        !project.exists || (project.alreadyInKettu && !canImportMoreSessions)
                      const checked = selectedProjects.has(project.path)
                      return (
                        <label
                          key={project.path}
                          className={cn(
                            'flex items-center gap-3 px-3 py-2.5 text-sm',
                            disabled ? 'opacity-65' : 'cursor-pointer hover:bg-muted/50',
                          )}
                        >
                          <Checkbox
                            checked={checked || (project.alreadyInKettu && !canImportMoreSessions)}
                            disabled={disabled || importing}
                            onCheckedChange={(next) => {
                              if (!disabled) setProjectSelected(project.path, Boolean(next))
                            }}
                          />
                          <Glyph
                            icon={Folder01Icon}
                            size={16}
                            className="shrink-0 text-secondary"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate font-medium text-foreground">
                                {project.name}
                              </span>
                              {project.sources.map((src) => (
                                <span
                                  key={src}
                                  className="shrink-0 whitespace-nowrap rounded bg-muted px-1.5 py-0.5 text-[11px] text-secondary"
                                >
                                  {t(`externalImport.sources.${src}`)}
                                </span>
                              ))}
                              {project.sessionCount > 0 && (
                                <span className="shrink-0 whitespace-nowrap text-xs text-tertiary">
                                  {t('externalImport.sessionsCount', {
                                    count: project.sessionCount,
                                  })}
                                </span>
                              )}
                            </div>
                            <p className="truncate font-mono text-xs text-tertiary">
                              {project.path}
                            </p>
                          </div>
                          {project.alreadyInKettu ? (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-muted px-2 py-0.5 text-xs text-secondary">
                              <Glyph icon={Tick02Icon} size={12} />
                              {t('externalImport.alreadyInKettu')}
                            </span>
                          ) : !project.exists ? (
                            <span className="shrink-0 rounded bg-muted px-2 py-0.5 text-xs text-danger">
                              {t('externalImport.missingFolder')}
                            </span>
                          ) : null}
                        </label>
                      )
                    })}
                  </div>
                )}
              </TabsContent>

              <TabsContent
                value="sessions"
                className="mt-2 min-h-0 flex-1 overflow-y-auto rounded-lg border border-border"
              >
                {filteredSessions.length === 0 ? (
                  <div className="py-10 text-center text-sm text-tertiary">
                    {t('externalImport.noSessions')}
                  </div>
                ) : (
                  <div className="divide-y divide-border">
                    {filteredSessions.map((session) => {
                      const disabled =
                        !session.projectExists ||
                        session.alreadyImported ||
                        !session.suggestedAgentId
                      const checked =
                        selectedSessions.has(session.id) ||
                        (includeProjectSessions &&
                          !disabled &&
                          selectedProjects.has(session.projectPath) &&
                          !excludedSessions.has(session.id))
                      return (
                        <label
                          key={session.id}
                          className={cn(
                            'flex items-center gap-3 px-3 py-2.5 text-sm',
                            disabled ? 'opacity-65' : 'cursor-pointer hover:bg-muted/50',
                          )}
                        >
                          <Checkbox
                            checked={checked || session.alreadyImported}
                            disabled={disabled || importing}
                            onCheckedChange={(next) => {
                              if (!disabled) setSessionSelected(session, Boolean(next))
                            }}
                          />
                          <span className="shrink-0">
                            <AgentMark
                              agent={session.suggestedAgentId ?? session.harnessId}
                              size={16}
                            />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate font-medium text-foreground">
                                {session.title}
                              </span>
                              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-secondary">
                                {t(`externalImport.sources.${session.source}`)}
                              </span>
                              {session.accountHint && (
                                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-secondary">
                                  @{session.accountHint}
                                </span>
                              )}
                            </div>
                            <p className="truncate text-xs text-tertiary">
                              {session.projectName} · {formatRelativeTime(session.updatedAt)}
                            </p>
                          </div>
                          {session.alreadyImported ? (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-muted px-2 py-0.5 text-xs text-secondary">
                              <Glyph icon={Tick02Icon} size={12} />
                              {t('externalImport.alreadyImported')}
                            </span>
                          ) : !session.projectExists ? (
                            <span className="shrink-0 rounded bg-muted px-2 py-0.5 text-xs text-danger">
                              {t('externalImport.missingFolder')}
                            </span>
                          ) : !session.suggestedAgentId ? (
                            <span className="shrink-0 rounded bg-muted px-2 py-0.5 text-xs text-secondary">
                              {t('externalImport.agentNotEnabled', { harness: session.harnessId })}
                            </span>
                          ) : null}
                        </label>
                      )
                    })}
                  </div>
                )}
              </TabsContent>
            </>
          )}
        </Tabs>

        <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
          <span className="text-xs text-secondary">
            {t('externalImport.selectedSummary', {
              projects: selectedProjects.size,
              sessions: effectiveSessionIds.length,
            })}
          </span>
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onOpenChange(false)}
              disabled={importing}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button
              size="sm"
              disabled={totalSelected === 0 || importing}
              onClick={() => void handleImport()}
            >
              {importing && <Spinner />}
              <span>
                {importing ? t('externalImport.importing') : t('externalImport.importAction')}
              </span>
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
