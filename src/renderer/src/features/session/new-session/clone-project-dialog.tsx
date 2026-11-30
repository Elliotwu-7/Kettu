import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  ComputerIcon,
  Download04Icon,
  FolderOpenIcon,
  GitBranchIcon,
  GlobalIcon,
  RefreshIcon,
  Search01Icon,
  SquareLock02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import type { GitForgeKind, RemoteRepository } from '@shared/git'
import { SegmentedControl } from '@renderer/components/segmented-control'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Field, FieldLabel } from '@renderer/components/ui/field'
import { Input } from '@renderer/components/ui/input'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { hostOfPath, hostPath, onHost } from '@renderer/lib/host-paths'
import { isWeb, isWindows } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { gitToolsOf, loadGitTools, receiveGitTools, useGitStore } from '@renderer/stores/git'
import { useOtherHosts } from '@renderer/stores/hosts'
import { activeProjects, useProjectsStore } from '@renderer/stores/projects'
import { openSettings } from '@renderer/stores/view'
import { HostFolderDialog } from './host-folder-dialog'

export type CloneSourceTab = 'github' | 'gitee' | 'device'

const CLONE_PARENT_STORAGE_KEY = 'kettu.cloneParentDir'
const TRANSFER_CHUNK_BYTES = 2 * 1024 * 1024

function parentDirOf(rawPath: string): string {
  const clean = rawPath.replace(/[\\/]+$/, '')
  const sepIdx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  if (sepIdx <= 0) return clean
  // Keep Windows drive root like `C:\`
  if (sepIdx === 2 && clean[1] === ':') return clean.slice(0, 3)
  return clean.slice(0, sepIdx)
}

function joinDestPath(parent: string, folder: string): string {
  const trimmedParent = parent.trim()
  const trimmedFolder = folder.trim().replace(/^[\\/]+|[\\/]+$/g, '')
  if (!trimmedParent) return trimmedFolder
  if (!trimmedFolder) return trimmedParent
  const sep = trimmedParent.includes('\\') || isWindows ? '\\' : '/'
  const cleanParent = trimmedParent.replace(/[\\/]+$/, '')
  return `${cleanParent}${sep}${trimmedFolder}`
}

function deriveFolderName(input: string): string {
  const trimmed = input.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return ''
  const last = trimmed.split(/[/:\\]/).pop() ?? ''
  const withoutGit = last.replace(/\.git$/i, '')
  return withoutGit.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '')
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function readStoredParentDir(): string {
  try {
    return localStorage.getItem(CLONE_PARENT_STORAGE_KEY) ?? ''
  } catch {
    return ''
  }
}

function writeStoredParentDir(dir: string): void {
  try {
    localStorage.setItem(CLONE_PARENT_STORAGE_KEY, dir)
  } catch {
    // Ignore storage quota / disabled errors.
  }
}

interface TransferProgress {
  phase: 'preparing' | 'transferring' | 'extracting'
  loaded: number
  total: number
}

/**
 * Dialog for cloning a repository from GitHub, Gitee, or another paired Kettu device
 * and immediately opening it as a project for a new task/session.
 */
export function CloneProjectDialog({
  open,
  onOpenChange,
  initialTab = 'github',
  targetHostId = null,
  onCloned,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialTab?: CloneSourceTab
  /** Host where GitHub/Gitee clone lands (null = this computer). Device tab always clones locally. */
  targetHostId?: string | null
  onCloned: (projectPath: string) => void
}) {
  if (!open) return null
  return (
    <CloneProjectDialogBody
      initialTab={initialTab}
      targetHostId={targetHostId}
      onOpenChange={onOpenChange}
      onCloned={onCloned}
    />
  )
}

function CloneProjectDialogBody({
  onOpenChange,
  initialTab,
  targetHostId,
  onCloned,
}: {
  onOpenChange: (open: boolean) => void
  initialTab: CloneSourceTab
  targetHostId: string | null
  onCloned: (projectPath: string) => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const allProjects = useProjectsStore((s) => s.projects)
  const localProjects = useMemo(
    () => activeProjects(allProjects).filter((p) => hostOfPath(p.path) === null),
    [allProjects],
  )
  const hosts = useOtherHosts()
  const onlineHosts = useMemo(
    () => hosts.filter((h) => h.connection.state === 'online'),
    [hosts],
  )

  const [tab, setTab] = useState<CloneSourceTab>(initialTab)
  const effectiveTargetHost = tab === 'device' ? null : targetHostId

  // GitHub / Gitee state
  const [repoUrl, setRepoUrl] = useState('')
  const [branch, setBranch] = useState('')
  const [repoSearch, setRepoSearch] = useState('')
  const [repoState, setRepoState] = useState<{
    key: string
    items: RemoteRepository[]
    error: string | null
  } | null>(null)
  const [repoRefreshTick, setRepoRefreshTick] = useState(0)
  const [giteeSigningIn, setGiteeSigningIn] = useState(false)

  // Device clone state
  const [sourceHostId, setSourceHostId] = useState<string | null>(() => onlineHosts[0]?.id ?? null)
  const [remoteState, setRemoteState] = useState<{
    hostId: string
    items: Project[]
  } | null>(null)
  const [selectedRemotePath, setSelectedRemotePath] = useState<string>('')
  const [browsingRemote, setBrowsingRemote] = useState(false)

  // Destination state
  const [parentDir, setParentDir] = useState<string>(() => {
    if (effectiveTargetHost === null) {
      const stored = readStoredParentDir()
      if (stored) return stored
      if (localProjects.length > 0) return parentDirOf(hostPath(localProjects[0]!.path))
    }
    return ''
  })
  const [customFolderName, setCustomFolderName] = useState<string | null>(null)
  const [cloning, setCloning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [progress, setProgress] = useState<TransferProgress | null>(null)
  const cancelledRef = useRef(false)

  const tools = useGitStore((s) => gitToolsOf(s, effectiveTargetHost))
  const ghReady = tools?.gh.state === 'ready'
  const giteeReady = tools?.gitee?.state === 'ready'

  // Cancel any in-flight device transfer if the dialog unmounts.
  useEffect(() => {
    cancelledRef.current = false
    return () => {
      cancelledRef.current = true
    }
  }, [])

  // Load git tools and fallback home directory asynchronously when needed.
  useEffect(() => {
    void loadGitTools(effectiveTargetHost)
    if (parentDir) return
    let alive = true
    void hostAt(effectiveTargetHost, 'paths.complete', { path: '~/' })
      .then((res) => {
        if (alive && res.folder) setParentDir((prev) => prev || res.folder)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [effectiveTargetHost, parentDir])

  // Load remote repositories list when GitHub/Gitee tab is active and credentials are ready
  const activeForge: GitForgeKind | null =
    tab === 'github' && ghReady ? 'github' : tab === 'gitee' && giteeReady ? 'gitee' : null
  const activeRepoKey = activeForge
    ? `${effectiveTargetHost ?? 'local'}:${activeForge}:${repoRefreshTick}`
    : null

  useEffect(() => {
    if (!activeForge || !activeRepoKey) return
    let alive = true
    void hostAt(effectiveTargetHost, 'git.remoteRepos', { forge: activeForge })
      .then((items) => {
        if (alive) setRepoState({ key: activeRepoKey, items, error: null })
      })
      .catch((e: unknown) => {
        if (alive) setRepoState({ key: activeRepoKey, items: [], error: errorMessage(e) })
      })
    return () => {
      alive = false
    }
  }, [activeForge, activeRepoKey, effectiveTargetHost])

  const remoteRepos = useMemo(
    () => (activeRepoKey && repoState?.key === activeRepoKey ? repoState.items : []),
    [activeRepoKey, repoState],
  )
  const reposError = activeRepoKey && repoState?.key === activeRepoKey ? repoState.error : null
  const reposLoading = activeRepoKey !== null && repoState?.key !== activeRepoKey

  const refreshRemoteRepos = useCallback(() => {
    setRepoRefreshTick((n) => n + 1)
  }, [])

  // Load projects from chosen remote paired device
  const activeSourceHost =
    sourceHostId && onlineHosts.some((h) => h.id === sourceHostId)
      ? sourceHostId
      : (onlineHosts[0]?.id ?? null)

  useEffect(() => {
    if (tab !== 'device' || !activeSourceHost) return
    let alive = true
    void hostAt(activeSourceHost, 'projects.list', undefined)
      .then((list) => {
        if (!alive) return
        const active = list.filter((p) => !p.archivedAt && !p.missing)
        setRemoteState({ hostId: activeSourceHost, items: active })
        if (active.length > 0) {
          setSelectedRemotePath((prev) => prev || hostPath(active[0]!.path))
        }
      })
      .catch(() => {
        if (alive) setRemoteState({ hostId: activeSourceHost, items: [] })
      })
    return () => {
      alive = false
    }
  }, [tab, activeSourceHost])

  const knownRemoteProjects = useMemo(
    () =>
      activeSourceHost
        ? activeProjects(allProjects).filter((p) => hostOfPath(p.path) === activeSourceHost)
        : [],
    [allProjects, activeSourceHost],
  )
  const remoteProjects =
    activeSourceHost && remoteState?.hostId === activeSourceHost
      ? remoteState.items
      : knownRemoteProjects
  const remoteProjectsLoading =
    tab === 'device' && activeSourceHost !== null && remoteState?.hostId !== activeSourceHost

  const folderName =
    customFolderName ?? deriveFolderName(tab === 'device' ? selectedRemotePath : repoUrl)

  const filteredRepos = useMemo(() => {
    const q = repoSearch.trim().toLowerCase()
    if (!q) return remoteRepos
    return remoteRepos.filter(
      (r) =>
        r.fullName.toLowerCase().includes(q) ||
        (r.description?.toLowerCase().includes(q) ?? false),
    )
  }, [remoteRepos, repoSearch])

  const destinationPath = useMemo(
    () => joinDestPath(parentDir, folderName),
    [parentDir, folderName],
  )

  const browseLocalParent = async (): Promise<void> => {
    if (effectiveTargetHost !== null || isWeb) return
    try {
      const picked = await window.kettu.dialogs.openProject()
      if (picked) setParentDir(picked)
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const canSubmit = useMemo(() => {
    if (cloning || !parentDir.trim() || !folderName.trim()) return false
    if (tab === 'device') return !!activeSourceHost && !!selectedRemotePath.trim()
    return !!repoUrl.trim()
  }, [cloning, parentDir, folderName, tab, activeSourceHost, selectedRemotePath, repoUrl])

  const handleClone = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!canSubmit) return
    setCloning(true)
    setError(null)
    setProgress(null)
    cancelledRef.current = false

    const targetDir = destinationPath
    if (effectiveTargetHost === null) {
      writeStoredParentDir(parentDir.trim())
    }

    try {
      if (tab === 'device') {
        if (!activeSourceHost) throw new Error(t('clone.noOnlineDevice'))
        setProgress({ phase: 'preparing', loaded: 0, total: 0 })
        const prepared = await hostAt(activeSourceHost, 'git.prepareTransfer', {
          projectPath: hostPath(selectedRemotePath),
        })
        let receiveId: string | null = null
        try {
          if (cancelledRef.current) return
          const started = await hostAt(null, 'git.receiveTransferStart', {
            targetDir,
            format: prepared.format,
            headBranch: prepared.headBranch,
            remotes: prepared.remotes,
          })
          receiveId = started.receiveId

          let offset = 0
          setProgress({ phase: 'transferring', loaded: 0, total: prepared.size })
          while (true) {
            if (cancelledRef.current) throw new Error(t('clone.cancelled'))
            const chunk = await hostAt(activeSourceHost, 'git.readTransferChunk', {
              transferId: prepared.transferId,
              offset,
              length: TRANSFER_CHUNK_BYTES,
            })
            if (chunk.data.byteLength > 0) {
              await hostAt(null, 'git.receiveTransferChunk', {
                receiveId,
                data: chunk.data,
              })
              offset += chunk.data.byteLength
              setProgress({ phase: 'transferring', loaded: offset, total: prepared.size })
            }
            if (chunk.eof || chunk.data.byteLength === 0) break
          }

          setProgress({ phase: 'extracting', loaded: prepared.size, total: prepared.size })
          const finished = await hostAt(null, 'git.receiveTransferFinish', { receiveId })
          receiveId = null

          const added = await useProjectsStore.getState().add(finished.path)
          toast(t('clone.success', { name: added.name }), undefined, { tone: 'success' })
          onOpenChange(false)
          onCloned(added.path)
        } catch (err) {
          if (receiveId) {
            await hostAt(null, 'git.receiveTransferCancel', { receiveId }).catch(() => {})
          }
          throw err
        } finally {
          await hostAt(activeSourceHost, 'git.finishTransfer', {
            transferId: prepared.transferId,
          }).catch(() => {})
        }
      } else {
        const result = await hostAt(effectiveTargetHost, 'git.clone', {
          url: repoUrl.trim(),
          targetDir,
          ...(branch.trim() ? { branch: branch.trim() } : {}),
          forge: tab,
        })
        const qualified =
          effectiveTargetHost === null ? result.path : onHost(effectiveTargetHost, result.path)
        const added = await useProjectsStore.getState().add(qualified)
        toast(t('clone.success', { name: added.name }), undefined, { tone: 'success' })
        onOpenChange(false)
        onCloned(added.path)
      }
    } catch (e) {
      if (!cancelledRef.current) {
        setError(errorMessage(e))
      }
    } finally {
      setCloning(false)
      setProgress(null)
    }
  }

  const pct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.loaded / progress.total) * 100))
      : 0

  return (
    <>
      <Dialog open onOpenChange={(next) => !cloning && onOpenChange(next)}>
        <DialogContent className="sm:max-w-lg">
          <form className="flex flex-col gap-3.5" onSubmit={(e) => void handleClone(e)}>
            <DialogHeader>
              <DialogTitle>{t('clone.title')}</DialogTitle>
              <DialogDescription>{t('clone.description')}</DialogDescription>
            </DialogHeader>

            <SegmentedControl
              aria-label={t('clone.sourceLabel')}
              value={tab}
              onChange={(next) => {
                setTab(next)
                setError(null)
                setCustomFolderName(null)
              }}
              segments={[
                { value: 'github', label: 'GitHub' },
                { value: 'gitee', label: 'Gitee' },
                { value: 'device', label: t('clone.tabDevice') },
              ]}
            />

            {tab !== 'device' ? (
              <div className="flex flex-col gap-3">
                <Field>
                  <FieldLabel htmlFor="clone-url">
                    {tab === 'gitee' ? t('clone.giteeUrlLabel') : t('clone.githubUrlLabel')}
                  </FieldLabel>
                  <Input
                    id="clone-url"
                    value={repoUrl}
                    placeholder={
                      tab === 'gitee'
                        ? 'https://gitee.com/owner/repo 或 owner/repo'
                        : 'https://github.com/owner/repo 或 owner/repo'
                    }
                    spellCheck={false}
                    autoFocus
                    disabled={cloning}
                    onChange={(e) => setRepoUrl(e.target.value)}
                  />
                </Field>

                {/* Remote repository picker */}
                <div className="flex flex-col gap-1.5 rounded-lg border border-subtle bg-subtle/40 p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-secondary">
                      {tab === 'gitee' ? t('clone.yourGiteeRepos') : t('clone.yourGitHubRepos')}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {(tab === 'github' ? ghReady : giteeReady) ? (
                        <Button
                          type="button"
                          variant="quiet"
                          size="xs"
                          disabled={reposLoading}
                          onClick={() => refreshRemoteRepos()}
                        >
                          <Glyph icon={RefreshIcon} size={12} />
                          {t('clone.refresh')}
                        </Button>
                      ) : tab === 'gitee' ? (
                        !isWeb ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={giteeSigningIn || cloning}
                            onClick={() => {
                              setGiteeSigningIn(true)
                              setError(null)
                              void window.kettu.gitee
                                .signIn()
                                .then(async (res) => {
                                  if (!res.ok) {
                                    if (!res.cancelled && res.error) setError(res.error)
                                    return
                                  }
                                  const next = await hostAt(effectiveTargetHost, 'git.setGiteeToken', {
                                    token: res.token,
                                  })
                                  receiveGitTools(effectiveTargetHost, next)
                                  toast(t('clone.giteeSignedIn', { account: res.login }), undefined, {
                                    tone: 'success',
                                  })
                                })
                                .catch((e: unknown) => setError(errorMessage(e)))
                                .finally(() => setGiteeSigningIn(false))
                            }}
                          >
                            {giteeSigningIn ? <Spinner className="size-3" /> : null}
                            {giteeSigningIn ? t('clone.signingInGitee') : t('clone.signInGitee')}
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() => {
                              onOpenChange(false)
                              openSettings('git')
                            }}
                          >
                            {t('clone.configureGitee')}
                          </Button>
                        )
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {t('clone.ghSignInHint')}
                        </span>
                      )}
                    </div>
                  </div>

                  {(tab === 'github' ? ghReady : giteeReady) && (
                    <>
                      <div className="relative">
                        <Glyph
                          icon={Search01Icon}
                          size={13}
                          className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
                        />
                        <Input
                          value={repoSearch}
                          onChange={(e) => setRepoSearch(e.target.value)}
                          placeholder={t('clone.filterRepos')}
                          className="h-7 pl-7 text-xs"
                          disabled={cloning}
                        />
                      </div>
                      <div className="max-h-36 overflow-y-auto rounded-md border border-subtle bg-surface">
                        {reposLoading ? (
                          <div className="flex items-center justify-center gap-2 py-5 text-xs text-muted-foreground">
                            <Spinner className="size-3.5" />
                            <span>{t('clone.loadingRepos')}</span>
                          </div>
                        ) : reposError ? (
                          <p className="p-3 text-xs text-danger">{reposError}</p>
                        ) : filteredRepos.length === 0 ? (
                          <p className="p-3 text-xs text-muted-foreground">{t('clone.noRepos')}</p>
                        ) : (
                          filteredRepos.map((repo) => {
                            const selected =
                              repoUrl.trim() === repo.cloneUrl || repoUrl.trim() === repo.fullName
                            return (
                              <button
                                key={repo.fullName}
                                type="button"
                                disabled={cloning}
                                onClick={() => {
                                  setRepoUrl(repo.cloneUrl)
                                  setCustomFolderName(repo.repo)
                                }}
                                className={cn(
                                  'flex w-full items-center gap-2 border-b border-subtle/60 px-2.5 py-1.5 text-left text-xs last:border-b-0 hover:bg-hover',
                                  selected && 'bg-hover font-medium',
                                )}
                              >
                                <Glyph
                                  icon={repo.private ? SquareLock02Icon : GlobalIcon}
                                  size={13}
                                  className="shrink-0 text-muted-foreground"
                                />
                                <span className="min-w-0 flex-1 truncate text-foreground">
                                  {repo.fullName}
                                </span>
                                {repo.defaultBranch && (
                                  <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                                    {repo.defaultBranch}
                                  </span>
                                )}
                              </button>
                            )
                          })
                        )}
                      </div>
                    </>
                  )}
                </div>

                <Field>
                  <FieldLabel htmlFor="clone-branch">{t('clone.branchOptional')}</FieldLabel>
                  <Input
                    id="clone-branch"
                    value={branch}
                    placeholder={t('clone.branchPlaceholder')}
                    spellCheck={false}
                    disabled={cloning}
                    onChange={(e) => setBranch(e.target.value)}
                  />
                </Field>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {onlineHosts.length === 0 ? (
                  <div className="flex flex-col items-start gap-2 rounded-lg border border-subtle bg-subtle/40 p-3 text-xs text-secondary">
                    <p>{t('clone.noOnlineDevice')}</p>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => {
                        onOpenChange(false)
                        openSettings('remote')
                      }}
                    >
                      {t('clone.openRemoteSettings')}
                    </Button>
                  </div>
                ) : (
                  <>
                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-medium text-secondary">
                        {t('clone.sourceDevice')}
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {onlineHosts.map((h) => {
                          const active = h.id === activeSourceHost
                          return (
                            <button
                              key={h.id}
                              type="button"
                              disabled={cloning}
                              onClick={() => {
                                setSourceHostId(h.id)
                                setSelectedRemotePath('')
                                setCustomFolderName(null)
                              }}
                              className={cn(
                                'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors',
                                active
                                  ? 'border-primary bg-hover font-medium text-foreground'
                                  : 'border-subtle bg-surface text-secondary hover:bg-hover',
                              )}
                            >
                              <HostIcon platform={h.platform} className="size-3.5" />
                              <span>{h.name}</span>
                            </button>
                          )
                        })}
                      </div>
                    </div>

                    <div className="flex flex-col gap-1.5 rounded-lg border border-subtle bg-subtle/40 p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-secondary">
                          {t('clone.remoteProjects')}
                        </span>
                        {activeSourceHost && (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={cloning}
                            onClick={() => setBrowsingRemote(true)}
                          >
                            <Glyph icon={FolderOpenIcon} size={12} />
                            {t('clone.browseRemote')}
                          </Button>
                        )}
                      </div>
                      <div className="max-h-36 overflow-y-auto rounded-md border border-subtle bg-surface">
                        {remoteProjectsLoading && remoteProjects.length === 0 ? (
                          <div className="flex items-center justify-center gap-2 py-5 text-xs text-muted-foreground">
                            <Spinner className="size-3.5" />
                            <span>{t('clone.loadingRemoteProjects')}</span>
                          </div>
                        ) : remoteProjects.length === 0 ? (
                          <p className="p-3 text-xs text-muted-foreground">
                            {t('clone.noRemoteProjects')}
                          </p>
                        ) : (
                          remoteProjects.map((project) => {
                            const raw = hostPath(project.path)
                            const active = selectedRemotePath === raw
                            return (
                              <button
                                key={project.path}
                                type="button"
                                disabled={cloning}
                                onClick={() => {
                                  setSelectedRemotePath(raw)
                                  setCustomFolderName(project.name)
                                }}
                                className={cn(
                                  'flex w-full items-center gap-2 border-b border-subtle/60 px-2.5 py-1.5 text-left text-xs last:border-b-0 hover:bg-hover',
                                  active && 'bg-hover font-medium',
                                )}
                              >
                                <Glyph
                                  icon={GitBranchIcon}
                                  size={13}
                                  className="shrink-0 text-muted-foreground"
                                />
                                <span className="shrink-0 text-foreground">{project.name}</span>
                                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
                                  {raw}
                                </span>
                              </button>
                            )
                          })
                        )}
                      </div>
                      {selectedRemotePath && (
                        <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                          <Glyph icon={ComputerIcon} size={12} />
                          <span className="truncate font-mono">{selectedRemotePath}</span>
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}

            {/* Local destination directory + folder name */}
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <Field className="sm:col-span-2">
                <FieldLabel htmlFor="clone-parent">{t('clone.destinationDir')}</FieldLabel>
                <div className="flex items-center gap-1.5">
                  <Input
                    id="clone-parent"
                    value={parentDir}
                    spellCheck={false}
                    disabled={cloning}
                    onChange={(e) => setParentDir(e.target.value)}
                    placeholder={isWindows ? 'C:\\Projects' : '/Users/you/Projects'}
                  />
                  {effectiveTargetHost === null && !isWeb && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={cloning}
                      onClick={() => void browseLocalParent()}
                    >
                      {t('clone.browse')}
                    </Button>
                  )}
                </div>
              </Field>
              <Field>
                <FieldLabel htmlFor="clone-folder">{t('clone.folderName')}</FieldLabel>
                <Input
                  id="clone-folder"
                  value={folderName}
                  spellCheck={false}
                  disabled={cloning}
                  onChange={(e) => {
                    setCustomFolderName(e.target.value)
                  }}
                  placeholder="my-repo"
                />
              </Field>
            </div>

            {destinationPath && (
              <p className="truncate font-mono text-[11px] text-muted-foreground" title={destinationPath}>
                {t('clone.targetPreview', { path: destinationPath })}
              </p>
            )}

            {progress && (
              <div className="flex flex-col gap-1.5 rounded-lg border border-subtle bg-subtle/40 px-3 py-2 text-xs">
                <div className="flex items-center justify-between text-secondary">
                  <span>
                    {progress.phase === 'preparing'
                      ? t('clone.phasePreparing')
                      : progress.phase === 'extracting'
                        ? t('clone.phaseExtracting')
                        : t('clone.phaseTransferring', {
                            loaded: formatBytes(progress.loaded),
                            total: formatBytes(progress.total),
                          })}
                  </span>
                  {progress.phase === 'transferring' && (
                    <span className="tabular-nums">{pct}%</span>
                  )}
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-subtle">
                  <div
                    className="h-full bg-primary transition-all duration-150"
                    style={{
                      width: `${progress.phase === 'preparing' ? 15 : progress.phase === 'extracting' ? 100 : pct}%`,
                    }}
                  />
                </div>
              </div>
            )}

            {error && (
              <p className="text-xs leading-normal text-danger [overflow-wrap:anywhere]" role="alert">
                {error}
              </p>
            )}

            <DialogFooter>
              <DialogClose render={<Button variant="outline" disabled={cloning} />}>
                {t('common:actions.cancel')}
              </DialogClose>
              <Button type="submit" disabled={!canSubmit}>
                {cloning ? (
                  <Spinner data-icon="inline-start" />
                ) : (
                  <Glyph icon={Download04Icon} size={14} />
                )}
                {cloning
                  ? t('clone.cloning')
                  : tab === 'device'
                    ? t('clone.actionDevice')
                    : t('clone.action')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {activeSourceHost && browsingRemote && (
        <HostFolderDialog
          hostId={activeSourceHost}
          open={browsingRemote}
          onOpenChange={setBrowsingRemote}
          onOpened={(qualifiedPath) => {
            setBrowsingRemote(false)
            const raw = hostPath(qualifiedPath)
            setSelectedRemotePath(raw)
            setCustomFolderName(deriveFolderName(raw))
          }}
        />
      )}
    </>
  )
}
