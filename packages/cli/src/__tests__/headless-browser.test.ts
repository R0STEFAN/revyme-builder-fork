import { describe, it, expect } from 'vitest';
import {
  getChromiumCandidates,
  findChromiumExecutable,
  createBrowserLaunchArgs,
} from '../headless-browser';
import { resolvePreviewRouteFromFiles } from '../mcp';

describe('headless-browser cross-platform Chromium discovery', () => {
  it('discovers Arch Linux / Linux Chromium, Chrome, Brave, and XDG Playwright cache binaries', () => {
    const linuxCandidates = getChromiumCandidates({
      platform: 'linux',
      env: { PATH: '/usr/local/bin:/usr/bin', XDG_CACHE_HOME: '/home/rostyslav/.cache' },
      homeDirectory: '/home/rostyslav',
      readdir: (dir) => (dir === '/home/rostyslav/.cache/ms-playwright' ? ['chromium-1169'] : []),
      getChromeLauncherPaths: () => [],
    });

    const paths = linuxCandidates.map((c) => c.path);
    expect(paths).toContain('/usr/bin/chromium');
    expect(paths).toContain('/usr/bin/google-chrome-stable');
    expect(paths).toContain('/usr/bin/brave');
    expect(paths).toContain('/home/rostyslav/.cache/ms-playwright/chromium-1169/chrome-linux64/chrome');

    const foundArch = findChromiumExecutable({
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      homeDirectory: '/home/rostyslav',
      isExecutable: (p) => p === '/usr/bin/chromium',
      readdir: () => [],
      getChromeLauncherPaths: () => [],
    });
    expect(foundArch).toEqual({
      path: '/usr/bin/chromium',
      source: 'path',
      browser: 'chromium',
    });
  });

  it('discovers Windows Chrome and Edge without Playwright binaries', () => {
    const foundEdge = findChromiumExecutable({
      platform: 'win32',
      env: {
        PATH: 'C:\\Windows\\System32',
        PROGRAMFILES: 'C:\\Program Files',
        'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
        LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local',
      },
      homeDirectory: 'C:\\Users\\Test',
      isExecutable: (p) => p === 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      readdir: () => [],
      getChromeLauncherPaths: () => [],
    });

    expect(foundEdge).toEqual({
      path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      source: 'platform',
      browser: 'edge',
    });
  });

  it('honors explicit REVYME_BROWSER_PATH / CHROME_PATH overrides first', () => {
    const foundEnv = findChromiumExecutable({
      platform: 'linux',
      env: { REVYME_BROWSER_PATH: '/opt/custom/chromium' },
      isExecutable: (p) => p === '/opt/custom/chromium',
      readdir: () => [],
      getChromeLauncherPaths: () => [],
    });
    expect(foundEnv).toEqual({
      path: '/opt/custom/chromium',
      source: 'env',
      browser: 'chromium',
    });
  });

  it('builds Linux-safe headless CDP launch arguments', () => {
    const regularLinux = createBrowserLaunchArgs({
      userDataDir: '/tmp/revyme-cdp-1',
      platform: 'linux',
      uid: 1000,
    });
    expect(regularLinux).toContain('--headless=new');
    expect(regularLinux).toContain('--disable-dev-shm-usage');
    expect(regularLinux).toContain('--remote-debugging-port=0');
    expect(regularLinux).not.toContain('--no-sandbox');

    const rootLinux = createBrowserLaunchArgs({
      userDataDir: '/tmp/revyme-cdp-2',
      platform: 'linux',
      uid: 0,
    });
    expect(rootLinux).toContain('--no-sandbox');

    const win = createBrowserLaunchArgs({
      userDataDir: 'C:\\Temp\\revyme-cdp-3',
      platform: 'win32',
    });
    expect(win).toContain('--headless=new');
    expect(win).not.toContain('--disable-dev-shm-usage');
    expect(win).not.toContain('--no-sandbox');
  });

  it('resolves preview routes from Next.js client page paths and CMS data', () => {
    const files = new Map<string, string>([
      ['cms/services.json', JSON.stringify([{ _slug: 'web-development-data-driven' }])],
    ]);
    expect(resolvePreviewRouteFromFiles('app/page.client.tsx', files)).toBe('/');
    expect(resolvePreviewRouteFromFiles('app/services/page.client.tsx', files)).toBe('/services');
    expect(resolvePreviewRouteFromFiles('app/(marketing)/about/page.client.tsx', files)).toBe('/about');
    expect(resolvePreviewRouteFromFiles('app/services/[slug]/page.client.tsx', files)).toBe('/services/web-development-data-driven');
  });
});
