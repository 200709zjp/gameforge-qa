import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { walkFiles } from './zip.mjs';

const CODE_SKIP = rel => /(^|\/)(node_modules|\.git|\.gameforge[^/]*|artifacts|tools|dist|发布|版本备份|\.edge-[^/]*)(\/|$)/i.test(rel);

function editDistance(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

export async function createSnapshot(rootDir, snapDir, relFiles) {
  await mkdir(snapDir, { recursive: true });
  const saved = [];
  for (const rel of relFiles) {
    const src = join(rootDir, rel);
    const dst = join(snapDir, rel);
    await mkdir(dirname(dst), { recursive: true });
    try {
      await copyFile(src, dst);
      saved.push(rel);
    } catch {}
  }
  return saved;
}

export async function restoreSnapshot(rootDir, snapDir, savedFiles) {
  for (const rel of savedFiles) {
    const src = join(snapDir, rel);
    const dst = join(rootDir, rel);
    await mkdir(dirname(dst), { recursive: true });
    await copyFile(src, dst);
  }
}

function findBestAssetMatch(missingRel, allFiles) {
  const missBase = basename(missingRel).toLowerCase();
  const missExt = missBase.includes('.') ? missBase.split('.').pop() : '';
  let best = null, bestScore = Infinity;
  for (const f of allFiles) {
    if (f.rel === missingRel) continue;
    const fBase = basename(f.rel).toLowerCase();
    const fExt = fBase.includes('.') ? fBase.split('.').pop() : '';
    if (missExt && fExt !== missExt) continue;
    let score = editDistance(missBase, fBase);
    if (fBase.includes(missBase.replace(/\.[^.]+$/, '')) || missBase.includes(fBase.replace(/\.[^.]+$/, ''))) {
      score -= 4;
    }
    if (dirname(f.rel) === dirname(missingRel)) score -= 2;
    if (score < bestScore) { bestScore = score; best = f.rel; }
  }
  return bestScore <= Math.max(6, Math.floor(missBase.length * 0.7)) ? best : null;
}

function makeChainSafe(line, propName) {
  const escaped = propName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const chainRe = new RegExp(`\\b([a-zA-Z_$][\\w$]*(?:\\.[a-zA-Z_$][\\w$]*)*)\\.${escaped}\\b`);
  const match = line.match(chainRe);
  if (!match) return null;
  const fullExpr = match[0];
  const parts = fullExpr.split('.');
  const safeChain = parts.join('?.');
  if (line.includes('?.')) return null;
  // Choose safe fallback based on property semantics or assignment context
  const lower = propName.toLowerCase();
  const fallback = /color|accent|bg|stroke|fill/.test(lower) ? "'#f59e0b'"
    : (/speed|scale|size|width|height|count|hp|dmg|x|y|alpha/.test(lower) ? '1' : "''");
  const isAssignLeft = new RegExp(`\\b${fullExpr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=[^=]`).test(line);
  if (isAssignLeft) return null;
  return line.replace(fullExpr, `(${safeChain} ?? ${fallback})`);
}

export async function callLlmReflection(report, llmConfig) {
  const key = (llmConfig && llmConfig.apiKey) || process.env.GAMEFORGE_API_KEY || '';
  if (!key) return { used: false, mode: 'local-deterministic', summary: '未配置云端 API Key，已使用零延迟本地确定性反思引擎完成定位与修补。' };

  const endpoint = (llmConfig && llmConfig.endpoint) || process.env.GAMEFORGE_API_ENDPOINT || 'https://api-inference.modelscope.cn/v1/chat/completions';
  const model = (llmConfig && llmConfig.model) || process.env.GAMEFORGE_API_MODEL || 'Qwen/Qwen3.8-Flash-Next';
  const prompt = [
    '你是资深 H5 游戏 QA 与修复 Agent。请根据以下自动化验收缺陷列表，给出简明根因总结与修复优先序（不超过180字）：',
    JSON.stringify(report.issues.slice(0, 8), null, 2),
  ].join('\n');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: 280, temperature: 0.2 }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content?.trim();
    if (!content) throw new Error('Empty LLM content');
    return { used: true, mode: 'cloud-llm', model, summary: content };
  } catch (err) {
    return { used: false, mode: 'local-fallback', error: err.message, summary: `云端接口不可用 (${err.message})，已安全降级本地确定性修复器。` };
  } finally {
    clearTimeout(timer);
  }
}

export async function applyDeterministicFixes(targetDir, report, { versionTag = 'gf-fixed' } = {}) {
  const root = resolve(targetDir);
  const allFiles = await walkFiles(root, { exclude: rel => CODE_SKIP(rel) });
  const textFiles = allFiles.filter(f => /\.(html?|js|mjs|css)$/i.test(f.rel));
  const edits = new Map(); // rel -> { orig, cur, actions: [] }

  async function loadText(rel) {
    if (edits.has(rel)) return edits.get(rel);
    const full = join(root, rel);
    const orig = await readFile(full, 'utf8');
    const rec = { rel, full, orig, cur: orig, actions: [] };
    edits.set(rel, rec);
    return rec;
  }

  // 1) MISSING_ASSET_404
  for (const iss of report.issues.filter(i => i.code === 'MISSING_ASSET_404' && i.asset)) {
    const replacement = findBestAssetMatch(iss.asset, allFiles);
    let patched = false;
    for (const tf of textFiles) {
      const rec = await loadText(tf.rel);
      if (rec.cur.includes(iss.asset)) {
        if (replacement) {
          rec.cur = rec.cur.split(iss.asset).join(replacement);
          rec.actions.push(`修复 404 资源断链: "${iss.asset}" → "${replacement}"`);
          patched = true;
        } else if (tf.rel.toLowerCase() === 'index.html') {
          const esc = iss.asset.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const tagRe = new RegExp(`<img\\b[^>]*src=["']${esc}["'][^>]*>`, 'gi');
          if (tagRe.test(rec.cur)) {
            rec.cur = rec.cur.replace(tagRe, '');
            rec.actions.push(`移除不存在的静态图片引用: "${iss.asset}"`);
            patched = true;
          }
        }
      }
    }
    if (!patched && replacement) {
      const idx = await loadText('index.html').catch(() => null);
      if (idx && idx.cur.includes(basename(iss.asset))) {
        idx.cur = idx.cur.split(basename(iss.asset)).join(basename(replacement));
        idx.actions.push(`修复 404 文件名: "${basename(iss.asset)}" → "${basename(replacement)}"`);
      }
    }
  }

  // 2) RUNTIME_EXCEPTION (null/undefined property access / reference guard)
  for (const iss of report.issues.filter(i => i.code === 'RUNTIME_EXCEPTION')) {
    const propMatch = String(iss.detail || '').match(/Cannot read propert(?:y|ies) of (?:undefined|null) \(reading ['"]([^'"]+)['"]\)/i);
    if (!propMatch) continue;
    const prop = propMatch[1];
    const targetCandidates = iss.file
      ? textFiles.filter(f => basename(f.rel).toLowerCase() === iss.file.toLowerCase())
      : textFiles.filter(f => /\.(js|mjs|html)$/i.test(f.rel));

    for (const tf of targetCandidates) {
      const rec = await loadText(tf.rel);
      const lines = rec.cur.split(/\r?\n/);
      let changed = false;
      const lineIdx = iss.line ? Math.max(0, Math.min(lines.length - 1, iss.line - 1)) : -1;
      const indices = lineIdx >= 0 ? [lineIdx, ...lines.map((_, k) => k)] : lines.map((_, k) => k);
      for (const k of indices) {
        if (!lines[k] || !lines[k].includes(`.${prop}`)) continue;
        const safeLine = makeChainSafe(lines[k], prop);
        if (safeLine && safeLine !== lines[k]) {
          lines[k] = safeLine;
          changed = true;
          rec.actions.push(`在第 ${k + 1} 行注入可选链空值保护 (${prop})，防止运行时崩溃`);
          break;
        }
      }
      if (changed) rec.cur = lines.join('\n');
    }
  }

  // 3) MOBILE_UI_OVERLAP
  const mobileIssues = report.issues.filter(i => i.code === 'MOBILE_UI_OVERLAP');
  if (mobileIssues.length > 0) {
    const cssFile = textFiles.find(f => f.rel.toLowerCase() === 'style.css') || textFiles.find(f => /\.css$/i.test(f.rel));
    const fixCss = [
      '',
      '/* === GameForge QA Auto-Fix: Mobile Responsive Guard === */',
      '@media (max-width: 900px), (max-height: 520px) {',
      '  html, body { max-width: 100vw !important; overflow-x: hidden !important; }',
      '  canvas {',
      '    max-width: 96vw !important;',
      '    max-height: calc(100vh - 150px) !important;',
      '    width: auto !important;',
      '    height: auto !important;',
      '    object-fit: contain !important;',
      '  }',
      '  .hud-controls, .controls, #controls, .touch-controls {',
      '    position: relative !important;',
      '    left: auto !important;',
      '    right: auto !important;',
      '    width: 100% !important;',
      '    max-width: 100vw !important;',
      '    box-sizing: border-box !important;',
      '    display: flex !important;',
      '    flex-wrap: wrap !important;',
      '    justify-content: center !important;',
      '    gap: 10px !important;',
      '    padding: 6px 12px !important;',
      '  }',
      '  .hud-controls button, .controls button, #controls button, button[id^="btn-"] {',
      '    position: relative !important;',
      '    left: auto !important;',
      '    right: auto !important;',
      '    top: auto !important;',
      '    bottom: auto !important;',
      '    margin: 0 !important;',
      '    max-width: calc(50vw - 24px) !important;',
      '    flex: 0 1 auto !important;',
      '  }',
      '}',
      '@media (max-height: 520px) {',
      '  header, .header, .top-bar { padding: 4px 10px !important; margin-bottom: 2px !important; }',
      '  h1 { font-size: 15px !important; line-height: 1.2 !important; margin: 2px 0 !important; }',
      '  .tag, .subtitle { font-size: 11px !important; margin: 0 !important; }',
      '  canvas { max-height: calc(100vh - 135px) !important; }',
      '  .hud-controls, .controls, #controls, .touch-controls { margin-top: 4px !important; padding: 4px 10px !important; }',
      '  .hud-controls button, .controls button, #controls button, button[id^="btn-"] { padding: 6px 12px !important; font-size: 12px !important; }',
      '}',
    ].join('\n');

    if (cssFile) {
      const rec = await loadText(cssFile.rel);
      if (!rec.cur.includes('GameForge QA Auto-Fix: Mobile Responsive Guard')) {
        rec.cur = rec.cur + fixCss + '\n';
        rec.actions.push(`向 ${cssFile.rel} 注入移动端自适应 Flex 防重叠防越界规则`);
      }
    } else {
      const idx = await loadText('index.html').catch(() => null);
      if (idx && !idx.cur.includes('gameforge-responsive-fix')) {
        idx.cur = idx.cur.replace('</head>', `<style id="gameforge-responsive-fix">${fixCss}</style>\n</head>`);
        idx.actions.push('向 index.html 注入移动端防重叠响应式保护样式');
      }
    }
  }

  // 4) SECRET_OR_LOCAL_LEAK
  for (const iss of report.issues.filter(i => i.code === 'SECRET_OR_LOCAL_LEAK' && i.file && i.token)) {
    const rec = await loadText(iss.file).catch(() => null);
    if (!rec) continue;
    const tok = iss.token;
    if (/^(sk-|ms-)/.test(tok)) {
      const qRe = new RegExp(`(['"\`])${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1`, 'g');
      if (qRe.test(rec.cur)) {
        rec.cur = rec.cur.replace(qRe, `(typeof localStorage!=='undefined'?(localStorage.getItem('gameforge_api_key')||''):'')`);
        rec.actions.push(`将硬编码凭据替换为运行时 localStorage 安全读取`);
      }
    } else if (/^https?:\/\//.test(tok)) {
      const qRe = new RegExp(`(['"\`])${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^'"\`]*)\\1`, 'g');
      if (qRe.test(rec.cur)) {
        rec.cur = rec.cur.replace(qRe, `''`);
        rec.actions.push(`移除硬编码本地测试地址 ${tok}`);
      }
    }
  }

  // 5) UNVERSIONED_ASSETS
  const unversioned = report.issues.filter(i => i.code === 'UNVERSIONED_ASSETS' && i.ref);
  if (unversioned.length > 0) {
    const idx = await loadText('index.html').catch(() => null);
    if (idx) {
      for (const u of unversioned) {
        const clean = u.ref.split('?')[0];
        const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(["'])(${esc})\\1`, 'g');
        if (re.test(idx.cur)) {
          idx.cur = idx.cur.replace(re, `$1$2?v=${versionTag}$1`);
          idx.actions.push(`为静态资源 "${clean}" 补充缓存刷新参数 ?v=${versionTag}`);
        }
      }
    }
  }

  const changedFiles = [];
  for (const rec of edits.values()) {
    if (rec.cur !== rec.orig) changedFiles.push(rec);
  }
  return {
    changedFiles,
    applyWrites: async () => {
      for (const rec of changedFiles) {
        await writeFile(rec.full, rec.cur, 'utf8');
      }
    },
  };
}
