import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { createZipFromEntries, listZipEntries } from '../src/zip.mjs';
import { launchCdpSession, startStaticServer } from '../src/cdp.mjs';
import { runAudit } from '../src/auditor.mjs';
import { ISSUE_GLOSSARY, WORKFLOW_NODES, runWorkflow } from '../src/workflow.mjs';
import { startWebServer } from '../src/server.mjs';
import { exportStaticDemoSite } from '../src/static_export.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WORKSPACE = path.resolve(ROOT, '..');
const TOWER_GAME_DIR = path.join(WORKSPACE, 'game');
const RELEASE_DIR = path.join(WORKSPACE, '发布');
const SCRATCH_SHOTS = 'C:\\Users\\hua\\.gemini\\antigravity\\brain\\c15103c2-b147-48d2-8b9b-795c213f219b\\scratch\\gf-qa-shots';

async function verifyZipWithDotNet(zipPath) {
  const psScript = `
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [System.IO.Compression.ZipFile]::OpenRead('${zipPath.replace(/'/g, "''")}')
try {
  $bad = @($z.Entries | Where-Object { $_.FullName -like '*\\*' })
  if ($bad.Count -gt 0) { throw "Found backslash in ZIP entry: $($bad[0].FullName)" }
  Write-Output $z.Entries.Count
} finally {
  $z.Dispose()
}
`;
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psScript], {
    windowsHide: true,
  });
  const count = Number(stdout.trim());
  assert.ok(Number.isFinite(count) && count > 0, `DotNet ZipFile count invalid for ${zipPath}`);
  return count;
}

async function main() {
  const tmpDir = path.join(ROOT, '.gameforge-test-tmp');
  await fs.rm(tmpDir, { recursive: true, force: true });
  await fs.mkdir(tmpDir, { recursive: true });
  await fs.mkdir(SCRATCH_SHOTS, { recursive: true });

  console.log('1/6 测试 ZIP UTF-8 与纯正斜杠路径生成...');
  assert.equal(WORKFLOW_NODES.length, 4, '工作流节点应简化为 4 步');
  assert.equal(Object.keys(ISSUE_GLOSSARY).length, 6, '白话词典应覆盖全部 6 项检验');
  const sampleZip = path.join(tmpDir, '中文包名测试.zip');
  await createZipFromEntries([
    { name: 'subdir/测试说明.txt', data: Buffer.from('GameForge QA UTF-8 测试', 'utf8') },
    { name: 'index.html', data: Buffer.from('<!doctype html><title>ok</title>', 'utf8') },
  ], sampleZip);
  const parsedEntries = await listZipEntries(sampleZip, { withData: true });
  assert.equal(parsedEntries.length, 2);
  for (const e of parsedEntries) {
    assert.equal(e.flags & 0x0800, 0x0800, '缺少 UTF-8 标志位');
    assert.ok(!e.name.includes('\\'), `ZIP 路径包含反斜杠: ${e.name}`);
  }
  const dotNetCount = await verifyZipWithDotNet(sampleZip);
  assert.equal(dotNetCount, 2);
  console.log('   PASS: ZIP 读取、UTF-8 编码、4 步模型与 6 项词典校验通过');

  console.log('2/6 测试 4 步工作流引擎 (全自动、只体检、快速打包 + 怪楼复核)...');
  const arenaDir = path.join(ROOT, 'examples', 'buggy-arena');
  const beforeFiles = {
    html: await fs.readFile(path.join(arenaDir, 'index.html'), 'utf8'),
    css: await fs.readFile(path.join(arenaDir, 'style.css'), 'utf8'),
    js: await fs.readFile(path.join(arenaDir, 'game.js'), 'utf8'),
  };

  const wfFull = await runWorkflow({
    targetDir: arenaDir,
    presetId: 'full-self-heal',
    sandbox: true,
    maxRounds: 3,
    workRoot: path.join(tmpDir, 'wf-arena-sandbox'),
    outDir: path.join(tmpDir, 'wf-arena-pack'),
  });
  console.log(`   靶场 4 步流: 初始=${wfFull.before.counts.total}, 结束=${wfFull.after.counts.total}, 事件=${wfFull.trace.length}, 打包试跑=${wfFull.pack?.smoke?.ok}`);
  assert.equal(wfFull.converged, true, '靶场工作流未收敛至 0 问题');
  assert.equal(wfFull.passed, true);
  assert.equal(wfFull.after.counts.total, 0);
  assert.equal(wfFull.nodeStates.pack.status, 'passed');
  assert.ok(wfFull.before.issues.every(i => i.plain && i.plain.title && i.plain.meaning), '检出的问题缺少大白话字段');

  // 原靶场零改动
  assert.equal(await fs.readFile(path.join(arenaDir, 'index.html'), 'utf8'), beforeFiles.html);
  assert.equal(await fs.readFile(path.join(arenaDir, 'style.css'), 'utf8'), beforeFiles.css);
  assert.equal(await fs.readFile(path.join(arenaDir, 'game.js'), 'utf8'), beforeFiles.js);

  // 验证 audit-only（在已修复的沙箱副本上）
  const wfAuditOnly = await runWorkflow({
    targetDir: wfFull.workDir,
    presetId: 'audit-only',
    sandbox: false,
  });
  assert.equal(wfAuditOnly.passed, true);
  assert.equal(wfAuditOnly.nodeStates.fix.status, 'disabled');
  assert.equal(wfAuditOnly.nodeStates.pack.status, 'disabled');

  // 验证 release-pack（快速打包流）
  const wfQuickPack = await runWorkflow({
    targetDir: wfFull.workDir,
    presetId: 'release-pack',
    sandbox: false,
    outDir: path.join(tmpDir, 'wf-quick-pack'),
  });
  assert.equal(wfQuickPack.passed, true);
  assert.equal(wfQuickPack.nodeStates.inspect.status, 'passed');
  assert.equal(wfQuickPack.nodeStates.pack.status, 'passed');

  // 非侵入式验证真实《这个怪楼有点高》0 缺陷
  const towerAudit = await runAudit(TOWER_GAME_DIR, {
    outDir: path.join(tmpDir, 'tower-audit'),
    tag: 'tower-check',
  });
  assert.equal(towerAudit.passed, true);
  assert.equal(towerAudit.counts.total, 0);
  console.log('   PASS: 3 套工作流预设与真实怪楼 0 缺陷验证全部通过');

  console.log('3/6 测试本地 Web 服务 /api/state 与 SSE 流式 /api/workflow/run...');
  const arenaSseCopy = path.join(tmpDir, 'sse-arena-copy');
  await fs.cp(arenaDir, arenaSseCopy, { recursive: true });
  const srvObj = await startWebServer({ port: 0, openBrowser: false });
  try {
    const stateResp = await fetch(`${srvObj.url}/api/state`);
    assert.equal(stateResp.status, 200);
    const stateJson = await stateResp.json();
    assert.equal(stateJson.workflowNodes.length, 4);
    assert.equal(stateJson.workflowPresets.length, 3);
    assert.equal(Object.keys(stateJson.issueGlossary).length, 6);

    const sseResp = await fetch(`${srvObj.url}/api/workflow/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dir: arenaSseCopy,
        presetId: 'audit-only',
        sandbox: false,
      }),
    });
    assert.equal(sseResp.status, 200);
    const sseText = await sseResp.text();
    assert.ok(sseText.includes('"nodeId":"inspect"'), 'SSE 流缺少体检节点事件');
    assert.ok(sseText.includes('event: complete'), 'SSE 流缺少 complete 结束事件');
  } finally {
    await new Promise(r => srvObj.server.close(r));
  }
  console.log('   PASS: 本地工作流 API 与 SSE 实时事件流通过');

  console.log('4/6 导出魔搭创空间静态站与 GitHub 开源包并验证 ZIP...');
  const exported = await exportStaticDemoSite({
    outRoot: RELEASE_DIR,
    gameDir: TOWER_GAME_DIR,
  });
  assert.equal(exported.loopConverged, true);
  assert.equal(exported.towerPassed, true);
  const msCount = await verifyZipWithDotNet(exported.modelscopeDemo.zip);
  const ghCount = await verifyZipWithDotNet(exported.githubRepo.zip);
  console.log(`   魔搭站点 ZIP=${msCount} 项, GitHub 开源包 ZIP=${ghCount} 项`);
  assert.ok(msCount >= 12);
  assert.ok(ghCount >= 14);
  console.log('   PASS: 双平台成品包导出及 .NET ZipFile 校验通过');

  console.log('5/6 无头 Edge CDP 测试 4 步极简界面与 6 项白话词典全交互...');
  const staticSrv = await startStaticServer(exported.modelscopeDemo.dir);
  const cdp = await launchCdpSession({ width: 1366, height: 880, mobile: false });
  try {
    await cdp.navigate(`${staticSrv.url}/index.html`, 900);

    const idleInfo = await cdp.evalJs(`
      return {
        studioVisible: !document.getElementById('pane-studio')?.classList.contains('hidden'),
        nodeCount: document.querySelectorAll('#wf-grid .wf-node').length,
        edgeCount: document.querySelectorAll('#wf-svg path.edge-path').length,
        presetCount: document.querySelectorAll('#wf-presets .preset-btn').length,
        hasHScroll: document.getElementById('wf-canvas').scrollWidth > document.getElementById('wf-canvas').clientWidth + 2,
      };
    `);
    assert.equal(idleInfo.studioVisible, true, '默认首页不是 4 步极简工作台');
    assert.equal(idleInfo.nodeCount, 4, '画布应精简为 4 个步骤卡片');
    assert.equal(idleInfo.edgeCount, 4, 'SVG 应绘制 4 条清晰连线');
    assert.equal(idleInfo.presetCount, 3, '应有 3 个预设按钮');
    assert.equal(idleInfo.hasHScroll, false, '单排 4 卡片不应出现横向滚动条');

    // 切换 preset=audit-only 验证关闭 fix/verify/pack
    await cdp.evalJs(`document.querySelector('.preset-btn[data-preset="audit-only"]').click(); return true;`);
    await new Promise(r => setTimeout(r, 150));
    const auditPresetCheck = await cdp.evalJs(`
      return {
        fixDisabled: document.querySelector('.wf-node[data-node-id="fix"]')?.classList.contains('status-disabled'),
        packDisabled: document.querySelector('.wf-node[data-node-id="pack"]')?.classList.contains('status-disabled'),
      };
    `);
    assert.equal(auditPresetCheck.fixDisabled, true);
    assert.equal(auditPresetCheck.packDisabled, true);

    // 切回 full-self-heal，2x 速运行全流程
    await cdp.evalJs(`
      document.querySelector('.preset-btn[data-preset="full-self-heal"]').click();
      document.getElementById('btn-wf-speed').click();
      document.getElementById('btn-wf-run').click();
      return true;
    `);
    let finished = false;
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 200));
      const doneCheck = await cdp.evalJs(`
        return {
          btnDisabled: document.getElementById('btn-wf-run').disabled,
          packPassed: document.querySelector('.wf-node[data-node-id="pack"]')?.classList.contains('status-passed'),
          traceCount: document.querySelectorAll('#wf-trace .trace-item').length,
        };
      `);
      if (!doneCheck.btnDisabled && doneCheck.packPassed && doneCheck.traceCount >= 6) {
        finished = true;
        break;
      }
    }
    assert.equal(finished, true, '4 步可视化工作流回放未能在预期时间内完成');

    // 点开第 1 步 inspect 检查白话解释是否存在
    await cdp.evalJs(`document.querySelector('.wf-node[data-node-id="inspect"]').click(); return true;`);
    await new Promise(r => setTimeout(r, 150));
    const inspText = await cdp.evalJs(`return document.getElementById('wf-inspector')?.textContent || '';`);
    assert.ok(inspText.includes('为什么需要这一步') && inspText.includes('图片或文件找不到'), `检查器缺少白话解释: ${inspText}`);
    await fs.writeFile(path.join(SCRATCH_SHOTS, 'simple-studio.png'), await cdp.screenshot());

    // 切到右侧「6 项检验白话词典」标签并检查全部 6 项释义
    await cdp.evalJs(`document.querySelector('.sub-tab-btn[data-right-tab="glossary"]').click(); return true;`);
    await new Promise(r => setTimeout(r, 150));
    const glossCount = await cdp.evalJs(`return document.querySelectorAll('#wf-glossary .gloss-card').length;`);
    assert.equal(glossCount, 6, '白话词典卡片应有 6 项');
    await fs.writeFile(path.join(SCRATCH_SHOTS, 'simple-glossary.png'), await cdp.screenshot());

    // 切到对比图页签验证 7 张图片全部加载
    await cdp.evalJs(`document.querySelector('.tab-btn[data-tab="compare"]').click(); return true;`);
    await new Promise(r => setTimeout(r, 350));
    const compareCheck = await cdp.evalJs(`
      const imgs = Array.from(document.querySelectorAll('#pane-compare img'));
      return { count: imgs.length, allOk: imgs.every(im => im.complete && im.naturalWidth > 50) };
    `);
    assert.ok(compareCheck.count >= 7 && compareCheck.allOk, '对比图页面未全部加载完成');
    await fs.writeFile(path.join(SCRATCH_SHOTS, 'simple-compare.png'), await cdp.screenshot());

    // 切到网页直接测代码验证 4 步亮绿
    await cdp.evalJs(`document.querySelector('.tab-btn[data-tab="offline"]').click(); return true;`);
    await new Promise(r => setTimeout(r, 150));
    await cdp.evalJs(`document.getElementById('btn-run-offline').click(); return true;`);
    await new Promise(r => setTimeout(r, 150));
    const offlineCheck = await cdp.evalJs(`
      return {
        doneSteps: document.querySelectorAll('.off-step.done').length,
        report: document.getElementById('off-report')?.textContent || '',
      };
    `);
    assert.equal(offlineCheck.doneSteps, 4);
    assert.ok(offlineCheck.report.includes('私密密钥泄露风险'));

    const tele = cdp.getTelemetry();
    assert.equal(tele.httpErrors.length, 0, `HTTP 错误: ${JSON.stringify(tele.httpErrors)}`);
    assert.equal(tele.exceptions.length, 0, `JS 运行异常: ${JSON.stringify(tele.exceptions)}`);
    console.log('   PASS: 4 步极简画布、白话释义、6 项词典、对比图与离线测代码全部通过');
  } finally {
    await cdp.close();
    await staticSrv.close();
  }

  console.log('6/6 清理临时测试目录...');
  await fs.rm(tmpDir, { recursive: true, force: true });
  console.log('\nALL 6 SIMPLIFIED WORKFLOW TESTS PASSED!');
}

main().catch(err => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
