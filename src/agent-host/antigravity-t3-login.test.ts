import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AntigravityLoginManager,
  extractGoogleAuthUrl,
  readAntigravityOAuthEmail,
} from './antigravity-t3-login'

const temps: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-login-test-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('antigravity-login', () => {
  it('extracts Google OAuth URLs and reads signed-in email from isolated folders', async () => {
    const url = extractGoogleAuthUrl(
      'Open this link in a browser:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=abc&state=123\n',
    )
    expect(url).toBe('https://accounts.google.com/o/oauth2/auth?client_id=abc&state=123')

    const home = await makeTempDir()
    await mkdir(path.join(home, 'antigravity-acp'), { recursive: true })
    await writeFile(
      path.join(home, 'antigravity-acp', 'antigravity-oauth-token'),
      JSON.stringify({ id_token_email: 'alice@example.com' }),
    )
    expect(await readAntigravityOAuthEmail(home)).toBe('alice@example.com')
  })

  it('runs T3-style --login flow: captures auth URL, submits code via stdin, and reports email', async () => {
    const home = await makeTempDir()
    await mkdir(path.join(home, 'antigravity-acp'), { recursive: true })
    const fakeScript = path.join(home, 'fake-agy.mjs')
    await writeFile(
      fakeScript,
      `
import { writeFileSync } from 'node:fs';
import path from 'node:path';
const home = process.env.TEST_HOME;
console.log('Open this link in a browser to log in with Google:');
console.log('  https://accounts.google.com/o/oauth2/auth?client_id=test&code_challenge=xyz');
process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk;
  if (buf.includes('\\n')) {
    const trimmed = buf.trim();
    if (trimmed === 'valid-oauth-code') {
      writeFileSync(
        path.join(home, 'antigravity-acp', 'antigravity-oauth-token'),
        JSON.stringify({ id_token_email: 'tony@example.com' }),
      );
      process.exit(0);
    } else {
      console.error('Invalid authorization code');
      process.exit(1);
    }
  }
});
`,
    )

    let signedInEmail: string | null = null
    const manager = new AntigravityLoginManager({
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      resolveTarget: async () => ({
        command: process.execPath,
        args: [fakeScript],
        env: { TEST_HOME: home },
        homeDir: home,
        isolated: true,
      }),
      onSignedIn: async (_agentId, email) => {
        signedInEmail = email
      },
      log: () => {},
    })

    const started = await manager.start('antigravity~tony')
    expect(started.phase).toBe('awaiting_code')
    expect(started.authUrl).toBe(
      'https://accounts.google.com/o/oauth2/auth?client_id=test&code_challenge=xyz',
    )

    const done = await manager.submit('antigravity~tony', 'valid-oauth-code')
    expect(done.phase).toBe('succeeded')
    expect(done.email).toBe('tony@example.com')
    expect(signedInEmail).toBe('tony@example.com')
    await manager.stopAll()
  })
})
