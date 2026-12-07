import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runAudit } from './auditor.mjs';
import { applyDeterministicFixes, callLlmReflection, createSnapshot, restoreSnapshot } from './fixer.mjs';

export async function runLoop(targetDir, {
  sandbox = true,
  maxRounds = 3,
  workRoot = null,
  llmConfig = null,
} = {}) {
  const srcRoot = resolve(targetDir);
  let workDir = srcRoot;
  let sandboxDir = null;

  if (sandbox) {
    sandboxDir = resolve(workRoot || join(srcRoot, '..', '.gameforge-sandbox', `${Date.now()}`));
    await rm(sandboxDir, { recursive: true, force: true });
    await mkdir(sandboxDir, { recursive: true });
    await cp(srcRoot, sandboxDir, {
      recursive: true,
      filter: p => !/(node_modules|\.git|\.gameforge|artifacts|dist)/i.test(p),
    });
    workDir = sandboxDir;
  }

  const reportRoot = join(workDir, '.gameforge-reports');
  await mkdir(reportRoot, { recursive: true });

  const rounds = [];
  let initialReport = null;
  let finalReport = null;

  for (let round = 1; round <= maxRounds; round++) {
    const auditBefore = await runAudit(workDir, {
      outDir: join(reportRoot, `round-${round}`),
      tag: `round-${round}`,
    });
    if (round === 1) initialReport = auditBefore;
    finalReport = auditBefore;

    if (auditBefore.counts.total === 0) {
      rounds.push({
        round,
        status: 'converged',
        countsBefore: auditBefore.counts,
        countsAfter: auditBefore.counts,
        actions: [],
        reflection: { used: false, mode: 'none', summary: '全部静态与三端真机检测均为 0 缺陷，闭环提前收敛。' },
      });
      break;
    }

    const reflection = await callLlmReflection(auditBefore, llmConfig);
    const plan = await applyDeterministicFixes(workDir, auditBefore, { versionTag: `gf-r${round}` });
    if (plan.changedFiles.length === 0) {
      rounds.push({
        round,
        status: 'no-patch-available',
        countsBefore: auditBefore.counts,
        countsAfter: auditBefore.counts,
        actions: [],
        reflection,
      });
      break;
    }

    const snapDir = join(workDir, '.gameforge-snapshots', `round-${round}`);
    const saved = await createSnapshot(workDir, snapDir, plan.changedFiles.map(f => f.rel));
    await plan.applyWrites();

    const auditAfter = await runAudit(workDir, {
      outDir: join(reportRoot, `round-${round}-after`),
      tag: `round-${round}-after`,
    });

    const improved = auditAfter.counts.total < auditBefore.counts.total
      && auditAfter.counts.critical <= auditBefore.counts.critical;

    const actions = plan.changedFiles.flatMap(f => f.actions.map(a => ({ file: f.rel, detail: a })));

    if (!improved) {
      await restoreSnapshot(workDir, snapDir, saved);
      rounds.push({
        round,
        status: 'rolled-back',
        countsBefore: auditBefore.counts,
        countsAfter: auditAfter.counts,
        actions,
        reflection,
        note: '修复后缺陷未收敛，已触发安全快照自动回滚。',
      });
      break;
    }

    finalReport = auditAfter;
    rounds.push({
      round,
      status: auditAfter.counts.total === 0 ? 'fixed-and-converged' : 'improved',
      countsBefore: auditBefore.counts,
      countsAfter: auditAfter.counts,
      actions,
      reflection,
    });

    if (auditAfter.counts.total === 0) break;
  }

  const converged = finalReport ? (finalReport.counts.total === 0) : false;
  const loopReport = {
    tool: 'gameforge-qa',
    timestamp: new Date().toISOString(),
    sourceDir: srcRoot,
    workDir,
    sandbox,
    converged,
    passed: finalReport ? finalReport.passed : false,
    before: initialReport ? {
      counts: initialReport.counts,
      issues: initialReport.issues,
      viewports: initialReport.viewports,
    } : null,
    after: finalReport ? {
      counts: finalReport.counts,
      issues: finalReport.issues,
      viewports: finalReport.viewports,
    } : null,
    rounds,
  };

  await writeFile(join(reportRoot, 'loop-report.json'), JSON.stringify(loopReport, null, 2), 'utf8');
  await writeFile(join(reportRoot, 'loop-report.md'), renderLoopMarkdown(loopReport), 'utf8');
  return loopReport;
}

function renderLoopMarkdown(rep) {
  const lines = [
    `# GameForge QA 反馈修正闭环报告`,
    ``,
    `- **原始项目**：\`${rep.sourceDir}\``,
    `- **工作目录**：\`${rep.workDir}\` (${rep.sandbox ? '沙盒隔离模式，原目录零修改' : '就地修复模式'})`,
    `- **最终收敛状态**：${rep.converged ? '✅ 全量 0 缺陷收敛' : (rep.passed ? '✅ 0 阻断性缺陷通过' : '⚠️ 尚余待处理缺陷')}`,
    `- **修复前后对比**：Before 总缺陷 **${rep.before?.counts.total ?? 0}** (Critical: ${rep.before?.counts.critical ?? 0}, High: ${rep.before?.counts.high ?? 0}) → After 总缺陷 **${rep.after?.counts.total ?? 0}** (Critical: ${rep.after?.counts.critical ?? 0}, High: ${rep.after?.counts.high ?? 0})`,
    ``,
    `## 各轮执行详情`,
  ];
  for (const r of rep.rounds) {
    lines.push(`### 第 ${r.round} 轮（状态：${r.status}）`);
    lines.push(`- 缺陷变化：${r.countsBefore.total} → ${r.countsAfter.total}`);
    lines.push(`- 反思引擎（${r.reflection.mode}）：${r.reflection.summary}`);
    for (const a of r.actions) lines.push(`- [补丁] \`${a.file}\`：${a.detail}`);
    if (r.note) lines.push(`- **保护机制**：${r.note}`);
    lines.push('');
  }
  return lines.join('\n');
}
