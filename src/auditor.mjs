import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { launchCdpSession, startStaticServer, wait } from './cdp.mjs';
import { walkFiles } from './zip.mjs';

const STATIC_SKIP = rel => /(^|\/)(node_modules|\.git|\.gameforge[^/]*|artifacts|tools|dist|发布|版本备份|\.edge-[^/]*|assets\/_bak[^/]*)(\/|$)/i.test(rel);

const VIEWPORTS = [
  { id: 'desktop', label: '桌面横屏 1280×720', width: 1280, height: 720, mobile: false },
  { id: 'mobile-portrait', label: '手机竖屏 390×844', width: 390, height: 844, mobile: true },
  { id: 'mobile-landscape', label: '手机横屏 844×390', width: 844, height: 390, mobile: true },
];

function addIssue(list, issue) {
  const sig = `${issue.code}|${issue.file || ''}|${issue.viewport || ''}|${issue.detail}`;
  if (!list.some(x => `${x.code}|${x.file || ''}|${x.viewport || ''}|${x.detail}` === sig)) {
    list.push(issue);
  }
}

export async function runStaticAudit(targetDir) {
  const root = resolve(targetDir);
  const issues = [];
  const files = await walkFiles(root, { exclude: rel => STATIC_SKIP(rel) });
  const textFiles = files.filter(f => /\.(html?|js|mjs|css)$/i.test(f.rel));

  for (const f of textFiles) {
    const content = await readFile(f.full, 'utf8');
    const lines = content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      const keyMatch = line.match(/\b(sk-[a-zA-Z0-9_-]{12,}|ms-[a-zA-Z0-9_-]{12,})\b/);
      if (keyMatch) {
        addIssue(issues, {
          code: 'SECRET_OR_LOCAL_LEAK',
          severity: 'high',
          file: f.rel,
          line: idx + 1,
          token: keyMatch[1],
          detail: `检测到硬编码敏感凭据片段 (${keyMatch[1].slice(0, 8)}...)`,
        });
      }
      const localMatch = line.match(/(https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?)/);
      if (localMatch && !/example|placeholder|regression|test/i.test(f.rel)) {
        addIssue(issues, {
          code: 'SECRET_OR_LOCAL_LEAK',
          severity: 'medium',
          file: f.rel,
          line: idx + 1,
          token: localMatch[1],
          detail: `检测到硬编码本地地址 (${localMatch[1]})，上线静态托管后将失效`,
        });
      }
    }

    if (f.rel.toLowerCase() === 'index.html') {
      const refRegex = /<(?:script|link)\b[^>]*\b(?:src|href)=["']([^"']+)["'][^>]*>/gi;
      let m;
      while ((m = refRegex.exec(content)) !== null) {
        const ref = m[1].trim();
        if (!ref || /^(https?:|data:|blob:|#)/i.test(ref)) continue;
        const cleanRef = ref.split('?')[0];
        if (!/\.(js|mjs|css)$/i.test(cleanRef)) continue;
        if (!/[?&]v=/.test(ref)) {
          addIssue(issues, {
            code: 'UNVERSIONED_ASSETS',
            severity: 'low',
            file: 'index.html',
            ref,
            detail: `本地脚本或样式 "${ref}" 缺少 ?v= 缓存刷新参数`,
          });
        }
      }
    }
  }
  return { scannedFiles: files.length, issues };
}

const DOM_INSPECT_EXPR = `
  const vw = window.innerWidth, vh = window.innerHeight;
  const canvases = [...document.querySelectorAll('canvas')].map((cv, idx) => {
    const r = cv.getBoundingClientRect();
    let blank = false;
    if (cv.width >= 60 && cv.height >= 60 && r.width > 0 && r.height > 0) {
      try {
        const ctx = cv.getContext('2d');
        if (ctx) {
          const sx = Math.max(1, Math.floor(cv.width / 16));
          const sy = Math.max(1, Math.floor(cv.height / 16));
          const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
          let r0 = -1, g0 = -1, b0 = -1, a0 = -1, varied = false;
          for (let y = 0; y < cv.height && !varied; y += sy) {
            for (let x = 0; x < cv.width; x += sx) {
              const p = (y * cv.width + x) * 4;
              if (a0 === -1) { r0 = d[p]; g0 = d[p+1]; b0 = d[p+2]; a0 = d[p+3]; }
              else if (Math.abs(d[p]-r0)+Math.abs(d[p+1]-g0)+Math.abs(d[p+2]-b0)+Math.abs(d[p+3]-a0) > 8) {
                varied = true; break;
              }
            }
          }
          if (!varied) blank = true;
        }
      } catch (_) {}
    }
    return { idx, w: cv.width, h: cv.height, rect: { x: r.x, y: r.y, w: r.width, h: r.height }, blank };
  });

  const controls = [...document.querySelectorAll('button, [role="button"], a[href]')].filter(el => {
    if (el.closest('[hidden]') || el.closest('.native-panel')) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.05) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 8 && r.height >= 8;
  }).map(el => {
    const r = el.getBoundingClientRect();
    return {
      id: el.id || '',
      text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 24),
      left: r.left, top: r.top, right: r.right, bottom: r.bottom,
      width: r.width, height: r.height,
    };
  });

  const uiIssues = [];
  for (const c of controls) {
    if (c.right > vw + 2 || c.left < -2 || c.bottom > vh + 2 || c.top < -2) {
      uiIssues.push({
        type: 'overflow',
        id: c.id,
        text: c.text,
        rect: c,
        viewport: { vw, vh },
      });
    }
  }
  for (let i = 0; i < controls.length; i++) {
    for (let j = i + 1; j < controls.length; j++) {
      const a = controls[i], b = controls[j];
      const ox = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
      const oy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      if (ox > 4 && oy > 4) {
        uiIssues.push({
          type: 'overlap',
          a: a.id || a.text,
          b: b.id || b.text,
          overlapPx: { x: Math.round(ox), y: Math.round(oy) },
        });
      }
    }
  }
  const gameErrors = (window.S && Array.isArray(window.S.errors)) ? window.S.errors.slice(0, 10) : [];
  const gameProbe = typeof window.G === 'object' ? {
    screen: window.S?.screen || null,
    hasBranches: !!window.WeaponBranches,
    hasLiving: !!window.LivingTower,
  } : null;
  return { title: document.title, vw, vh, canvases, controlsCount: controls.length, uiIssues, gameErrors, gameProbe };
`;

export async function runAudit(targetDir, { outDir = null, tag = 'audit' } = {}) {
  const root = resolve(targetDir);
  const reportDir = resolve(outDir || join(root, '.gameforge-reports', tag));
  await mkdir(reportDir, { recursive: true });

  const staticRes = await runStaticAudit(root);
  const issues = [...staticRes.issues];
  const viewportResults = [];
  const srv = await startStaticServer(root);
  const session = await launchCdpSession();

  try {
    for (const vp of VIEWPORTS) {
      session.resetTelemetry();
      await session.setViewport(vp.width, vp.height, vp.mobile);
      await session.navigate(`${srv.url}/index.html`, 700);
      await wait(150);

      const inspect = await session.evalJs(DOM_INSPECT_EXPR);
      const tel = session.getTelemetry();
      const shotBuf = await session.screenshot();
      const shotPath = join(reportDir, `${vp.id}.png`);
      await writeFile(shotPath, shotBuf);

      for (const h of tel.httpErrors) {
        let pathname = h.url;
        try { pathname = new URL(h.url).pathname.replace(/^\/+/, ''); } catch {}
        addIssue(issues, {
          code: 'MISSING_ASSET_404',
          severity: 'critical',
          viewport: vp.id,
          asset: pathname,
          status: h.status,
          detail: `资源加载失败 HTTP ${h.status}: ${pathname}`,
        });
      }
      for (const reqFail of tel.failedRequests) {
        addIssue(issues, {
          code: 'MISSING_ASSET_404',
          severity: 'high',
          viewport: vp.id,
          detail: `网络请求失败 (${reqFail.type}): ${reqFail.errorText}`,
        });
      }
      for (const ex of tel.exceptions) {
        addIssue(issues, {
          code: 'RUNTIME_EXCEPTION',
          severity: 'critical',
          viewport: vp.id,
          file: ex.url ? basename(ex.url.split('?')[0]) : '',
          line: ex.line,
          detail: ex.text,
        });
      }
      for (const ce of tel.consoleErrors) {
        addIssue(issues, {
          code: 'RUNTIME_EXCEPTION',
          severity: 'high',
          viewport: vp.id,
          detail: `Console Error: ${ce.text}`,
        });
      }
      for (const ge of inspect.gameErrors) {
        addIssue(issues, {
          code: 'RUNTIME_EXCEPTION',
          severity: 'critical',
          viewport: vp.id,
          detail: `Game S.errors: ${typeof ge === 'string' ? ge : JSON.stringify(ge)}`,
        });
      }
      if (inspect.canvases.length > 0 && inspect.canvases.every(c => c.blank)) {
        addIssue(issues, {
          code: 'BLANK_CANVAS',
          severity: 'critical',
          viewport: vp.id,
          detail: '画布渲染为空白或纯色像素无变化（游戏主循环可能崩溃未绘制）',
        });
      }
      if (vp.mobile) {
        for (const ui of inspect.uiIssues) {
          addIssue(issues, {
            code: 'MOBILE_UI_OVERLAP',
            severity: 'high',
            viewport: vp.id,
            ui,
            detail: ui.type === 'overlap'
              ? `移动端控件重叠: ${ui.a} 与 ${ui.b} 重叠 (${ui.overlapPx.x}×${ui.overlapPx.y}px)`
              : (ui.rect.bottom > ui.viewport.vh + 2
                ? `移动端控件底部越出首屏可视区: ${ui.id || ui.text} (bottom ${Math.round(ui.rect.bottom)} > vh ${ui.viewport.vh})`
                : `移动端控件横向越出可视区: ${ui.id || ui.text} (x=${Math.round(ui.rect.left)}..${Math.round(ui.rect.right)}, vw=${ui.viewport.vw})`),
          });
        }
      }

      viewportResults.push({
        id: vp.id,
        label: vp.label,
        title: inspect.title,
        screenshot: shotPath,
        canvases: inspect.canvases,
        controlsCount: inspect.controlsCount,
        gameProbe: inspect.gameProbe,
        telemetryCounts: {
          httpErrors: tel.httpErrors.length,
          exceptions: tel.exceptions.length,
          consoleErrors: tel.consoleErrors.length,
        },
      });
    }
  } finally {
    await session.close();
    await srv.close();
  }

  const counts = {
    total: issues.length,
    critical: issues.filter(i => i.severity === 'critical').length,
    high: issues.filter(i => i.severity === 'high').length,
    medium: issues.filter(i => i.severity === 'medium').length,
    low: issues.filter(i => i.severity === 'low').length,
  };

  const report = {
    tool: 'gameforge-qa',
    timestamp: new Date().toISOString(),
    targetDir: root,
    reportDir,
    scannedFiles: staticRes.scannedFiles,
    counts,
    passed: counts.critical === 0 && counts.high === 0,
    issues,
    viewports: viewportResults,
  };

  await writeFile(join(reportDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
  await writeFile(join(reportDir, 'report.md'), renderMarkdownReport(report), 'utf8');
  return report;
}

export function renderMarkdownReport(report) {
  const lines = [
    `# GameForge QA 审计报告`,
    ``,
    `- **目标目录**：\`${report.targetDir}\``,
    `- **扫描时间**：${report.timestamp}`,
    `- **检查结论**：${report.passed ? '✅ 通过（0 Critical / 0 High）' : '❌ 检出阻断性问题'}`,
    `- **缺陷统计**：总计 ${report.counts.total}（Critical: ${report.counts.critical} · High: ${report.counts.high} · Medium: ${report.counts.medium} · Low: ${report.counts.low}）`,
    ``,
    `## 问题明细`,
  ];
  if (!report.issues.length) {
    lines.push(`- 零缺陷，所有静态检查与三端浏览器实测均通过。`);
  } else {
    for (const iss of report.issues) {
      lines.push(`- **[${iss.severity.toUpperCase()}][${iss.code}]** ${iss.viewport ? `(${iss.viewport}) ` : ''}${iss.file ? `\`${iss.file}${iss.line ? ':' + iss.line : ''}\` ` : ''}${iss.detail}`);
    }
  }
  lines.push('', '## 三端实测视口');
  for (const vp of report.viewports) {
    lines.push(`- **${vp.label}**：标题 \`${vp.title}\` | Canvas ${vp.canvases.length} 个 | 控件 ${vp.controlsCount} 个 | 截图 \`${vp.screenshot}\``);
  }
  return lines.join('\n') + '\n';
}
