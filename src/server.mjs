import http from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { runAudit } from './auditor.mjs';
import { runLoop } from './loop.mjs';
import { packRelease } from './packager.mjs';
import { WORKFLOW_NODES, WORKFLOW_EDGES, ISSUE_GLOSSARY, loadWorkflowPresets, runWorkflow } from './workflow.mjs';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function readBody(req) {
  return new Promise((res, rej) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try { res(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { rej(e); }
    });
    req.on('error', rej);
  });
}

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function mapWorkflowShotsForHttp(rep) {
  const toApiUrl = p => (p ? `/api/file?path=${encodeURIComponent(p)}` : '');
  const cloned = JSON.parse(JSON.stringify(rep));
  const mapViewports = vps => {
    if (!Array.isArray(vps)) return;
    for (const v of vps) {
      if (v.screenshot) v.screenshot = toApiUrl(v.screenshot);
    }
  };
  mapViewports(cloned.before?.viewports);
  mapViewports(cloned.after?.viewports);
  for (const id of Object.keys(cloned.nodeStates || {})) {
    mapViewports(cloned.nodeStates[id]?.artifacts?.viewports);
  }
  for (const ev of (cloned.trace || [])) {
    mapViewports(ev?.artifacts?.viewports);
  }
  return cloned;
}

export async function startWebServer({ port = 4173, openBrowser = false } = {}) {
  const presets = [
    { id: 'buggy-arena', name: '内置故障靶场 (Buggy Arena)', dir: join(PKG_ROOT, 'examples', 'buggy-arena'), sandboxDefault: true },
  ];
  const siblingTower = resolve(PKG_ROOT, '..', 'game');
  if (existsSync(join(siblingTower, 'index.html'))) {
    presets.push({ id: 'tower-final', name: '实机案例：这个怪楼有点高 · 最终版', dir: siblingTower, sandboxDefault: true });
  }
  const wfPresetsDoc = await loadWorkflowPresets();

  let latestResult = null;
  let latestWorkflow = null;
  let running = false;

  const srv = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    try {
      if (req.method === 'GET' && (urlPath === '/' || urlPath === '/index.html')) {
        const html = await readFile(join(PKG_ROOT, 'ui', 'index.html'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && urlPath === '/api/state') {
        json(res, 200, {
          mode: 'live-server',
          running,
          presets,
          workflowNodes: WORKFLOW_NODES,
          workflowEdges: WORKFLOW_EDGES,
          workflowPresets: wfPresetsDoc.presets,
          issueGlossary: ISSUE_GLOSSARY,
          latestResult,
          latestWorkflow,
        });
        return;
      }
      if (req.method === 'GET' && urlPath === '/api/file') {
        const q = new URL(req.url, 'http://127.0.0.1').searchParams.get('path') || '';
        const fp = resolve(q);
        const allowed = fp.startsWith(PKG_ROOT) || fp.startsWith(resolve(PKG_ROOT, '..'));
        if (!allowed || !existsSync(fp)) { res.writeHead(404); res.end('Not Found'); return; }
        const buf = await readFile(fp);
        res.writeHead(200, { 'Content-Type': MIME[extname(fp).toLowerCase()] || 'application/octet-stream' });
        res.end(buf);
        return;
      }
      if (req.method === 'POST' && urlPath === '/api/workflow/run') {
        if (running) { json(res, 409, { error: '已有工作流正在执行，请稍候' }); return; }
        const body = await readBody(req);
        const targetDir = resolve(body.dir || presets[0].dir);
        if (!existsSync(join(targetDir, 'index.html'))) {
          json(res, 400, { error: `目录无效或缺少 index.html: ${targetDir}` });
          return;
        }
        running = true;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        });
        const sendSse = (eventName, payload) => {
          if (res.writableEnded) return;
          if (eventName) res.write(`event: ${eventName}\n`);
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        try {
          const llmConfig = body.apiKey ? { apiKey: body.apiKey, endpoint: body.endpoint, model: body.model } : null;
          const rep = await runWorkflow({
            targetDir,
            presetId: body.presetId || 'full-self-heal',
            enabledNodes: Array.isArray(body.enabledNodes) ? body.enabledNodes : null,
            sandbox: body.sandbox !== false,
            maxRounds: Number(body.maxRounds || 3),
            quickStaticOnly: typeof body.quickStaticOnly === 'boolean' ? body.quickStaticOnly : null,
            versionTag: body.versionTag || 'gf-wf',
            packName: body.packName || null,
            outDir: body.outDir ? resolve(body.outDir) : null,
            llmConfig,
            onEvent: evt => {
              const safeEvt = JSON.parse(JSON.stringify(evt));
              if (Array.isArray(safeEvt.artifacts?.viewports)) {
                for (const v of safeEvt.artifacts.viewports) {
                  if (v.screenshot) v.screenshot = `/api/file?path=${encodeURIComponent(v.screenshot)}`;
                }
              }
              sendSse(null, safeEvt);
            },
          });
          latestWorkflow = mapWorkflowShotsForHttp(rep);
          sendSse('complete', latestWorkflow);
        } catch (err) {
          sendSse('error', { error: err.message });
        } finally {
          running = false;
          if (!res.writableEnded) res.end();
        }
        return;
      }
      if (req.method === 'POST' && ['/api/audit', '/api/loop', '/api/pack'].includes(urlPath)) {
        if (running) { json(res, 409, { error: '已有任务正在运行，请稍候' }); return; }
        const body = await readBody(req);
        const targetDir = resolve(body.dir || presets[0].dir);
        if (!existsSync(join(targetDir, 'index.html'))) {
          json(res, 400, { error: `目录无效或缺少 index.html: ${targetDir}` });
          return;
        }
        running = true;
        try {
          if (urlPath === '/api/audit') {
            const rep = await runAudit(targetDir);
            latestResult = { type: 'audit', report: rep };
          } else if (urlPath === '/api/loop') {
            const llmConfig = body.apiKey ? { apiKey: body.apiKey, endpoint: body.endpoint, model: body.model } : null;
            const rep = await runLoop(targetDir, { sandbox: body.sandbox !== false, maxRounds: Number(body.maxRounds || 3), llmConfig });
            latestResult = { type: 'loop', report: rep };
          } else {
            const rep = await packRelease(targetDir, { outDir: body.outDir || undefined, name: body.name || undefined });
            latestResult = { type: 'pack', report: rep };
          }
          json(res, 200, latestResult);
        } finally {
          running = false;
        }
        return;
      }
      res.writeHead(404); res.end('Not Found');
    } catch (err) {
      running = false;
      json(res, 500, { error: err.message });
    }
  });

  await new Promise(r => srv.listen(port, '127.0.0.1', r));
  const actualUrl = `http://127.0.0.1:${srv.address().port}`;
  console.log(`GameForge QA Web 控制台已启动: ${actualUrl}`);

  if (openBrowser) {
    try {
      if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', actualUrl], { detached: true, stdio: 'ignore' }).unref();
      else if (process.platform === 'darwin') spawn('open', [actualUrl], { detached: true, stdio: 'ignore' }).unref();
      else spawn('xdg-open', [actualUrl], { detached: true, stdio: 'ignore' }).unref();
    } catch {}
  }
  return { server: srv, url: actualUrl };
}
