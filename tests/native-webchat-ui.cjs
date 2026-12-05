const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const output = process.env.DSH_SCREENSHOT_DIR || path.join(require('node:os').tmpdir(), 'dsh-appearance-check');
fs.mkdirSync(output, { recursive: true });

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const errors = [];

  // 1. Native child-webview layout, load, overlay hiding, and auth-hint top inset.
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    const callbacks = {}, events = {}; let n = 0;
    window.__DSH_NATIVE_WEBCHAT__ = true;
    window.testCalls = [];
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    window.__TAURI_INTERNALS__ = {
      transformCallback(fn) { callbacks[++n] = fn; return n; },
      async invoke(cmd, args = {}) {
        window.testCalls.push({ cmd, args });
        if (cmd === 'plugin:event|listen') { events[args.event] = callbacks[args.handler]; return ++n; }
        if (cmd === 'dsh_current_status') return null;
        if (cmd === 'app_get_shell_settings') return { closeAction: 'tray', trayClickAction: 'double', alwaysOnTop: false, autostart: false, uiTheme: 'dark', uiLocale: 'zh', uiLocaleResolved: 'zh' };
        if (cmd === 'env_info') return { app: { version: '1.6.73' }, dsh: { portAnswering: true, webVersion: '0.2.3-alpha.3' }, node: { version: 'v26.14.0' }, plugins: {} };
        if (cmd === 'dsh_webchat_url') return 'http://127.0.0.1:3080/';
        if (cmd === 'app_web_open_status') return 'idle';
        if (cmd === 'app_get_update_config') return { channel: 'stable', autoUpdate: true };
        if (cmd === 'window_shell_ready' || cmd === 'webchat_load' || cmd === 'webchat_layout') return null;
        return null;
      }
    };
    window.testEmit = (name, payload) => events[name]?.({ payload });
  });

  await page.goto('http://127.0.0.1:1420/');
  await page.waitForFunction(() => window.testCalls.some(c => c.cmd === 'plugin:event|listen' && c.args.event === 'webchat-auth-hint'));
  await page.evaluate(() => {
    window.testEmit('app-update', { state: 'none' });
    window.testEmit('dsh-status', { status: 'ready', attached: false });
  });
  await page.waitForFunction(() => window.testCalls.some(c => c.cmd === 'webchat_layout' && c.args.visible === true));

  assert.equal(await page.locator('iframe').count(), 0, 'native webchat mode must not mount an iframe');
  assert.equal(await page.locator('div.webchat').count(), 1, 'native webchat mode mounts a layout slot');
  const loadCalls = await page.evaluate(() => window.testCalls.filter(c => c.cmd === 'webchat_load'));
  assert.equal(loadCalls.length, 1);
  assert.equal(loadCalls[0].args.url, 'http://127.0.0.1:3080/');
  assert.equal(loadCalls[0].args.reload, false);

  const visibleLayout = await page.evaluate(() => window.testCalls.filter(c => c.cmd === 'webchat_layout').at(-1));
  assert.equal(visibleLayout.args.visible, true);
  assert.ok(visibleLayout.args.top >= 40 && visibleLayout.args.top < 60, `expected top inset below titlebar, got ${visibleLayout.args.top}`);

  // Auth hint bar pushes the webchat slot lower cleanly without changing visibility.
  await page.evaluate(() => window.testEmit('webchat-auth-hint'));
  await page.locator('.auth-hint-bar').waitFor({ state: 'visible' });
  await page.waitForFunction((prevTop) => {
    const last = window.testCalls.filter(c => c.cmd === 'webchat_layout').at(-1);
    return last && last.args.visible === true && last.args.top > prevTop;
  }, visibleLayout.args.top);

  // Opening EnvPanel hides the native child webview; closing restores it.
  await page.locator('.tb-pill').click();
  await page.waitForFunction(() => {
    const last = window.testCalls.filter(c => c.cmd === 'webchat_layout').at(-1);
    return last && last.args.visible === false;
  });
  await page.locator('.tb-pill').click();
  await page.waitForFunction(() => {
    const last = window.testCalls.filter(c => c.cmd === 'webchat_layout').at(-1);
    return last && last.args.visible === true;
  });
  await page.close();

  // 2. Top-level directory-picker.js WebView2 WebMessageReceived bridge mode.
  const webchatPage = await browser.newPage({ viewport: { width: 800, height: 600 } });
  webchatPage.on('pageerror', e => errors.push(e.message));
  await webchatPage.addInitScript(() => {
    const listeners = [];
    window.postedMessages = [];
    window.chrome = {
      webview: {
        addEventListener(type, fn) { if (type === 'message') listeners.push(fn); },
        postMessage(msg) {
          window.postedMessages.push(msg);
          setTimeout(() => {
            listeners.forEach(fn => fn({ data: { type: 'dsh-directory-result', id: msg.id, path: 'C:\\Workspaces\\Demo' } }));
          }, 10);
        },
      },
    };
  });
  await webchatPage.addInitScript({ path: 'src-tauri/src/directory-picker.js' });
  await webchatPage.route('http://127.0.0.1:3080/**', r => r.fulfill({ contentType: 'text/html', body: '<div id="ok">ready</div>' }));
  await webchatPage.goto('http://127.0.0.1:3080/');
  const picked = await webchatPage.evaluate(() => window.__DSH_DIRECTORY_PICKER__.pick());
  assert.equal(picked, 'C:\\Workspaces\\Demo');
  const sent = await webchatPage.evaluate(() => window.postedMessages);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'dsh-directory-pick');
  assert.match(sent[0].id, /^[0-9a-f-]{36}$/);
  await webchatPage.close();

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('PASS native webchat layout/overlay/top-level directory picker bridge');
})().catch(e => { console.error(e); process.exit(1); });
