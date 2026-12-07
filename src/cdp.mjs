import http from 'node:http';
import net from 'node:net';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export const wait = ms => new Promise(r => setTimeout(r, ms));

export function findBrowser() {
  const candidates = [
    process.env.GAMEFORGE_BROWSER,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error('No Chromium/Edge browser found. Set GAMEFORGE_BROWSER env var.');
}

function getFreePort() {
  return new Promise((resolvePromise, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolvePromise(port));
    });
  });
}

export async function startStaticServer(rootDir, { port = 0 } = {}) {
  const absRoot = resolve(rootDir);
  const srv = http.createServer(async (req, res) => {
    try {
      const rawUrl = (req.url || '/').split('?')[0];
      const decoded = decodeURIComponent(rawUrl);
      const rel = decoded === '/' ? '/index.html' : decoded;
      const fp = resolve(join(absRoot, '.' + rel));
      if (!fp.startsWith(absRoot)) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      const buf = await readFile(fp);
      res.writeHead(200, {
        'Content-Type': MIME[extname(fp).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(buf);
    } catch {
      res.writeHead(404); res.end('Not Found');
    }
  });
  await new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(port, '127.0.0.1', res);
  });
  const addr = srv.address();
  return {
    server: srv,
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise(r => srv.close(() => r())),
  };
}

export async function launchCdpSession({ width = 1280, height = 720, mobile = false } = {}) {
  const browserPath = findBrowser();
  const port = await getFreePort();
  const profile = join(tmpdir(), `gameforge-cdp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 9999)}`);
  await mkdir(profile, { recursive: true });

  const browser = spawn(browserPath, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
    'about:blank',
  ], { stdio: 'ignore' });

  let targets = [];
  for (let i = 0; i < 120; i++) {
    try {
      targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      if (targets.some(t => t.type === 'page')) break;
    } catch {}
    await wait(80);
  }
  const pageTarget = targets.find(t => t.type === 'page');
  if (!pageTarget) {
    try { browser.kill('SIGKILL'); } catch {}
    throw new Error('Failed to open CDP page target');
  }

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let seq = 0;
  const pending = new Map();
  const telemetry = {
    exceptions: [],
    consoleErrors: [],
    failedRequests: [],
    httpErrors: [],
  };

  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const ex = msg.params.exceptionDetails;
      telemetry.exceptions.push({
        text: ex.exception?.description || ex.text || 'Uncaught exception',
        url: ex.url || '',
        line: ex.lineNumber ?? 0,
      });
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      const txt = (msg.params.args || []).map(a => a.value ?? a.description ?? '').join(' ').trim();
      if (txt && !txt.includes('favicon.ico')) {
        telemetry.consoleErrors.push({ text: txt });
      }
    } else if (msg.method === 'Network.responseReceived') {
      const r = msg.params.response;
      if (r && r.status >= 400 && !String(r.url || '').endsWith('/favicon.ico')) {
        telemetry.httpErrors.push({ url: r.url, status: r.status, type: msg.params.type || '' });
      }
    } else if (msg.method === 'Network.loadingFailed') {
      if (msg.params.canceled) return;
      telemetry.failedRequests.push({ errorText: msg.params.errorText || 'load failed', type: msg.params.type || '' });
    }
  };

  function cdp(method, params = {}) {
    const id = ++seq;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 20000);
      pending.set(id, {
        resolve: v => { clearTimeout(timer); resolvePromise(v); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Network.enable');
  await cdp('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile,
  });

  async function evalJs(code) {
    const res = await cdp('Runtime.evaluate', {
      expression: `(() => { ${code} })()`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || JSON.stringify(res.exceptionDetails));
    }
    return res.result?.value;
  }

  async function setViewport(w, h, isMobile = false) {
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: isMobile });
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: w, height: h, deviceScaleFactor: 1, mobile: isMobile,
    });
    await wait(80);
  }

  async function navigate(targetUrl, settleMs = 600) {
    await cdp('Page.navigate', { url: targetUrl });
    for (let i = 0; i < 60; i++) {
      try {
        const st = await evalJs('return document.readyState;');
        if (st === 'complete') break;
      } catch {}
      await wait(50);
    }
    await wait(settleMs);
  }

  async function screenshot() {
    const { data } = await cdp('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
    });
    return Buffer.from(data, 'base64');
  }

  function resetTelemetry() {
    telemetry.exceptions.length = 0;
    telemetry.consoleErrors.length = 0;
    telemetry.failedRequests.length = 0;
    telemetry.httpErrors.length = 0;
  }

  function getTelemetry() {
    return JSON.parse(JSON.stringify(telemetry));
  }

  async function close() {
    try { ws.close(); } catch {}
    try { browser.kill('SIGKILL'); } catch {}
    await wait(60);
    try { await rm(profile, { recursive: true, force: true }); } catch {}
  }

  return {
    browserPath,
    cdp,
    evalJs,
    setViewport,
    navigate,
    screenshot,
    resetTelemetry,
    getTelemetry,
    close,
  };
}
