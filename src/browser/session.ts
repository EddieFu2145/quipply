import path from 'node:path';
import os from 'node:os';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { chromium, type Browser, type Page } from 'playwright';
import { browserWsUrl, listTargets, RawCdp, RawPage } from './cdp-raw';
import { assertBrowserAllowed } from './kill-switch';
import { raiseWindow } from './foreground';

/**
 * The browser the app fills forms in (docs/research/anti-bot-detection.md §4.1–4.2).
 *
 * The app launches your installed Chrome itself, with its own profile folder (never your everyday profile) and only
 * these switches: a local debugging port, `--disable-blink-features=AutomationControlled` (so `navigator.webdriver`
 * is false), first-run suppression and the window position. None of Playwright's ~35 default switches, no
 * `--no-sandbox`, no `--enable-automation`. No stealth scripts and no fingerprint changes: everything else is the
 * real browser. CAPTCHAs are never solved.
 *
 * Playwright connects over CDP only while it fills. While connected, CDP's Runtime domain is on, which hCaptcha can
 * detect; so before a takeover (you may solve a CAPTCHA) and before an approved submit, the app disconnects
 * (`detach()`) and the page's probe reads clean again within about a second. After that only `raw()` is used: plain
 * mouse input and value-only evaluation that never enable Runtime.
 */
export type PageSession = {
  /** The page while attached. After detach(), call attach() first. */
  readonly page: Page;
  close: () => Promise<void>;
  /** Off-screen windows: move the same window onto the screen. */
  show?: () => Promise<void>;
  /** Own-launched Chrome: disconnect Playwright, keeping the window and page alive. */
  detach?: () => Promise<void>;
  /** Own-launched Chrome: reconnect Playwright to the same page. */
  attach?: () => Promise<Page>;
  /** Own-launched Chrome: a Runtime-free client for the page (use after detach()). */
  raw?: () => Promise<RawPage>;
  /** Own-launched Chrome: whether Playwright is connected. */
  attached?: () => boolean;
};
export type OpenPage = () => Promise<PageSession>;

const SIZE = { width: 1280, height: 1000 };
const OFF_SCREEN = { left: -32000, top: -32000 };
export const ON_SCREEN = { left: 80, top: 40 };

/** Keep an off-screen window working at full speed: Chrome otherwise throttles windows it thinks nobody sees. */
const NO_THROTTLE = ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'];

export type Placement = 'offscreen' | 'onscreen' | 'headless';

/** The switches the app's own launch uses, in full (tests check this list). */
export function chromeArgs(profileDir: string, placement: Placement): string[] {
  const at = placement === 'offscreen' ? OFF_SCREEN : ON_SCREEN;
  return [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--disable-blink-features=AutomationControlled',
    '--no-first-run',
    '--no-default-browser-check',
    `--window-position=${at.left},${at.top}`,
    `--window-size=${SIZE.width},${SIZE.height}`,
    ...(placement === 'offscreen' ? NO_THROTTLE : []),
    // Tests only: no window at all.
    ...(placement === 'headless' ? ['--headless=new'] : []),
    'about:blank',
  ];
}

/** Switches for a plain user-facing Chrome window on the app's profile (no debugging port or automation). */
export function userBrowserArgs(profileDir: string): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    '--disable-blink-features=AutomationControlled',
    '--no-first-run',
    '--no-default-browser-check',
    `--window-position=${ON_SCREEN.left},${ON_SCREEN.top}`,
    `--window-size=${SIZE.width},${SIZE.height}`,
    'about:blank',
  ];
}

const userBrowsers = new Map<string, ChildProcess>();

export function isUserBrowserOpen(dataDir: string): boolean {
  const proc = userBrowsers.get(path.resolve(dataDir));
  return Boolean(proc && proc.exitCode === null && !proc.killed);
}

/** Open a plain Chrome window using Quipply's isolated browser-profile so the user can sign in to accounts. */
export async function openUserBrowser(dataDir: string): Promise<{ opened: boolean; alreadyOpen: boolean; profileDir: string }> {
  assertBrowserAllowed();
  const key = path.resolve(dataDir);
  const profileDir = path.join(key, 'browser-profile');
  mkdirSync(profileDir, { recursive: true });
  const existing = userBrowsers.get(key);
  if (existing && existing.exitCode === null && !existing.killed) {
    // Launching Chrome with the same user-data-dir asks the running instance to open/focus a window.
    spawn(findChrome(), userBrowserArgs(profileDir), { stdio: 'ignore', detached: true }).unref();
    return { opened: false, alreadyOpen: true, profileDir };
  }
  const proc = spawn(findChrome(), userBrowserArgs(profileDir), { stdio: 'ignore', detached: true });
  proc.unref();
  userBrowsers.set(key, proc);
  proc.once('exit', () => {
    if (userBrowsers.get(key) === proc) userBrowsers.delete(key);
  });
  // Brief wait to detect if Chrome immediately handed off to an already-open takeover window or failed.
  await sleep(300);
  if (proc.exitCode !== null) {
    if (userBrowsers.get(key) === proc) userBrowsers.delete(key);
    if (proc.exitCode !== 0) throw new Error('Chrome failed to start.');
    return { opened: false, alreadyOpen: true, profileDir };
  }
  return { opened: true, alreadyOpen: false, profileDir };
}

export function closeUserBrowser(dataDir: string): boolean {
  const key = path.resolve(dataDir);
  const proc = userBrowsers.get(key);
  if (!proc || proc.exitCode !== null) {
    userBrowsers.delete(key);
    return false;
  }
  userBrowsers.delete(key);
  proc.kill();
  return true;
}

/** Your installed Chrome, else Playwright's bundled Chromium. CHROME_PATH overrides. */
export function findChrome(): string {
  const env = process.env.CHROME_PATH;
  if (env && existsSync(env)) return env;
  const candidates =
    process.platform === 'win32'
      ? [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
          .filter((x): x is string => Boolean(x))
          .map((base) => path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'))
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')]
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'];
  return candidates.find((c) => existsSync(c)) ?? chromium.executablePath();
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Spawn options for own-launched Chrome: never hide off-screen GUI windows with SW_HIDE on Windows or show() cannot un-hide them. */
export function chromeSpawnOptions(placement: Placement) {
  return { stdio: 'ignore' as const, windowsHide: placement === 'headless' };
}

/** Start Chrome and wait for its DevTools port (written by Chrome to the profile's DevToolsActivePort file). */
async function spawnChrome(profileDir: string, placement: Placement): Promise<{ proc: ChildProcess; port: number }> {
  assertBrowserAllowed();
  mkdirSync(profileDir, { recursive: true });
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  rmSync(portFile, { force: true });
  const proc = spawn(findChrome(), chromeArgs(profileDir, placement), chromeSpawnOptions(placement));
  let exited = false;
  proc.on('exit', () => {
    exited = true;
  });
  for (let waited = 0; waited < 20_000; waited += 100) {
    if (existsSync(portFile)) {
      const port = Number(readFileSync(portFile, 'utf8').split(/\r?\n/)[0]);
      if (port > 0) return { proc, port };
    }
    if (exited) throw new Error("The app's browser is already open (or Chrome failed to start). Close its window and try again.");
    await sleep(100);
  }
  proc.kill();
  throw new Error('Chrome did not start in time.');
}

async function browserCall<T>(port: number, method: string, params: Record<string, unknown>): Promise<T> {
  const cdp = await RawCdp.connect(await browserWsUrl(port));
  try {
    return await cdp.send<T>(method, params);
  } finally {
    cdp.close();
  }
}

/** Move a page's window with the browser-level DevTools endpoint (works attached or not). */
async function placeWindow(port: number, targetId: string, at: { left: number; top: number }, pid?: number) {
  const { windowId } = await browserCall<{ windowId: number }>(port, 'Browser.getWindowForTarget', { targetId });
  const onScreen = at.left >= 0 && at.top >= 0;
  // Windows won't let a background app raise a window over the one you're using, but it does bring a window it
  // restores from minimized to the top. So minimize first, then restore, when it should come to you.
  if (onScreen) await browserCall(port, 'Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } }).catch(() => undefined);
  await browserCall(port, 'Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  await browserCall(port, 'Browser.setWindowBounds', { windowId, bounds: { ...at, ...SIZE } });
  if (onScreen) {
    await browserCall(port, 'Target.activateTarget', { targetId }).catch(() => undefined);
    // Above every other window, with focus (Windows): found by its tab title, which titles the window.
    await sleep(150);
    const title = (await listTargets(port).catch(() => [])).find((t) => t.id === targetId)?.title ?? '';
    if (title) await raiseWindow(pid, title);
  }
}

type ChromePoolEntry = { proc: ChildProcess; port: number; targets: Set<string>; placement: Placement };
const chromePool = new Map<string, ChromePoolEntry>();

/** Launch the app's own Chrome (or open a new window in its running process) and connect Playwright to that tab. */
export async function launchSession(dataDir: string, placement: Placement): Promise<PageSession> {
  assertBrowserAllowed(); // QUIPPLY_NO_BROWSER=1: scratch and QA servers never open a browser
  const profileDir = path.join(dataDir, 'browser-profile');
  const poolKey = path.resolve(profileDir);

  let entry = chromePool.get(poolKey);
  let targetId: string | undefined;
  if (entry && entry.proc.exitCode === null && !entry.proc.killed && (entry.placement === 'headless') === (placement === 'headless')) {
    const created = await browserCall<{ targetId: string }>(entry.port, 'Target.createTarget', { url: 'about:blank', newWindow: true }).catch(() => null);
    if (created?.targetId) {
      targetId = created.targetId;
      entry.targets.add(targetId);
    }
  }
  if (!targetId || !entry) {
    // The sign-in window from Settings › Browser profile holds the same profile without a debugging port, so a new
    // Chrome would just hand off to it and the app couldn't reach the form.
    if (placement !== 'headless' && isUserBrowserOpen(dataDir)) {
      throw new Error('Close the Chrome window you opened from Settings › Browser profile first: forms open in the same browser profile, and the app can\'t reach it while that window is open.');
    }
    const { proc, port } = await spawnChrome(profileDir, placement);
    const firstId = (await listTargets(port)).find((t) => t.type === 'page')?.id;
    if (!firstId) {
      proc.kill();
      throw new Error('Chrome started without a tab.');
    }
    targetId = firstId;
    entry = { proc, port, targets: new Set([targetId]), placement };
    const createdEntry = entry;
    chromePool.set(poolKey, createdEntry);
    proc.once('exit', () => {
      if (chromePool.get(poolKey) === createdEntry) chromePool.delete(poolKey);
    });
  }

  const activeEntry = entry;
  const activeTargetId = targetId;
  let browser: Browser | null = null;
  let page: Page | null = null;
  let closed = false;

  const attach = async (): Promise<Page> => {
    if (browser?.isConnected() && page && !page.isClosed()) return page;
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${activeEntry.port}`);
    const context = browser.contexts()[0] ?? (await browser.newContext());
    // The same tab: Playwright's guid differs per connection, so match by DevTools target id.
    let found: Page | null = null;
    for (const p of context.pages()) {
      const s = await context.newCDPSession(p);
      const info = (await s.send('Target.getTargetInfo').catch(() => null)) as { targetInfo?: { targetId: string } } | null;
      await s.detach().catch(() => undefined);
      if (info?.targetInfo?.targetId === activeTargetId) found = p;
    }
    if (!found) {
      activeEntry.targets.delete(activeTargetId);
      throw new Error('The form window is gone.');
    }
    page = found;
    page.once('close', () => {
      activeEntry.targets.delete(activeTargetId);
    });
    return page;
  };
  const detach = async () => {
    const b = browser;
    browser = null;
    page = null;
    // Over CDP, close() only disconnects: Chrome and the page stay as they are.
    if (b) await b.close().catch(() => undefined);
  };
  const close = async () => {
    if (closed) return;
    closed = true;
    await detach();
    activeEntry.targets.delete(activeTargetId);
    if (activeEntry.targets.size > 0 && activeEntry.proc.exitCode === null) {
      await browserCall(activeEntry.port, 'Target.closeTarget', { targetId: activeTargetId }).catch(() => undefined);
      return;
    }
    if (chromePool.get(poolKey) === activeEntry) chromePool.delete(poolKey);
    await browserCall(activeEntry.port, 'Browser.close', {}).catch(() => undefined);
    for (let i = 0; i < 30 && activeEntry.proc.exitCode === null; i++) await sleep(100);
    if (activeEntry.proc.exitCode === null) activeEntry.proc.kill();
  };

  await attach();
  if (placement !== 'headless') await placeWindow(activeEntry.port, activeTargetId, placement === 'offscreen' ? OFF_SCREEN : ON_SCREEN, activeEntry.proc.pid).catch(() => undefined);

  return {
    get page() {
      if (!page) throw new Error('Not connected to the form window (detached).');
      return page;
    },
    close,
    detach,
    attach,
    attached: () => Boolean((browser as Browser | null)?.isConnected()),
    raw: () => RawPage.open(activeEntry.port, activeTargetId),
    show: placement === 'headless' ? undefined : () => placeWindow(activeEntry.port, activeTargetId, ON_SCREEN, activeEntry.proc.pid),
  };
}

/** Background runs: a real Chrome window placed off-screen, so nothing shows while it fills. `show()` hands it over. */
export function offScreenOpener(dataDir: string): OpenPage {
  return async () => (assertBrowserAllowed(), launchSession(dataDir, 'offscreen'));
}

/** A window on the screen: a takeover started from scratch, or a run that may submit by itself (research S6). */
export function visibleOpener(dataDir: string): OpenPage {
  return async () => (assertBrowserAllowed(), launchSession(dataDir, 'onscreen'));
}

/** Tests and harness checks: the same launch without any window. */
export function headlessOpener(dataDir: string): OpenPage {
  return async () => (assertBrowserAllowed(), launchSession(dataDir, 'headless'));
}
