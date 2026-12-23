import { fileURLToPath } from 'url';
import path, { dirname } from 'path';

import { app, BrowserWindow, ipcMain } from 'electron';
import { chromium } from 'playwright-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';

import { ims } from '@ims-tech-auto/core';
import type { RunnerProgressEvent } from '@ims-tech-auto/core';
import AIModel from '@ims-tech-auto/core/ai/AIModel.js';
import HumanBehaviorPlugin from '@ims-tech-auto/core/plugins/HumanBehaviorPlugin.js';
import Config, { printConfigStatus } from '@ims-tech-auto/core/config.js';
import { AuthExpiredError, RiskControlError } from '@ims-tech-auto/core/api/axiosInstance.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.join(dirname(__filename), '..', '..');

// 全局异常兜底：避免未捕获 Promise 拒绝导致进程静默崩溃
process.on('unhandledRejection', (reason) => {
  console.error('[Main] Unhandled Rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Main] Uncaught Exception:', err);
});

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  bootstrapElectron();
}

function getConcurrency() {
  const raw = Number(process.env._CONCURRENCY ?? 1);
  const n = Number.isFinite(raw) ? Math.floor(raw) : 1;
  if (n === 0) return 6;
  return Math.min(Math.max(n, 1), 6);
}

function getShowWorkers() {
  const raw = String(process.env._SHOW_WORKERS ?? '0').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

function getUiTopMost() {
  const raw = String(process.env._UI_TOPMOST ?? '1').trim();
  return raw !== '0' && raw.toLowerCase() !== 'false';
}

function getCdpSlowMo() {
  const raw = Number(process.env._CDP_SLOW_MO ?? 0);
  return Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

function getCdpPort() {
  const raw = Number(process.env._CDP_PORT ?? 9222);
  return Number.isInteger(raw) && raw > 0 && raw < 65536 ? String(raw) : '9222';
}

function bootstrapElectron() {
  printConfigStatus();

  const MAX_BUFFERED_PROGRESS = 500;
  const cdpPort = getCdpPort();

  let uiWindow: BrowserWindow | null = null;

  type ControlAction = 'pause' | 'resume' | 'stop';

  let controlSession: { control?: (action: ControlAction) => string } | null = null;
  const automationWindows: BrowserWindow[] = [];

  let uiReady = false;
  const bufferedProgress: RunnerProgressEvent[] = [];
  let bufferedInit: { concurrency: number; ts: number } | null = null;

  function sendToUi(channel: string, payload: any) {
    if (!uiWindow || uiWindow.isDestroyed()) return;
    if (!uiReady) {
      if (channel === 'ims:ui:init') bufferedInit = payload;
      if (channel === 'ims:progress') {
        if (bufferedProgress.length >= MAX_BUFFERED_PROGRESS) {
          bufferedProgress.shift();
        }
        bufferedProgress.push(payload as RunnerProgressEvent);
      }
      return;
    }
    uiWindow.webContents.send(channel, payload);
  }

  app.on('second-instance', () => {
    if (uiWindow) {
      if (uiWindow.isMinimized()) uiWindow.restore();
      uiWindow.focus();
    }
  });

  {
    const { appendSwitch } = app.commandLine;
    appendSwitch('remote-debugging-port', cdpPort);
    appendSwitch('no-sandbox');

    const disableGpu = ['1', 'true', 'yes'].includes(
      String(process.env._DISABLE_GPU ?? '').trim().toLowerCase(),
    );
    if (disableGpu) {
      appendSwitch('disable-gpu');
      appendSwitch('use-angle', 'swiftshader');
      appendSwitch('use-gl', 'swiftshader');
    }
  }

  async function waitForCDPWebSocketUrl(url: string, timeout = 10000): Promise<string> {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try {
        const res = await fetch(url);
        if (res.ok) {
          const json: any = await res.json();
          if (json?.webSocketDebuggerUrl) {
            return json.webSocketDebuggerUrl;
          }
        }
      } catch {
        // ignore until ready
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timeout waiting for CDP at ${url}`);
  }

  async function connectToElectron() {
    const cdpUrl = `http://127.0.0.1:${cdpPort}/json/version`;

    console.log('Waiting for CDP...');
    const wsEndpoint = await waitForCDPWebSocketUrl(cdpUrl);
    console.log(`Connecting to CDP at ${wsEndpoint}`);

    const slowMo = getCdpSlowMo();
    const browser = await chromium
      .use(StealthPlugin())
      .use(HumanBehaviorPlugin())
      .connectOverCDP(wsEndpoint, {
        ...(slowMo > 0 ? { slowMo } : {}),
        timeout: 1000 * 60 * 2,
        headers: {
          Accept: 'application/json',
          Connection: 'keep-alive',
        },
      });

    try {
      await AIModel.init(true);

      const session = ims.login(browser, {
        ...Config.user,
        loginApi: Config.urls.login(),
        homeApi: Config.urls.home(),
      });

      controlSession = session;

      session.onProgress((e: RunnerProgressEvent) => {
        sendToUi('ims:progress', e);
      });

      const runner = await session.start();
      if (runner) {
        console.warn('⚠️ 主流程异常中断，正在进行一次安全恢复重启...');
        await runner.restart();
      }
    } catch (err) {
      if (err instanceof RiskControlError) {
        console.error('🛑 检测到风控拦截，已安全停止运行:', err.message);
      } else if (err instanceof AuthExpiredError) {
        console.error('🔐 登录态已失效，请重新登录:', err.message);
      } else {
        console.error('❌ 自动化执行失败:', err);
      }
    } finally {
      await browser.close().catch(() => void 0);
      app.quit();
    }
  }

  async function createWindow() {
    const concurrency = getConcurrency();
    const windowCount = Math.max(1, concurrency);

    const uiTopMost = getUiTopMost();
    const showWorkers = getShowWorkers();

    const automationHtmlPath = path.join(__dirname, 'automation.html');
    const preloadPath = path.join(__dirname, 'preload.js');

    // 1) 并行创建并加载所有自动化窗口，禁用 backgroundThrottling 防止隐藏窗口限频
    await Promise.all(
      Array.from({ length: windowCount }, async (_, i) => {
        const w = new BrowserWindow({
          width: 1200,
          height: 900,
          title: `刷课窗口 W${i + 1}`,
          show: !Config.browser.headless && (showWorkers || i === 0),
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            backgroundThrottling: false,
            preload: preloadPath,
            additionalArguments: ['--ims-window=automation', `--ims-worker=${i + 1}`],
          },
        });
        automationWindows.push(w);
        w.webContents.setAudioMuted(true);
        await w.loadFile(automationHtmlPath);
      }),
    );

    // 2) 创建 UI 窗口
    uiWindow = new BrowserWindow({
      width: 1200,
      height: 900,
      title: '进度面板',
      show: !Config.browser.headless,
      alwaysOnTop: uiTopMost,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        preload: preloadPath,
        additionalArguments: ['--ims-window=ui'],
      },
    });

    uiWindow.webContents.setAudioMuted(true);
    bufferedInit = { concurrency, ts: Date.now() };
    bufferedProgress.length = 0;

    await uiWindow.loadFile(path.join(__dirname, 'index.html'));

    if (uiTopMost) {
      uiWindow.setAlwaysOnTop(true, 'floating');
    }

    if (process.env._DEBUG_UI) {
      uiWindow.webContents.openDevTools({ mode: 'detach' });
    }

    uiWindow.webContents.on('did-navigate', () => {
      uiReady = false;
    });

    uiWindow.on('closed', () => {
      uiWindow = null;
      uiReady = false;
      bufferedProgress.length = 0;
      bufferedInit = null;
    });

    await connectToElectron().catch((err) => {
      console.error('Electron connection to Playwright failed:', err);
    });
  }

  ipcMain.on('ims:ui:ready', (evt) => {
    if (!uiWindow || uiWindow.isDestroyed()) return;
    if (evt.sender.id !== uiWindow.webContents.id) return;

    uiReady = true;

    if (bufferedInit) {
      console.log('[Main] Sending buffered init to UI');
      uiWindow.webContents.send('ims:ui:init', bufferedInit);
    }

    if (bufferedProgress.length) {
      console.log(`[Main] Sending ${bufferedProgress.length} buffered progress events`);
      for (const e of bufferedProgress.splice(0)) {
        uiWindow.webContents.send('ims:progress', e);
      }
    }
  });

  ipcMain.on('ims:log', (_evt, msg) => {
    console.log('[Renderer Log]', msg);
  });

  ipcMain.on('ims:control', (_evt, action: ControlAction) => {
    const state = controlSession?.control?.(action) ?? 'running';
    console.log(`[Main] 控制指令: ${action} -> ${state}`);
    sendToUi('ims:control:state', { action, state, ts: Date.now() });
  });

  app.whenReady().then(createWindow);

  app.on('window-all-closed', () => {
    app.quit();
  });
}
