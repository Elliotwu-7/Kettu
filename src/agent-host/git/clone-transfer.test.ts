import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import type { Exec } from './exec'
import {
  createProjectTransferManager,
  extractTarGzToDirectory,
  normalizeCloneUrl,
  packDirectoryToTarGz,
  repoFolderNameFromUrl,
} from './clone-transfer'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

async function makeTempDir(prefix = 'kettu-clone-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const realExec: Exec = async (command, args, options) => {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      cwd: options?.cwd,
      timeout: options?.timeoutMs,
      encoding: 'utf8',
    })
    return { code: 0, stdout, stderr, failure: null, message: '' }
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string }
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
      failure: e.code === 'ENOENT' ? 'not-found' : null,
      message: e.message ?? String(err),
    }
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('normalizeCloneUrl & repoFolderNameFromUrl', () => {
  it('expands owner/repo shorthand for GitHub and Gitee', () => {
    expect(normalizeCloneUrl('octocat/hello-world', 'github')).toBe(
      'https://github.com/octocat/hello-world.git',
    )
    expect(normalizeCloneUrl('oschina/gitee-cli', 'gitee')).toBe(
      'https://gitee.com/oschina/gitee-cli.git',
    )
    expect(normalizeCloneUrl('git@gitee.com:team/proj.git', 'gitee')).toBe(
      'git@gitee.com:team/proj.git',
    )
    expect(() => normalizeCloneUrl('--upload-pack=evil', 'github')).toThrow()
    expect(() => normalizeCloneUrl('file:///etc/passwd', 'github')).toThrow()
  })

  it('derives clean folder names from URLs', () => {
    expect(repoFolderNameFromUrl('https://github.com/a/my-repo.git')).toBe('my-repo')
    expect(repoFolderNameFromUrl('git@gitee.com:a/demo.git')).toBe('demo')
    expect(repoFolderNameFromUrl('owner/sub_proj')).toBe('sub_proj')
  })
})

describe('tar.gz pack & extract', () => {
  it('packs files while skipping node_modules and extracts cleanly', async () => {
    const root = await makeTempDir()
    const src = path.join(root, 'src')
    const dst = path.join(root, 'dst')
    const archive = path.join(root, 'out.tar.gz')

    await mkdir(path.join(src, 'nested'), { recursive: true })
    await mkdir(path.join(src, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(path.join(src, 'hello.txt'), 'hello world', 'utf8')
    await writeFile(path.join(src, 'nested', 'data.json'), '{"ok":true}', 'utf8')
    await writeFile(path.join(src, 'node_modules', 'pkg', 'index.js'), 'skip me', 'utf8')

    const size = await packDirectoryToTarGz(src, archive)
    expect(size).toBeGreaterThan(0)

    await extractTarGzToDirectory(archive, dst)
    expect(await readFile(path.join(dst, 'hello.txt'), 'utf8')).toBe('hello world')
    expect(await readFile(path.join(dst, 'nested', 'data.json'), 'utf8')).toBe('{"ok":true}')
    await expect(readFile(path.join(dst, 'node_modules', 'pkg', 'index.js'), 'utf8')).rejects.toThrow()
  })
})

describe('ProjectTransferManager git-bundle & archive transfer', () => {
  it('transfers a git repository via chunked git bundle and restores remotes + branch', async () => {
    const root = await makeTempDir()
    const src = path.join(root, 'source-repo')
    const dst = path.join(root, 'cloned-repo')
    await mkdir(src, { recursive: true })

    await realExec('git', ['init', '-b', 'main'], { cwd: src, timeoutMs: 15_000 })
    await realExec('git', ['config', 'user.email', 'test@example.com'], { cwd: src, timeoutMs: 15_000 })
    await realExec('git', ['config', 'user.name', 'Test User'], { cwd: src, timeoutMs: 15_000 })
    await writeFile(path.join(src, 'README.md'), '# Demo\n', 'utf8')
    await realExec('git', ['add', '.'], { cwd: src, timeoutMs: 15_000 })
    await realExec('git', ['commit', '-m', 'init'], { cwd: src, timeoutMs: 15_000 })
    await realExec('git', ['checkout', '-b', 'feat/device-sync'], { cwd: src, timeoutMs: 15_000 })
    await writeFile(path.join(src, 'feature.txt'), 'synced!\n', 'utf8')
    await realExec('git', ['add', '.'], { cwd: src, timeoutMs: 15_000 })
    await realExec('git', ['commit', '-m', 'feature commit'], { cwd: src, timeoutMs: 15_000 })
    await realExec('git', ['remote', 'add', 'origin', 'https://gitee.com/team/demo.git'], {
      cwd: src,
      timeoutMs: 15_000,
    })

    const mgr = createProjectTransferManager(realExec)
    try {
      const prepared = await mgr.prepareTransfer(src)
      expect(prepared.format).toBe('git-bundle')
      expect(prepared.headBranch).toBe('feat/device-sync')
      expect(prepared.remotes).toEqual([{ name: 'origin', url: 'https://gitee.com/team/demo.git' }])

      const { receiveId } = await mgr.receiveTransferStart({
        targetDir: dst,
        format: prepared.format,
        headBranch: prepared.headBranch,
        remotes: prepared.remotes,
      })

      let offset = 0
      while (true) {
        const chunk = await mgr.readTransferChunk(prepared.transferId, offset, 1024)
        if (chunk.data.byteLength > 0) {
          await mgr.receiveTransferChunk(receiveId, chunk.data)
          offset += chunk.data.byteLength
        }
        if (chunk.eof) break
      }
      await mgr.finishTransfer(prepared.transferId)

      const finished = await mgr.receiveTransferFinish(receiveId)
      expect(finished.path).toBe(path.resolve(dst))
      expect(await readFile(path.join(dst, 'feature.txt'), 'utf8')).toBe('synced!\n')

      const branchRes = await realExec('git', ['symbolic-ref', '--short', 'HEAD'], {
        cwd: dst,
        timeoutMs: 15_000,
      })
      expect(branchRes.stdout.trim()).toBe('feat/device-sync')

      const remoteRes = await realExec('git', ['remote', 'get-url', 'origin'], {
        cwd: dst,
        timeoutMs: 15_000,
      })
      expect(remoteRes.stdout.trim()).toBe('https://gitee.com/team/demo.git')
    } finally {
      await mgr.dispose()
    }
  })

  it('falls back to tar-gz for non-git project directories', async () => {
    const root = await makeTempDir()
    const src = path.join(root, 'plain-dir')
    const dst = path.join(root, 'plain-copy')
    await mkdir(src, { recursive: true })
    await writeFile(path.join(src, 'notes.md'), 'plain project', 'utf8')

    const mgr = createProjectTransferManager(realExec)
    try {
      const prepared = await mgr.prepareTransfer(src)
      expect(prepared.format).toBe('tar-gz')
      const { receiveId } = await mgr.receiveTransferStart({
        targetDir: dst,
        format: prepared.format,
      })
      const chunk = await mgr.readTransferChunk(prepared.transferId, 0, prepared.size + 1024)
      await mgr.receiveTransferChunk(receiveId, chunk.data)
      await mgr.finishTransfer(prepared.transferId)
      await mgr.receiveTransferFinish(receiveId)
      expect(await readFile(path.join(dst, 'notes.md'), 'utf8')).toBe('plain project')
    } finally {
      await mgr.dispose()
    }
  })
})
