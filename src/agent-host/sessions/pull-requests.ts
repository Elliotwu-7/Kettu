import type { SessionPullRequest } from '@shared/agent-host'
import { githubReferenceOf, pullRequestReferenceOf } from '@shared/git'
import type { GitServiceApi } from '../git/api'
import type { SessionRecord } from '../storage'

export function githubReferenceKey(url: string): string | null {
  const ref = githubReferenceOf(url) ?? pullRequestReferenceOf(url)
  if (!ref) return null
  const scope = ref.kind === 'stack' ? 'stack:' : ''
  const forgePrefix = 'forge' in ref && ref.forge === 'gitee' ? 'gitee:' : ''
  return `${forgePrefix}${scope}${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase()
}

export function dismissedReferenceKeys(
  record: Pick<SessionRecord, 'dismissedReferences'>,
): Set<string> {
  const keys = new Set<string>()
  for (const url of record.dismissedReferences ?? []) {
    const key = githubReferenceKey(url)
    if (key) keys.add(key)
  }
  return keys
}

/** A row's pull requests: the ones it opened, newest first, then its branch's if not among them. */
export function sessionPullRequests(
  record: SessionRecord,
  branchUrl: string | null,
  git: GitServiceApi | null,
): SessionPullRequest[] {
  const dismissed = dismissedReferenceKeys(record)
  const urls = [...(record.pullRequests ?? [])].reverse()
  if (branchUrl && !urls.includes(branchUrl)) urls.push(branchUrl)
  return urls.flatMap((url) => {
    const ref = pullRequestReferenceOf(url)
    if (!ref) return []
    const key = githubReferenceKey(url)
    if (key && dismissed.has(key)) return []
    const known = git?.knownPullRequest(url) ?? null
    return [
      {
        url,
        owner: ref.owner,
        repo: ref.repo,
        number: ref.number,
        state: known?.state ?? null,
        failing: known?.failing ?? false,
      },
    ]
  })
}
