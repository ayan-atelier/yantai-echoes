/**
 * Echoes (yantai-echoes) · Zero-dependency Headless Chrome Bilingual & Layout Smoke Test (~3s)
 *
 * Verifies in real Chromium/Blink:
 * 1. Zero runtime JS errors or missing asset 404s.
 * 2. English mode (`?yte_lang=en` / `localStorage.language='en'`):
 *    - Inline floor dock (active + preview + hidden floor + note editor + retry banner)
 *    - Overview modal (Visible / Starred / Hidden Trash + inline purge confirmation)
 *    - Chat-wide Favorites modal (Grouped collapsed chips + Grouped expanded + Flat + inline note)
 *    - Settings modal (Language switcher + Auto-Retry expanded + Chat Cleanup confirm strip)
 *    - Extensions drawer & Wand menu entry
 *    - Asserts ZERO leaked CJK characters anywhere in visible UI (except the `"简体中文"` picker button & its bilingual label)
 *    - Asserts ZERO horizontal overflow on both Desktop (`1440x900`) and Mobile (`390x844`)
 * 3. Live language switching (`en` -> `zh` -> `en`) updates dock, modals, drawer, and wand menu seamlessly.
 * 4. Chinese mode (`?yte_lang=zh`) preserves exact Chinese UI with zero regression.
 *
 * Optional: pass `--screenshots=<dir>` to save real PNG captures for visual inspection.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
});

function parseScreenshotArg() {
  const arg = process.argv.find(a => a.startsWith('--screenshots='));
  return arg ? path.resolve(arg.slice('--screenshots='.length)) : '';
}

function findBrowserExecutable() {
  const envBin = process.env.STM_SMOKE_CHROME || process.env.CHROME_PATH || '';
  const candidates = [
    envBin,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return '';
}

function buildHarnessHtml({ hostLang = 'en' } = {}) {
  return `<!DOCTYPE html>
<html lang="${hostLang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Echoes Smoke Harness</title>
  <style>
    :root {
      --SmartThemeBodyColor: rgb(220, 220, 210);
      --SmartThemeEmColor: rgb(145, 145, 145);
      --SmartThemeQuoteColor: rgb(225, 138, 36);
      --SmartThemeBlurTintColor: rgba(23, 23, 23, 0.96);
      --SmartThemeBorderColor: rgba(0, 0, 0, 1);
      --SmartThemeBlurStrength: 10px;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 12px;
      background: #1a1918;
      color: #e6e2dc;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 14px;
    }
    #chat {
      max-width: 780px;
      margin: 0 auto 24px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .mes {
      border: 1px solid rgba(255,255,255,0.1);
      border-radius: 10px;
      padding: 12px 14px;
      background: rgba(255,255,255,0.03);
    }
    .mes_block { display: flex; flex-direction: column; gap: 6px; }
    .mes_text { line-height: 1.6; }
    .swipe_bar {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 6px;
      color: #9e9890;
      font-size: 12px;
    }
    .swipe_left, .swipe_right, .swipes-counter {
      display: inline-flex;
      align-items: center;
      padding: 2px 6px;
      cursor: pointer;
    }
    #extensions_settings2, #extensionsMenu {
      max-width: 520px;
      margin: 12px auto;
      padding: 10px;
      border: 1px solid rgba(255,255,255,0.1);
      border-radius: 8px;
    }
    .checkbox_label { display: flex; align-items: center; gap: 8px; margin: 6px 0; font-size: 13px; }
    .menu_button {
      display: inline-flex;
      align-items: center;
      padding: 6px 10px;
      border: 1px solid rgba(255,255,255,0.2);
      border-radius: 6px;
      background: rgba(255,255,255,0.05);
      color: #e6e2dc;
      cursor: pointer;
    }
  </style>
  <link rel="stylesheet" href="/scripts/extensions/third-party/yantai-echoes/style.css">
</head>
<body>
  <div id="chat">
    <div class="mes" mesid="0">
      <div class="mes_block">
        <div class="mes_text">Greeting message (floor 0)</div>
      </div>
    </div>
    <div class="mes" mesid="1">
      <div class="mes_block">
        <div class="mes_text">User turn 1</div>
      </div>
    </div>
    <div class="mes" mesid="2">
      <div class="mes_block">
        <div class="mes_text">Rain tapped against the observatory glass as Evelyn turned from the telescope.</div>
        <div class="mes_bias"></div>
        <div class="swipe_bar">
          <span class="swipe_left">&lt;</span>
          <span class="swipes-counter">2/4</span>
          <span class="swipe_right">&gt;</span>
        </div>
      </div>
    </div>
    <div class="mes" mesid="3">
      <div class="mes_block">
        <div class="mes_text">User turn 2</div>
      </div>
    </div>
    <div class="mes last_mes" mesid="4">
      <div class="mes_block">
        <div class="mes_text">She set down the brass lantern and slid the folded map across the table.</div>
        <div class="mes_bias"></div>
        <div class="swipe_bar">
          <span class="swipe_left">&lt;</span>
          <span class="swipes-counter">1/3</span>
          <span class="swipe_right">&gt;</span>
        </div>
      </div>
    </div>
  </div>
  <div id="extensions_settings2"></div>
  <div id="extensionsMenu"></div>

  <script>
    localStorage.setItem('language', ${JSON.stringify(hostLang)});
    window.__yteErrors = [];
    window.__yteToasts = [];
    window.addEventListener('error', (e) => {
      window.__yteErrors.push('error: ' + (e.message || String(e)));
    });
    window.addEventListener('unhandledrejection', (e) => {
      window.__yteErrors.push('rejection: ' + (e.reason?.message || String(e.reason)));
    });
    window.toastr = {
      info(m, title) { window.__yteToasts.push({ type: 'info', m, title }); },
      success(m, title) { window.__yteToasts.push({ type: 'success', m, title }); },
      warning(m, title) { window.__yteToasts.push({ type: 'warning', m, title }); },
      error(m, title) { window.__yteToasts.push({ type: 'error', m, title }); },
    };

    const listeners = new Map();
    const chat = [
      { name: 'Evelyn', is_user: false, is_system: false, mes: 'Greeting message (floor 0)' },
      { name: 'Player', is_user: true, is_system: false, mes: 'User turn 1' },
      {
        name: 'Evelyn',
        is_user: false,
        is_system: false,
        mes: 'Rain tapped against the observatory glass as Evelyn turned from the telescope.',
        swipe_id: 1,
        swipes: [
          'Draft 1: She leaned over the star chart, tracing a faint pencil line toward the coast.',
          'Rain tapped against the observatory glass as Evelyn turned from the telescope.',
          'Draft 3: A low chime echoed down the stairwell before she spoke.',
          'Draft 4: Short discarded draft hidden in trash.',
        ],
        swipe_info: [
          { extra: { yantaiEchoes: { starred: true, note: 'Cozy chart scene', hidden: false, updatedAt: 100 } } },
          { extra: { yantaiEchoes: { starred: true, note: '', hidden: false, updatedAt: 101 } } },
          { extra: { yantaiEchoes: { starred: false, note: 'Mystery cliffhanger', hidden: false, updatedAt: 102 } } },
          { extra: { yantaiEchoes: { starred: false, note: '', hidden: true, updatedAt: 103 } } },
        ],
        extra: {},
      },
      { name: 'Player', is_user: true, is_system: false, mes: 'User turn 2' },
      {
        name: 'Evelyn',
        is_user: false,
        is_system: true,
        mes: 'She set down the brass lantern and slid the folded map across the table.',
        swipe_id: 0,
        swipes: [
          'She set down the brass lantern and slid the folded map across the table.',
          'Bonus side-story draft where the lantern flickers out in the storm.',
          'Discarded empty-ish hidden draft.',
        ],
        swipe_info: [
          { extra: { yantaiEchoes: { starred: true, note: 'Side story canon', hidden: false, updatedAt: 200 } } },
          { extra: { yantaiEchoes: { starred: true, note: 'Stormy AU', hidden: false, updatedAt: 201 } } },
          { extra: { yantaiEchoes: { starred: false, note: '', hidden: true, updatedAt: 202 } } },
        ],
        extra: {},
      },
    ];

    let currentChatId = 'smoke_chat_1';
    window.__yteGenLog = [];
    window.__yteSaveChatCalls = 0;
    window.__yteUnshallowCalls = [];
    window.__yteNextGenHook = null;

    const mockCtx = {
      chat,
      chatMetadata: {},
      groupId: null,
      characterId: 0,
      mainApi: 'openai',
      characters: [
        { name: 'Evelyn', avatar: 'evelyn.png' },
        { name: 'Marcus', avatar: 'marcus.png' },
      ],
      groups: [
        { id: 'grp_1', members: ['evelyn.png', 'marcus.png'] },
      ],
      extensionSettings: {
        yantai_echoes: {
          enabled: true,
          autoRetryEnabled: true,
        },
      },
      getCurrentChatId: () => currentChatId,
      setCurrentChatIdForTest: (id) => { currentChatId = id; },
      isToolCallingSupported: () => false,
      unshallowCharacter: async (chId) => {
        window.__yteUnshallowCalls.push(chId);
      },
      swipe: {
        show() {},
        refresh() {},
      },
      generate: async (type, options = {}) => {
        const prevCharId = mockCtx.characterId;
        const inGroup = Boolean(mockCtx.groupId);
        if (inGroup && typeof options.force_chid === 'number') {
          mockCtx.characterId = options.force_chid;
        }
        try {
          const liveChatLenBefore = mockCtx.chat.length;
          const coreChat = [];
          for (const item of mockCtx.chat) {
            if (Array.isArray(item.extra?.tool_invocations)) {
              // Simulate ST 1.20.0+ expanding one chat message into multiple tool-call prompt entries
              for (const inv of item.extra.tool_invocations) {
                coreChat.push({
                  ...item,
                  mes: 'tool:' + inv.name,
                  extra: { ...(item.extra || {}), tool_invocations: [inv] },
                  index: coreChat.length,
                });
              }
            } else if (!item.is_system) {
              coreChat.push({ ...item, index: coreChat.length });
            }
          }
          let aborted = false;
          const abort = () => { aborted = true; };
          if (typeof window.yantaiEchoesGenerateInterceptor === 'function') {
            await window.yantaiEchoesGenerateInterceptor(coreChat, 4096, abort, type);
          }
          const entry = {
            type,
            options: { ...options },
            liveChatLenDuring: mockCtx.chat.length,
            liveChatLenBefore,
            trimmedCoreChatLen: coreChat.length,
            trimmedCoreChatMes: coreChat.map(m => m.mes),
            trimmedCoreChatNames: coreChat.map(m => m.name),
            aborted,
            activeCharIdDuring: mockCtx.characterId,
          };
          window.__yteGenLog.push(entry);
          if (aborted) return undefined;
          if (typeof window.__yteNextGenHook === 'function') {
            const hook = window.__yteNextGenHook;
            window.__yteNextGenHook = null;
            return await hook(entry);
          }
          return 'Fresh historical reroll reply generated cleanly.';
        } finally {
          if (inGroup) {
            mockCtx.characterId = prevCharId;
          }
        }
      },
      saveChat: async () => {
        window.__yteSaveChatCalls += 1;
      },
      saveSettingsDebounced: () => {},
      saveMetadataDebounced: () => {},
      messageFormatting: (txt) => '<p>' + String(txt || '').replace(/</g, '&lt;') + '</p>',
      eventTypes: {
        CHAT_CHANGED: 'chat_changed',
        GENERATION_STARTED: 'generation_started',
        GENERATION_STOPPED: 'generation_stopped',
        GENERATION_AFTER_COMMANDS: 'generation_after_commands',
        GENERATION_ENDED: 'generation_ended',
        CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
        MESSAGE_SWIPED: 'message_swiped',
        MESSAGE_SENT: 'message_sent',
        USER_MESSAGE_RENDERED: 'user_message_rendered',
        MESSAGE_RECEIVED: 'message_received',
        MESSAGE_UPDATED: 'message_updated',
        MESSAGE_DELETED: 'message_deleted',
        MORE_MESSAGES_LOADED: 'more_messages_loaded',
      },
      eventSource: {
        on(evt, fn) {
          if (!listeners.has(evt)) listeners.set(evt, new Set());
          listeners.get(evt).add(fn);
        },
        removeListener(evt, fn) {
          listeners.get(evt)?.delete(fn);
        },
        emit(evt, ...args) {
          for (const fn of listeners.get(evt) || []) fn(...args);
        },
      },
    };
    window.SillyTavern = { getContext: () => mockCtx };
  </script>
  <script type="module" src="/scripts/extensions/third-party/yantai-echoes/index.js"></script>
</body>
</html>`;
}

function startMockServer() {
  const missingAssets = [];
  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = decodeURIComponent(parsed.pathname);

    if (pathname === '/' || pathname === '/smoke.html') {
      const hostLang = parsed.searchParams.get('host_lang') || 'en';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildHarnessHtml({ hostLang }));
      return;
    }

    if (pathname.startsWith('/scripts/extensions/third-party/yantai-echoes/')) {
      const rel = pathname.slice('/scripts/extensions/third-party/yantai-echoes/'.length);
      const abs = path.resolve(PLUGIN_ROOT, rel);
      if (!abs.startsWith(PLUGIN_ROOT) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
        missingAssets.push(pathname);
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(abs).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(abs).pipe(res);
      return;
    }

    if (pathname === '/scripts/reasoning.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(`export function parseReasoningFromString(str) { return { reasoning: '', content: String(str ?? '') }; }`);
      return;
    }

    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    missingAssets.push(pathname);
    res.writeHead(404);
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        missingAssets,
        close: () => new Promise(r => server.close(() => r())),
      });
    });
  });
}

async function launchHeadlessBrowser(chromePath, userDataDir) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];

  const proc = spawn(chromePath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const wsUrl = await new Promise((resolve, reject) => {
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Chrome startup timeout (10s). stderr: ${stderrBuf.slice(-400)}`));
    }, 10000);
    proc.stderr.on('data', chunk => {
      stderrBuf += chunk.toString('utf8');
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (code=${code}). stderr: ${stderrBuf.slice(-400)}`));
    });
  });

  const httpDebugOrigin = wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
  const listRes = await fetch(`${httpDebugOrigin}/json/list`);
  const targets = await listRes.json();
  const pageTarget = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pageTarget) throw new Error('No headless Page Target found');
  return { proc, pageWsUrl: pageTarget.webSocketDebuggerUrl };
}

async function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('CDP WebSocket timeout')), 6000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(); });
    ws.addEventListener('error', err => { clearTimeout(t); reject(err); });
  });

  let nextId = 0;
  const pending = new Map();
  ws.addEventListener('message', evt => {
    const msg = JSON.parse(String(evt.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject, timer } = pending.get(msg.id);
      clearTimeout(timer);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
      else resolve(msg.result);
    }
  });

  const send = (method, params = {}, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout (${timeoutMs}ms): ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const evalJson = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  };

  return {
    send,
    evalJson,
    close: () => { try { ws.close(); } catch { /* ignore */ } },
  };
}

async function saveShot(cdp, dir, filename) {
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(dir, filename), Buffer.from(data, 'base64'));
}

async function waitForBoot(cdp) {
  for (let i = 0; i < 40; i++) {
    const ready = await cdp.evalJson(`Boolean(window.__yantaiEchoes && document.getElementById('yte-settings-panel'))`);
    if (ready) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('Echoes failed to boot within 2s');
}

function makeCjkAuditExpr(selector) {
  return `(() => {
    const root = document.querySelector(${JSON.stringify(selector)});
    if (!root) return { found: false, leaks: [], overflow: false };
    const leaks = [];
    const allowedExact = new Set(['简体中文', 'Language / 界面语言']);
    const checkStr = (str, where) => {
      const s = String(str || '').trim();
      if (!s || allowedExact.has(s)) return;
      if (/[\\u4e00-\\u9fff]/.test(s)) leaks.push(where + ': ' + s.slice(0, 80));
    };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      checkStr(node.nodeValue, 'text');
    }
    root.querySelectorAll('[title], [placeholder], [aria-label]').forEach(el => {
      checkStr(el.getAttribute('title'), 'title');
      checkStr(el.getAttribute('placeholder'), 'placeholder');
      checkStr(el.getAttribute('aria-label'), 'aria-label');
    });
    const rect = root.getBoundingClientRect();
    const overflow = root.scrollWidth > root.clientWidth + 3;
    return {
      found: true,
      leaks,
      overflow,
      scrollWidth: root.scrollWidth,
      clientWidth: root.clientWidth,
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  })()`;
}

async function runScenario(cdp, baseUrl, { name, width, height, hostLang, screenshotDir }) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width < 600,
  });

  await cdp.send('Page.navigate', { url: `${baseUrl}/smoke.html?host_lang=${hostLang}` });
  await waitForBoot(cdp);

  const bootState = await cdp.evalJson(`({
    lang: window.__yantaiEchoes.getLanguage(),
    docLang: document.documentElement.dataset.yteLang,
    errors: window.__yteErrors,
    wandText: document.getElementById('yte-wand-favorites-btn')?.textContent?.trim() || '',
    drawerTitle: document.querySelector('#yte-settings-panel .inline-drawer-header b')?.textContent?.trim() || '',
  })`);
  assert.deepEqual(bootState.errors, [], `${name}: zero boot errors`);
  assert.equal(bootState.lang, hostLang === 'zh-cn' ? 'zh' : 'en', `${name}: detected language`);
  assert.equal(bootState.docLang, bootState.lang, `${name}: <html data-yte-lang>`);

  // 1. Open inline floor dock on mes #2 (historical) by clicking `<` (enters preview mode!)
  await cdp.evalJson(`document.querySelector('#chat .mes[mesid="2"] .swipe_left').click()`);
  await new Promise(r => setTimeout(r, 80));
  const dockAudit = await cdp.evalJson(makeCjkAuditExpr('#chat .mes[mesid="2"] .yte-dock'));
  assert.equal(dockAudit.found, true, `${name}: inline dock rendered`);
  assert.equal(dockAudit.overflow, false, `${name}: inline dock has no horizontal overflow (${dockAudit.scrollWidth}/${dockAudit.clientWidth})`);
  if (bootState.lang === 'en') {
    assert.deepEqual(dockAudit.leaks, [], `${name}: zero CJK leaks in inline dock`);
  }
  await saveShot(cdp, screenshotDir, `${name}-1-dock.png`);

  // 2. Open Overview modal on mes #2 -> switch to Hidden tab -> trigger inline purge confirm
  await cdp.evalJson(`document.querySelector('#chat .mes[mesid="2"] [data-action="open-modal"]').click()`);
  await new Promise(r => setTimeout(r, 80));
  let ovAudit = await cdp.evalJson(makeCjkAuditExpr('#yte-overview-modal .yte-modal'));
  assert.equal(ovAudit.found, true, `${name}: overview modal rendered`);
  assert.equal(ovAudit.overflow, false, `${name}: overview modal no horizontal overflow`);
  if (bootState.lang === 'en') {
    assert.deepEqual(ovAudit.leaks, [], `${name}: zero CJK leaks in overview visible tab`);
  }
  await saveShot(cdp, screenshotDir, `${name}-2-overview.png`);

  await cdp.evalJson(`document.querySelector('#yte-overview-modal [data-filter="hidden"]').click()`);
  await new Promise(r => setTimeout(r, 60));
  ovAudit = await cdp.evalJson(makeCjkAuditExpr('#yte-overview-modal .yte-modal'));
  if (bootState.lang === 'en') {
    assert.deepEqual(ovAudit.leaks, [], `${name}: zero CJK leaks in overview hidden tab`);
  }
  await saveShot(cdp, screenshotDir, `${name}-3-overview-hidden.png`);

  await cdp.evalJson(`document.querySelector('#yte-overview-modal [data-modal-action="close"]').click()`);

  // 3. Open Chat-wide Favorites modal (grouped + toggle floor + inline note editor)
  await cdp.evalJson(`window.__yantaiEchoes.openFavoritesModal()`);
  await new Promise(r => setTimeout(r, 80));
  let favAudit = await cdp.evalJson(makeCjkAuditExpr('#yte-favorites-modal .yte-modal'));
  assert.equal(favAudit.found, true, `${name}: favorites modal rendered`);
  assert.equal(favAudit.overflow, false, `${name}: favorites modal no horizontal overflow`);
  if (bootState.lang === 'en') {
    assert.deepEqual(favAudit.leaks, [], `${name}: zero CJK leaks in favorites modal`);
  }
  await saveShot(cdp, screenshotDir, `${name}-4-favorites.png`);
  await cdp.evalJson(`document.querySelector('#yte-favorites-modal [data-fav-action="close"]').click()`);

  // 4. Open Settings modal (auto-retry expanded + cleanup ready)
  await cdp.evalJson(`window.__yantaiEchoes.openSettingsModal()`);
  await new Promise(r => setTimeout(r, 80));
  let setAudit = await cdp.evalJson(makeCjkAuditExpr('#yte-settings-modal .yte-modal'));
  assert.equal(setAudit.found, true, `${name}: settings modal rendered`);
  assert.equal(setAudit.overflow, false, `${name}: settings modal no horizontal overflow`);
  if (bootState.lang === 'en') {
    assert.deepEqual(setAudit.leaks, [], `${name}: zero CJK leaks in settings modal`);
  }
  await saveShot(cdp, screenshotDir, `${name}-5-settings.png`);

  // 5. Verify live language switch inside Settings modal (en -> zh -> en)
  if (bootState.lang === 'en') {
    await cdp.evalJson(`document.querySelector('#yte-settings-modal [data-settings-action="pick-language"][data-val="zh"]').click()`);
    await new Promise(r => setTimeout(r, 60));
    const afterZh = await cdp.evalJson(`({
      lang: window.__yantaiEchoes.getLanguage(),
      title: document.querySelector('#yte-settings-modal h3')?.textContent?.trim() || '',
      wand: document.getElementById('yte-wand-favorites-btn')?.textContent?.trim() || '',
      drawer: document.querySelector('#yte-settings-panel .inline-drawer-header b')?.textContent?.trim() || '',
    })`);
    assert.equal(afterZh.lang, 'zh');
    assert.match(afterZh.title, /重Roll助手设置/);
    assert.match(afterZh.wand, /收藏总览/);
    assert.match(afterZh.drawer, /重Roll助手/);

    await cdp.evalJson(`document.querySelector('#yte-settings-modal [data-settings-action="pick-language"][data-val="en"]').click()`);
    await new Promise(r => setTimeout(r, 60));
    const afterEn = await cdp.evalJson(`({
      lang: window.__yantaiEchoes.getLanguage(),
      title: document.querySelector('#yte-settings-modal h3')?.textContent?.trim() || '',
      wand: document.getElementById('yte-wand-favorites-btn')?.textContent?.trim() || '',
      drawer: document.querySelector('#yte-settings-panel .inline-drawer-header b')?.textContent?.trim() || '',
    })`);
    assert.equal(afterEn.lang, 'en');
    assert.match(afterEn.title, /Echoes Settings/);
    assert.match(afterEn.wand, /Echoes Favorites/);
    assert.match(afterEn.drawer, /Echoes/);

    // Check drawer & wand zero CJK leaks
    const drawerAudit = await cdp.evalJson(makeCjkAuditExpr('#yte-settings-panel'));
    const wandAudit = await cdp.evalJson(makeCjkAuditExpr('#extensionsMenu'));
    assert.deepEqual(drawerAudit.leaks, [], `${name}: zero CJK leaks in extensions drawer`);
    assert.deepEqual(wandAudit.leaks, [], `${name}: zero CJK leaks in wand button`);
  }

  const finalErrors = await cdp.evalJson(`window.__yteErrors`);
  assert.deepEqual(finalErrors, [], `${name}: zero runtime errors`);
  console.log(`✔ ${name} (${width}x${height}, lang=${bootState.lang}) passed`);
}

async function runHistoricalRerollSafetyScenario(cdp, baseUrl) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await cdp.send('Page.navigate', { url: `${baseUrl}/smoke.html?host_lang=en` });
  await waitForBoot(cdp);

  // 1. 1-on-1 historical reroll on mes #2 leaves live chat untouched & trims ONLY coreChat
  await cdp.evalJson(`document.querySelector('#chat .mes[mesid="2"] .swipe_left').click()`);
  await new Promise(r => setTimeout(r, 80));
  await cdp.evalJson(`document.querySelector('#chat .mes[mesid="2"] [data-action="reroll-floor"]').click()`);
  await new Promise(r => setTimeout(r, 150));

  const reroll1 = await cdp.evalJson(`({
    genLog: window.__yteGenLog,
    saveChatCalls: window.__yteSaveChatCalls,
    liveChatLen: window.SillyTavern.getContext().chat.length,
    mes2SwipesLen: window.SillyTavern.getContext().chat[2].swipes.length,
    mes2LatestSwipe: window.SillyTavern.getContext().chat[2].swipes.at(-1),
    errors: window.__yteErrors,
  })`);
  assert.deepEqual(reroll1.errors, [], 'historical reroll 1-on-1: zero errors');
  assert.equal(reroll1.genLog.length, 1, 'historical reroll 1-on-1: generate called once');
  assert.equal(reroll1.genLog[0].type, 'quiet', 'historical reroll 1-on-1: uses quiet generate');
  assert.equal(reroll1.genLog[0].liveChatLenDuring, 5, 'historical reroll 1-on-1: live chat untouched during generation');
  assert.equal(reroll1.genLog[0].trimmedCoreChatLen, 2, 'historical reroll 1-on-1: coreChat trimmed strictly before mes #2');
  assert.equal(reroll1.liveChatLen, 5, 'historical reroll 1-on-1: live chat preserved after generation');
  assert.equal(reroll1.mes2SwipesLen, 5, 'historical reroll 1-on-1: new swipe appended');
  assert.equal(reroll1.saveChatCalls, 1, 'historical reroll 1-on-1: saveChat called once');

  // 2. Group chat historical reroll passes force_chid of the exact message author (Marcus, index 1)
  const groupRes = await cdp.evalJson(`(async () => {
    const ctx = window.SillyTavern.getContext();
    ctx.groupId = 'grp_1';
    ctx.characterId = undefined;
    ctx.chat[2].name = 'Marcus';
    ctx.chat[2].original_avatar = 'marcus.png';
    window.__yteUnshallowCalls = [];
    const savesBefore = window.__yteSaveChatCalls;
    document.querySelector('#chat .mes[mesid="2"] [data-action="reroll-floor"]').click();
    await new Promise(r => setTimeout(r, 180));
    return {
      genEntry: window.__yteGenLog.at(-1),
      unshallowCalls: window.__yteUnshallowCalls,
      saveDelta: window.__yteSaveChatCalls - savesBefore,
      liveChatLen: ctx.chat.length,
      mes2SwipesLen: ctx.chat[2].swipes.length,
      charIdAfter: ctx.characterId,
      errors: window.__yteErrors,
    };
  })()`);
  assert.deepEqual(groupRes.errors, [], 'group historical reroll: zero errors');
  assert.deepEqual(groupRes.unshallowCalls, [1], 'group historical reroll: unshallowed exact author (Marcus chId=1)');
  assert.equal(groupRes.genEntry.options.force_chid, 1, 'group historical reroll: passed force_chid=1 (not 0)');
  assert.equal(groupRes.genEntry.activeCharIdDuring, 1, 'group historical reroll: prompt built for Marcus');
  assert.equal(groupRes.genEntry.liveChatLenDuring, 5, 'group historical reroll: live chat untouched');
  assert.equal(groupRes.genEntry.trimmedCoreChatLen, 2, 'group historical reroll: coreChat trimmed before mes #2');
  assert.equal(groupRes.saveDelta, 1, 'group historical reroll: saved once');
  assert.equal(groupRes.mes2SwipesLen, 6, 'group historical reroll: appended swipe to mes #2');

  // 2b. ST 1.20.0+ multi-entry tool-call expansion before target must NOT cut off regular messages before target
  const toolRes = await cdp.evalJson(`(async () => {
    const ctx = window.SillyTavern.getContext();
    ctx.groupId = null;
    ctx.characterId = 0;
    // Insert a single multi-tool-invocation system message between Greeting (#0) and User turn 1 (#1 -> #2)
    ctx.chat.splice(1, 0, {
      name: 'System',
      is_user: false,
      is_system: true,
      mes: '',
      extra: { tool_invocations: [{ name: 'search' }, { name: 'weather' }, { name: 'notes' }] },
    });
    // Shift DOM mesid attributes so mes #3 is now the target historical AI reply
    document.querySelectorAll('#chat .mes').forEach(el => {
      const id = Number(el.getAttribute('mesid'));
      if (id >= 1) el.setAttribute('mesid', String(id + 1));
    });
    document.querySelector('#chat .mes[mesid="3"] .swipe_left').click();
    await new Promise(r => setTimeout(r, 80));
    document.querySelector('#chat .mes[mesid="3"] [data-action="reroll-floor"]').click();
    await new Promise(r => setTimeout(r, 180));
    // Restore chat & DOM mesid attributes for subsequent chat-switch test
    ctx.chat.splice(1, 1);
    document.querySelectorAll('#chat .mes').forEach(el => {
      const id = Number(el.getAttribute('mesid'));
      if (id >= 2) el.setAttribute('mesid', String(id - 1));
    });
    document.querySelector('#chat .mes[mesid="2"] .swipe_left').click();
    await new Promise(r => setTimeout(r, 60));
    return {
      genEntry: window.__yteGenLog.at(-1),
      errors: window.__yteErrors,
    };
  })()`);
  assert.deepEqual(toolRes.errors, [], 'multi-entry tool expansion: zero errors');
  assert.deepEqual(
    toolRes.genEntry.trimmedCoreChatMes,
    ['Greeting message (floor 0)', 'tool:search', 'tool:weather', 'tool:notes', 'User turn 1'],
    'multi-entry tool expansion: preserves Greeting, all 3 expanded tool entries, AND User turn 1 before target',
  );

  // 2c. Historical floor `<` preview must NOT emit CHARACTER_MESSAGE_RENDERED (which makes TT JS-Slash-Runner / translate overwrite .mes_text back to last roll!)
  const previewGuardRes = await cdp.evalJson(`(async () => {
    const ctx = window.SillyTavern.getContext();
    const mes2 = ctx.chat[2];
    // Reset mes #2 to 3 distinct swipes with canonical at #3 (last roll)
    mes2.swipes = ['Pre-roll original text #1', 'Second roll text #2', 'Last canonical roll #3'];
    mes2.swipe_id = 2;
    mes2.mes = mes2.swipes[2];
    mes2.swipe_info = [{}, {}, {}];
    const mes2El = document.querySelector('#chat .mes[mesid="2"]');
    mes2El.removeAttribute('data-yte-previewing');
    mes2El.removeAttribute('data-yte-preview-swipe');
    mes2El.querySelector('.mes_text').textContent = mes2.mes;
    // Collapse any open dock first so preview state starts clean at canonical #3
    mes2El.querySelector('[data-action="collapse-bar"]')?.click();
    await new Promise(r => setTimeout(r, 40));

    let charRenderEmits = 0;
    let thRenderEmits = 0;
    const onHostileCharRender = id => {
      charRenderEmits += 1;
      // Simulate TT JS-Slash-Runner redisplayChat / translate overwriting .mes_text with canonical chat[id].mes!
      const el = document.querySelector('#chat .mes[mesid="' + id + '"]');
      if (el && ctx.chat[id]) {
        el.removeAttribute('data-yte-previewing');
        el.removeAttribute('data-yte-preview-swipe');
        el.querySelector('.mes_text').textContent = ctx.chat[id].mes;
      }
    };
    const onThRender = () => {
      thRenderEmits += 1;
    };
    ctx.eventSource.on(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, onHostileCharRender);
    ctx.eventSource.on('TH_REQUEST_RENDER_MESSAGE', onThRender);

    // A) Non-TT surface: click < twice (#3 -> #2 -> #1)
    mes2El.querySelector('.swipe_left').click();
    await new Promise(r => setTimeout(r, 40));
    const textAfter1Left = mes2El.querySelector('.mes_text').textContent;
    const counterAfter1Left = mes2El.querySelector('.swipes-counter').textContent;

    mes2El.querySelector('.swipe_left').click();
    await new Promise(r => setTimeout(r, 40));
    const textAfter2Left = mes2El.querySelector('.mes_text').textContent;
    const counterAfter2Left = mes2El.querySelector('.swipes-counter').textContent;
    const thAfterNonTT = thRenderEmits;
    const charAfterNonTT = charRenderEmits;

    // B) Simulate external virtual-scroll / redisplayChat clobbering DOM back to canonical #3, then firing CHARACTER_MESSAGE_RENDERED -> Echoes must self-heal back to #1!
    mes2El.removeAttribute('data-yte-previewing');
    mes2El.removeAttribute('data-yte-preview-swipe');
    mes2El.querySelector('.mes_text').textContent = mes2.mes;
    ctx.eventSource.emit(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, 2);
    await new Promise(r => setTimeout(r, 50));
    const textAfterSelfHeal = mes2El.querySelector('.mes_text').textContent;

    // C) Simulated TauriTavern Managed ChatSurface: neither CHARACTER_MESSAGE_RENDERED nor TH_REQUEST_RENDER_MESSAGE should fire on preview
    window.__TAURITAVERN__ = { api: { chatSurface: { isManagedOwnershipRequired: () => true } } };
    const charBeforeTT = charRenderEmits;
    const thBeforeTT = thRenderEmits;
    mes2El.querySelector('.swipe_right').click();
    await new Promise(r => setTimeout(r, 40));
    const textOnTT = mes2El.querySelector('.mes_text').textContent;
    const charDeltaTT = charRenderEmits - charBeforeTT;
    const thDeltaTT = thRenderEmits - thBeforeTT;

    delete window.__TAURITAVERN__;
    ctx.eventSource.removeListener?.(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, onHostileCharRender);
    ctx.eventSource.removeListener?.('TH_REQUEST_RENDER_MESSAGE', onThRender);
    return {
      textAfter1Left,
      counterAfter1Left,
      textAfter2Left,
      counterAfter2Left,
      thAfterNonTT,
      charAfterNonTT,
      textAfterSelfHeal,
      textOnTT,
      charDeltaTT,
      thDeltaTT,
      canonicalMesUntouched: mes2.mes,
      errors: window.__yteErrors,
    };
  })()`);
  assert.deepEqual(previewGuardRes.errors, [], 'historical preview guard: zero errors');
  assert.equal(previewGuardRes.charAfterNonTT, 0, 'historical preview must NEVER emit CHARACTER_MESSAGE_RENDERED');
  assert.ok(previewGuardRes.thAfterNonTT >= 2, 'non-TT historical preview emits lightweight TH_REQUEST_RENDER_MESSAGE');
  assert.equal(previewGuardRes.textAfter1Left, 'Second roll text #2', 'clicking < once on #3 shows #2 (NOT last roll #3)');
  assert.equal(previewGuardRes.counterAfter1Left, '2/3*');
  assert.equal(previewGuardRes.textAfter2Left, 'Pre-roll original text #1', 'clicking < twice on #3 shows #1 pre-roll original');
  assert.equal(previewGuardRes.counterAfter2Left, '1/3*');
  assert.equal(previewGuardRes.textAfterSelfHeal, 'Pre-roll original text #1', 'external DOM rebuild self-heals back to active preview #1');
  assert.equal(previewGuardRes.textOnTT, 'Second roll text #2', 'TT managed ChatSurface preview flips cleanly to #2');
  assert.equal(previewGuardRes.charDeltaTT, 0, 'TT managed ChatSurface preview never emits CHARACTER_MESSAGE_RENDERED');
  assert.equal(previewGuardRes.thDeltaTT, 0, 'TT managed ChatSurface preview never emits TH_REQUEST_RENDER_MESSAGE');
  assert.equal(previewGuardRes.canonicalMesUntouched, 'Last canonical roll #3', 'canonical chat[2].mes stays 100% untouched');

  // 3. Mid-flight chat switch discards the result without mutating either chat or calling saveChat
  const switchRes = await cdp.evalJson(`(async () => {
    const ctx = window.SillyTavern.getContext();
    const oldChat = ctx.chat;
    const oldMes2 = oldChat[2];
    const swipesBefore = oldMes2.swipes.length;
    const savesBefore = window.__yteSaveChatCalls;
    window.__yteToasts = [];

    window.__yteNextGenHook = async () => {
      await new Promise(r => setTimeout(r, 30));
      ctx.setCurrentChatIdForTest('smoke_chat_2');
      ctx.groupId = null;
      ctx.characterId = 0;
      ctx.chat = [
        { name: 'Evelyn', is_user: false, is_system: false, mes: 'New chat greeting' },
      ];
      ctx.eventSource.emit(ctx.eventTypes.CHAT_CHANGED, 'smoke_chat_2');
      await new Promise(r => setTimeout(r, 20));
      return 'Stale reply from previous chat that must be discarded.';
    };

    document.querySelector('#chat .mes[mesid="2"] [data-action="reroll-floor"]').click();
    await new Promise(r => setTimeout(r, 220));
    return {
      saveDelta: window.__yteSaveChatCalls - savesBefore,
      oldSwipesDelta: oldMes2.swipes.length - swipesBefore,
      newChatLen: ctx.chat.length,
      toasts: window.__yteToasts,
      errors: window.__yteErrors,
    };
  })()`);
  assert.deepEqual(switchRes.errors, [], 'chat-switch guard: zero errors');
  assert.equal(switchRes.saveDelta, 0, 'chat-switch guard: saveChat NOT called');
  assert.equal(switchRes.oldSwipesDelta, 0, 'chat-switch guard: old chat message NOT mutated');
  assert.equal(switchRes.newChatLen, 1, 'chat-switch guard: new chat NOT mutated');
  assert.ok(
    switchRes.toasts.some(t => /discarded/i.test(String(t.m || ''))),
    `chat-switch guard: discard toast shown (got: ${JSON.stringify(switchRes.toasts)})`,
  );
  console.log('✔ historical-reroll-safety (live chat untouched + group force_chid + chat-switch guard) passed');
}

async function main() {
  const chromePath = findBrowserExecutable();
  if (!chromePath) {
    console.error('No Chrome/Edge executable found for browser smoke test.');
    process.exit(1);
  }
  const screenshotDir = parseScreenshotArg();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yte-smoke-'));
  const server = await startMockServer();
  let browser = null;
  let cdp = null;

  try {
    browser = await launchHeadlessBrowser(chromePath, userDataDir);
    cdp = await createCdpClient(browser.pageWsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    await runScenario(cdp, server.baseUrl, { name: 'desktop-en', width: 1440, height: 900, hostLang: 'en', screenshotDir });
    await runScenario(cdp, server.baseUrl, { name: 'mobile-en', width: 390, height: 844, hostLang: 'en', screenshotDir });
    await runScenario(cdp, server.baseUrl, { name: 'desktop-zh', width: 1440, height: 900, hostLang: 'zh-cn', screenshotDir });
    await runHistoricalRerollSafetyScenario(cdp, server.baseUrl);

    assert.deepEqual(server.missingAssets, [], `Zero 404 assets: ${server.missingAssets.join(', ')}`);
    console.log('ALL ECHOES BROWSER SMOKE TESTS PASSED!');
  } finally {
    if (cdp) cdp.close();
    if (browser?.proc) {
      try { browser.proc.kill('SIGTERM'); } catch { /* ignore */ }
    }
    await server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
