// Native Electron login window for Gitee: signs in via gitee.com (password, SMS, WeChat QR, etc.),
// pre-fills required Personal Access Token scopes, captures the generated token automatically,
// and verifies it against Gitee API v5 before returning.

import { BrowserWindow, session } from 'electron'
import type { GiteeSignInResult } from '@shared/ipc'
import { createLogger } from './log'

const log = createLogger('gitee-auth')

const GITEE_PARTITION = 'persist:gitee-auth'
const GITEE_PAT_NEW_URL = 'https://gitee.com/profile/personal_access_tokens/new'
const GITEE_USER_API = 'https://gitee.com/api/v5/user'
const TOKEN_CONSOLE_PREFIX = '__KETTU_GITEE_TOKEN__:'
const VERIFY_TIMEOUT_MS = 10_000

let activeSignIn: { window: BrowserWindow; promise: Promise<GiteeSignInResult> } | null = null

/** Verifies a candidate Gitee token against `GET /api/v5/user`. */
async function verifyCandidateToken(
  token: string,
): Promise<{ login: string; name: string | null } | null> {
  const trimmed = token.trim()
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(trimmed)) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS)
  timer.unref()
  try {
    const url = `${GITEE_USER_API}?access_token=${encodeURIComponent(trimmed)}`
    const response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'Kettu-Desktop' },
      signal: controller.signal,
    })
    if (!response.ok) return null
    const data = (await response.json()) as Record<string, unknown>
    const login = typeof data?.login === 'string' ? data.login.trim() : ''
    if (!login) return null
    const name = typeof data?.name === 'string' && data.name.trim() ? data.name.trim() : null
    return { login, name }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Page helper injected on `gitee.com`:
 * - Adds a subtle non-blocking guide banner at the top.
 * - On `/profile/personal_access_tokens/new`, fills description and checks `user_info`,
 *   `projects`, `pull_requests`, and `issues`.
 * - On `/profile/personal_access_tokens*`, observes fetch/XHR, DOM mutations, and clipboard copy
 *   events to forward candidate generated tokens to main for live verification.
 */
function buildPageHelperScript(isZh: boolean): string {
  const loginHint = isZh
    ? '请登录 Gitee 账号（支持微信扫码、手机验证码或账号密码），登录后将自动进入授权。'
    : 'Sign in to Gitee (QR, phone, or password). Kettu will continue authorization automatically.'
  const tokenHint = isZh
    ? '已自动勾选 Kettu 所需权限（用户信息、仓库、PR），点击下方「提交」并完成安全验证即可自动登录。'
    : 'Required Kettu scopes are pre-selected. Click Submit and complete verification to finish sign-in.'

  return `(() => {
    const PREFIX = ${JSON.stringify(TOKEN_CONSOLE_PREFIX)};
    const LOGIN_HINT = ${JSON.stringify(loginHint)};
    const TOKEN_HINT = ${JSON.stringify(tokenHint)};
    const path = location.pathname || '';

    function showBanner(text) {
      let bar = document.getElementById('__kettu_gitee_banner');
      if (!bar) {
        bar = document.createElement('div');
        bar.id = '__kettu_gitee_banner';
        bar.style.cssText =
          'position:fixed;top:0;left:0;right:0;z-index:2147483647;' +
          'background:#18181b;color:#f4f4f5;font:500 12.5px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;' +
          'padding:9px 36px 9px 14px;box-shadow:0 2px 10px rgba(0,0,0,.22);border-bottom:1px solid rgba(255,255,255,.12);';
        const close = document.createElement('button');
        close.type = 'button';
        close.textContent = '×';
        close.style.cssText =
          'position:absolute;right:10px;top:50%;transform:translateY(-50%);background:none;border:0;' +
          'color:#a1a1aa;font-size:16px;cursor:pointer;padding:2px 6px;line-height:1;';
        close.onclick = () => bar && bar.remove();
        const span = document.createElement('span');
        span.id = '__kettu_gitee_banner_text';
        bar.appendChild(span);
        bar.appendChild(close);
        document.documentElement.appendChild(bar);
      }
      const span = document.getElementById('__kettu_gitee_banner_text');
      if (span) span.textContent = text;
    }

    if (path.startsWith('/login') || path.startsWith('/users/sign_in')) {
      showBanner(LOGIN_HINT);
      return;
    }

    if (!path.startsWith('/profile/personal_access_tokens')) return;

    showBanner(TOKEN_HINT);

    // 1. Pre-fill description and scopes on the new token form
    if (path === '/profile/personal_access_tokens/new' || path.startsWith('/profile/personal_access_tokens/new/')) {
      const fillForm = () => {
        const desc =
          document.querySelector('input[name="personal_access_token[description]"]') ||
          document.querySelector('input[name*="description"]') ||
          document.querySelector('#personal_access_token_description');
        if (desc && desc instanceof HTMLInputElement && !desc.value.trim()) {
          desc.value = 'Kettu Desktop';
          desc.dispatchEvent(new Event('input', { bubbles: true }));
          desc.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const wanted = new Set(['user_info', 'projects', 'pull_requests', 'issues']);
        const boxes = document.querySelectorAll('input[type="checkbox"]');
        for (const box of boxes) {
          if (!(box instanceof HTMLInputElement)) continue;
          const val = (box.value || '').toLowerCase();
          const name = (box.name || '').toLowerCase();
          const id = (box.id || '').toLowerCase();
          const label = box.closest('label')?.textContent?.toLowerCase() || '';
          const match =
            wanted.has(val) ||
            Array.from(wanted).some((w) => name.includes(w) || id.includes(w) || label.includes(w));
          if (match && !box.checked && !box.disabled) {
            box.click();
            if (!box.checked) {
              box.checked = true;
              box.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }
        }
      };
      fillForm();
      setTimeout(fillForm, 400);
      setTimeout(fillForm, 1200);
    }

    // 2. Capture newly generated token without copy-paste
    if (window.__kettuGiteeTokenHooked) return;
    window.__kettuGiteeTokenHooked = true;

    const reported = new Set();
    const getCsrf = () => {
      const m = document.querySelector('meta[name="csrf-token"]');
      return m ? m.getAttribute('content') || '' : '';
    };

    const emit = (raw) => {
      if (typeof raw !== 'string') return;
      const val = raw.trim();
      if (!val || val === getCsrf() || reported.has(val)) return;
      if (!/^[0-9a-f]{32}$/i.test(val) && !/^[A-Za-z0-9_-]{32,64}$/.test(val)) return;
      reported.add(val);
      console.info(PREFIX + val);
    };

    const scanText = (text) => {
      if (!text || typeof text !== 'string') return;
      // Try JSON first for exact token fields
      if (text.trim().startsWith('{')) {
        try {
          const obj = JSON.parse(text);
          const candidates = [
            obj?.token,
            obj?.access_token,
            obj?.private_token,
            obj?.data?.token,
            obj?.data?.access_token,
            obj?.personal_access_token?.token,
          ];
          for (const c of candidates) {
            if (typeof c === 'string') emit(c);
          }
        } catch {}
      }
      const matches = text.match(/\\b[0-9a-f]{32}\\b/gi);
      if (matches) {
        for (const m of matches.slice(0, 8)) emit(m);
      }
    };

    // Hook fetch
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = async function(...args) {
        const res = await origFetch.apply(this, args);
        try {
          const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
          const method = (args[1]?.method || args[0]?.method || 'GET').toUpperCase();
          if (method === 'POST' && url.includes('personal_access_token')) {
            res.clone().text().then(scanText).catch(() => {});
          }
        } catch {}
        return res;
      };
    }

    // Hook XMLHttpRequest
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
      this.__kettuMethod = String(method || 'GET').toUpperCase();
      this.__kettuUrl = String(url || '');
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function(...args) {
      this.addEventListener('load', () => {
        try {
          if (this.__kettuMethod === 'POST' && String(this.__kettuUrl).includes('personal_access_token')) {
            scanText(this.responseText || '');
          }
        } catch {}
      });
      return origSend.apply(this, args);
    };

    // Hook clipboard copy
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      const origWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = function(text) {
        try { scanText(String(text || '')); } catch {}
        return origWrite(text);
      };
    }
    document.addEventListener('copy', () => {
      try {
        const sel = window.getSelection()?.toString() || '';
        if (sel) scanText(sel);
      } catch {}
    });

    // Scan DOM for newly displayed token in modals, readonly inputs, or clipboard buttons
    const scanDom = () => {
      const skipNames = new Set(['authenticity_token', 'utf8', 'password', 'user[password]']);
      for (const el of document.querySelectorAll('[data-clipboard-text]')) {
        const v = el.getAttribute('data-clipboard-text');
        if (v) scanText(v);
      }
      for (const el of document.querySelectorAll('input, textarea')) {
        if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) continue;
        if (el.type === 'hidden' || el.type === 'password' || skipNames.has(el.name)) continue;
        if (el.value && /^[0-9a-f]{32}$/i.test(el.value.trim())) emit(el.value);
      }
      for (const el of document.querySelectorAll('.ui.modal.active, [class*="modal"], .token-value, .access-token, code')) {
        const txt = el.textContent || '';
        if (txt.length > 0 && txt.length < 4000) scanText(txt);
      }
    };

    const observer = new MutationObserver(() => scanDom());
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    setInterval(scanDom, 600);
    scanDom();
  })();`
}

/**
 * Opens an in-app Gitee sign-in window so the user can sign in directly on gitee.com
 * (WeChat QR, phone SMS, password, etc.) and automatically capture a verified token.
 */
export function signInGitee(parent: BrowserWindow | null, locale = 'zh-CN'): Promise<GiteeSignInResult> {
  if (activeSignIn && !activeSignIn.window.isDestroyed()) {
    activeSignIn.window.focus()
    return activeSignIn.promise
  }

  const isZh = locale.toLowerCase().startsWith('zh')
  const authSession = session.fromPartition(GITEE_PARTITION)

  const promise = new Promise<GiteeSignInResult>((resolve) => {
    let settled = false
    const finish = (result: GiteeSignInResult): void => {
      if (settled) return
      settled = true
      activeSignIn = null
      if (!win.isDestroyed()) win.close()
      resolve(result)
    }

    const win = new BrowserWindow({
      parent: parent && !parent.isDestroyed() ? parent : undefined,
      width: 560,
      height: 740,
      minWidth: 460,
      minHeight: 580,
      show: true,
      autoHideMenuBar: true,
      title: isZh ? '登录 Gitee' : 'Sign in to Gitee',
      webPreferences: {
        partition: GITEE_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    // Allow HTTPS popups (e.g., WeChat QR / QQ / GitHub third-party login) inside the same partition.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:\/\//i.test(url)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            parent: win,
            width: 520,
            height: 660,
            autoHideMenuBar: true,
            webPreferences: {
              partition: GITEE_PARTITION,
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
            },
          },
        }
      }
      return { action: 'deny' }
    })

    const seenCandidates = new Set<string>()
    let redirectCount = 0

    win.webContents.on('console-message', (event) => {
      const message = event.message ?? ''
      if (!message.startsWith(TOKEN_CONSOLE_PREFIX)) return
      const candidate = message.slice(TOKEN_CONSOLE_PREFIX.length).trim()
      if (!candidate || seenCandidates.has(candidate) || settled) return
      seenCandidates.add(candidate)

      void verifyCandidateToken(candidate).then((user) => {
        if (!user || settled) return
        log.info('Gitee direct sign-in verified', { login: user.login })
        finish({ ok: true, token: candidate, login: user.login, name: user.name })
      })
    })

    win.webContents.on('did-finish-load', () => {
      if (settled || win.isDestroyed()) return
      const currentUrl = win.webContents.getURL()
      let parsed: URL
      try {
        parsed = new URL(currentUrl)
      } catch {
        return
      }
      if (parsed.hostname !== 'gitee.com' && parsed.hostname !== 'www.gitee.com') return

      const pathname = parsed.pathname
      const onAuthPage =
        pathname.startsWith('/login') ||
        pathname.startsWith('/signup') ||
        pathname.startsWith('/oauth') ||
        pathname.startsWith('/two_factor') ||
        pathname.startsWith('/users/sign_in') ||
        pathname.startsWith('/password') ||
        pathname.startsWith('/profile/personal_access_tokens')

      if (!onAuthPage && redirectCount < 3) {
        void authSession.cookies.get({ domain: 'gitee.com' }).then((cookies) => {
          if (settled || win.isDestroyed()) return
          const loggedIn = cookies.some(
            (c) =>
              c.name === 'user_id' ||
              c.name === 'remember_user_token' ||
              c.name === 'gitee-session-n',
          )
          if (loggedIn) {
            redirectCount += 1
            void win.loadURL(GITEE_PAT_NEW_URL)
          }
        })
        return
      }

      void win.webContents.executeJavaScript(buildPageHelperScript(isZh)).catch(() => {})
    })

    win.on('closed', () => {
      finish({ ok: false, cancelled: true })
    })

    activeSignIn = { window: win, promise: null as unknown as Promise<GiteeSignInResult> }
    void win.loadURL(GITEE_PAT_NEW_URL).catch((error: unknown) => {
      log.warn('Failed to load Gitee sign-in page', {
        error: error instanceof Error ? error.message : String(error),
      })
      finish({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  })

  if (activeSignIn) activeSignIn.promise = promise
  return promise
}

/** Clears cached Gitee login cookies/session so the next sign-in starts with a fresh account. */
export async function signOutGitee(): Promise<void> {
  const authSession = session.fromPartition(GITEE_PARTITION)
  await authSession.clearStorageData({
    storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers'],
  })
}
