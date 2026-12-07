import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAudit, runStaticAudit } from './auditor.mjs';
import { applyDeterministicFixes, callLlmReflection, createSnapshot, restoreSnapshot } from './fixer.mjs';
import { packRelease } from './packager.mjs';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const ISSUE_GLOSSARY = {
  MISSING_ASSET_404: {
    code: 'MISSING_ASSET_404',
    title: '图片或文件找不到（破图 / 缺资源）',
    meaning: '网页游戏试图加载某张图片、音频或脚本文件，但文件根本不存在或名字拼错了（HTTP 404）。',
    impact: '玩家打开后会看到裂开的图标框、没声音，甚至因为核心脚本没加载而直接玩不了。',
    howFixed: '自动在你的项目文件夹里对比寻找名字最相近的真实文件，把错掉的引用路径改对。',
  },
  RUNTIME_EXCEPTION: {
    code: 'RUNTIME_EXCEPTION',
    title: '代码运行报错崩溃',
    meaning: '游戏跑起来后，JavaScript 代码里读了未定义的属性或调用了不存在的东西，导致程序中途卡死报错。',
    impact: '游戏逻辑会突然中断，按钮点不动、怪物不动、甚至整页停止运行。',
    howFixed: '定位具体出错的那一行代码，自动加上安全空值保护（如 ?. 和默认值），防止程序崩溃。',
  },
  BLANK_CANVAS: {
    code: 'BLANK_CANVAS',
    title: '游戏画面空白 / 黑屏',
    meaning: '虽然网页打开了，但真正画游戏画面的画布（Canvas）里全是空的或纯色，主循环没有画出一帧画面。',
    impact: '玩家一进来只能看到黑框或白板，完全看不到角色和场景。',
    howFixed: '通常由前两项报错（脚本没加载或主循环崩溃）连带引起；修好代码崩溃或断链后画面即恢复正常。',
  },
  MOBILE_UI_OVERLAP: {
    code: 'MOBILE_UI_OVERLAP',
    title: '手机上按钮重叠或跑出屏幕',
    meaning: '在电脑宽屏看着正常，但换到手机竖屏（390×844）或横屏（844×390）时，两个按钮叠在了一起，或者被挤到屏幕外边。',
    impact: '手机玩家点不到技能按钮，或两个按钮同时触发，极大影响手游操作体验。',
    howFixed: '自动向样式文件末尾注入移动端自适应防挤压 CSS，让画布缩放适配，按钮自动居中并排。',
  },
  SECRET_OR_LOCAL_LEAK: {
    code: 'SECRET_OR_LOCAL_LEAK',
    title: '私密密钥或本机测试网址泄露',
    meaning: '源码里不小心硬编码了 API Key（如 sk- / ms- 开头）或你本机才有的测试网址（如 127.0.0.1 / localhost）。',
    impact: '公开源码后会泄露自己的付费额度，而本机网址发布到魔搭或 GitHub 后所有玩家都会请求失败。',
    howFixed: '自动把写死的密钥改为浏览器本地存储读取，并清掉写死的本机调试地址。',
  },
  UNVERSIONED_ASSETS: {
    code: 'UNVERSIONED_ASSETS',
    title: '缺少版本号导致旧缓存不更新',
    meaning: 'index.html 引用本地 JS/CSS 文件时，后面没有带 ?v=xxx 这样的版本尾巴。',
    impact: '以后你更新游戏新版本后，老玩家浏览器可能还死记住旧版本缓存，导致新玩法或修复不生效。',
    howFixed: '自动为本地引用的样式和脚本补上统一的 ?v=版本号，同时确保每个版本都能正常刷新。',
  },
};

export const WORKFLOW_NODES = [
  {
    id: 'inspect',
    order: 1,
    row: 0,
    col: 0,
    name: '① 游戏全科体检',
    shortName: '全科体检',
    sub: '电脑+手机模拟试玩 + 代码安全检查',
    stage: '第一步 · 检查',
    optional: false,
    icon: '①',
    why: '为什么需要这一步：人眼很难同时盯着电脑横屏、手机竖屏、手机横屏三个尺寸，还要查控制台报错和隐藏密钥。这步会自动打开真实浏览器替你试玩一圈，把所有问题一次性揪出来。',
    desc: '检查代码安全（密钥/缓存版本号），再用真实 Edge/Chrome 模拟电脑和手机打开游戏试玩，排查破图、报错崩溃、黑屏和按钮重叠越界。',
  },
  {
    id: 'fix',
    order: 2,
    row: 0,
    col: 1,
    name: '② 自动修 Bug',
    shortName: '自动修复',
    sub: '先存档备份，再自动修补问题',
    stage: '第二步 · 修复',
    optional: true,
    icon: '②',
    why: '为什么需要这一步：查出问题后不用自己一句句改。系统会先拷贝沙箱副本和文件快照（保证原代码绝对安全），再针对断链、崩溃、手机错位、密钥泄露对症打补丁。',
    desc: '发现问题时，在隔离沙箱中创建安全快照并自动修补断链路径、空值崩溃、手机防重叠样式与凭据保护；若首轮 0 问题则直接跳过。',
  },
  {
    id: 'verify',
    order: 3,
    row: 0,
    col: 2,
    name: '③ 复查确认修好没',
    shortName: '复查验收',
    sub: '重玩一遍核实，修坏自动撤回',
    stage: '第三步 · 验收',
    optional: true,
    icon: '③',
    why: '为什么需要这一步：AI 修完代码不能口头说“应该好了”。必须再拉起浏览器重测一遍，必须看到问题数量实打实下降；万一越修问题越多，立刻用备份快照一键撤回。',
    desc: '对修补后的游戏重跑三端真实浏览器检测；仅当问题数量严格下降才算通过，否则自动触发安全回滚保护。',
  },
  {
    id: 'pack',
    order: 4,
    row: 0,
    col: 3,
    name: '④ 打包上架并试跑',
    shortName: '打包试跑',
    sub: '清理杂文件出双端包并试运行',
    stage: '第四步 · 发布',
    optional: true,
    icon: '④',
    why: '为什么需要这一步：直接打包原文件夹容易把截图、备份、APK 全传上去。这一步自动挑出纯净游戏文件生成魔搭/GitHub 双平台包，最后再单独起个临时网页试跑确认 0 报错。',
    desc: '剔除备份和临时文件，生成带防缓存版本号、中文兼容的魔搭创空间与 GitHub Pages 双平台 ZIP 包，并拉起独立 HTTP 服务冒烟验明 0 报错。',
  },
];

export const WORKFLOW_EDGES = [
  { id: 'e1', from: 'inspect', to: 'fix', kind: 'branch-fix', label: '查出问题 · 去修复' },
  { id: 'e2', from: 'fix', to: 'verify', kind: 'main', label: '' },
  { id: 'e3', from: 'verify', to: 'pack', kind: 'main', label: '' },
  { id: 'e4', from: 'inspect', to: 'pack', kind: 'branch-pass', label: '0 问题 · 直接打包' },
];

export async function loadWorkflowPresets() {
  const raw = await readFile(join(PKG_ROOT, 'workflows', 'presets.json'), 'utf8');
  return JSON.parse(raw);
}

function summarizeIssues(issues) {
  return {
    total: issues.length,
    critical: issues.filter(i => i.severity === 'critical').length,
    high: issues.filter(i => i.severity === 'high').length,
    medium: issues.filter(i => i.severity === 'medium').length,
    low: issues.filter(i => i.severity === 'low').length,
  };
}

function enrichIssues(issues) {
  return (issues || []).map(i => ({
    ...i,
    plain: ISSUE_GLOSSARY[i.code] || {
      code: i.code,
      title: i.code,
      meaning: i.detail || '',
      impact: '可能影响游戏正常加载或交互。',
      howFixed: '建议根据详情定位修正。',
    },
  }));
}

export async function runWorkflow({
  targetDir,
  presetId = 'full-self-heal',
  enabledNodes = null,
  sandbox = true,
  maxRounds = 3,
  quickStaticOnly = null,
  versionTag = 'gf-release',
  packName = null,
  outDir = null,
  workRoot = null,
  llmConfig = null,
  onEvent = null,
} = {}) {
  const presetsDoc = await loadWorkflowPresets();
  const preset = presetsDoc.presets.find(p => p.id === presetId) || presetsDoc.presets[0];
  const rawList = Array.isArray(enabledNodes) && enabledNodes.length ? enabledNodes : preset.enabledNodes;
  const activeSet = new Set(rawList);
  activeSet.add('inspect');
  const isEnabled = id => activeSet.has(id);
  const useQuickStatic = quickStaticOnly !== null ? Boolean(quickStaticOnly) : Boolean(preset.quickStaticOnly);

  const srcRoot = resolve(targetDir || join(PKG_ROOT, 'examples', 'buggy-arena'));
  if (!existsSync(join(srcRoot, 'index.html'))) {
    throw new Error(`找不到游戏入口文件 index.html: ${srcRoot}`);
  }

  const startedAt = Date.now();
  const trace = [];
  let seq = 0;
  const nodeStates = {};
  for (const n of WORKFLOW_NODES) {
    nodeStates[n.id] = {
      id: n.id,
      status: isEnabled(n.id) ? 'pending' : 'disabled',
      summary: isEnabled(n.id) ? '等待开始' : '当前模式已关闭此步骤',
      detail: '',
      metrics: null,
      artifacts: null,
      updatedAtMs: 0,
    };
  }

  function emit(nodeId, status, title, detail = '', extra = {}) {
    seq += 1;
    const elapsedMs = Date.now() - startedAt;
    nodeStates[nodeId] = {
      id: nodeId,
      status,
      summary: title,
      detail,
      metrics: extra.metrics ?? nodeStates[nodeId]?.metrics ?? null,
      artifacts: extra.artifacts ?? nodeStates[nodeId]?.artifacts ?? null,
      updatedAtMs: elapsedMs,
    };
    const evt = {
      seq,
      elapsedMs,
      nodeId,
      status,
      title,
      detail,
      ...extra,
    };
    trace.push(evt);
    if (typeof onEvent === 'function') {
      onEvent(evt);
    }
    return evt;
  }

  // Step 1: inspect (prepare sandbox if fixing + static scan + optional 3-viewport CDP test)
  const useSandbox = Boolean(sandbox && isEnabled('fix'));
  emit('inspect', 'running', useQuickStatic ? '快速扫描代码密钥与版本号' : '正在准备测试环境并启动浏览器模拟试玩', srcRoot);

  let workDir = srcRoot;
  if (useSandbox) {
    const sandboxDir = resolve(workRoot || join(srcRoot, '..', '.gameforge-sandbox', `${Date.now()}`));
    await rm(sandboxDir, { recursive: true, force: true });
    await mkdir(sandboxDir, { recursive: true });
    await cp(srcRoot, sandboxDir, {
      recursive: true,
      filter: p => !/(node_modules|\.git|\.gameforge[^/]*|artifacts|dist)/i.test(p),
    });
    workDir = sandboxDir;
  }
  const reportRoot = join(workDir, '.gameforge-reports');
  await mkdir(reportRoot, { recursive: true });

  let initialAudit = null;
  if (useQuickStatic) {
    const staticRes = await runStaticAudit(workDir);
    const enriched = enrichIssues(staticRes.issues);
    const counts = summarizeIssues(enriched);
    initialAudit = {
      tool: 'gameforge-qa',
      timestamp: new Date().toISOString(),
      targetDir: workDir,
      reportDir: reportRoot,
      scannedFiles: staticRes.scannedFiles,
      counts,
      passed: counts.critical === 0 && counts.high === 0,
      issues: enriched,
      viewports: [],
    };
  } else {
    const rawAudit = await runAudit(workDir, {
      outDir: join(reportRoot, 'round-1'),
      tag: 'round-1',
    });
    initialAudit = { ...rawAudit, issues: enrichIssues(rawAudit.issues) };
  }

  const initC = initialAudit.counts;
  emit(
    'inspect',
    initC.total === 0 ? 'passed' : 'warn',
    initC.total === 0
      ? `体检全部通过！（${useQuickStatic ? `扫了 ${initialAudit.scannedFiles} 个文件` : '电脑 + 手机竖横屏全正常'}，0 个问题）`
      : `查出 ${initC.total} 个问题（严重崩溃/缺图 ${initC.critical} 个，界面/密钥隐患 ${initC.high} 个）`,
    useSandbox
      ? `已在安全沙箱副本检查（原代码未动）：${basename(srcRoot)}`
      : `已按只读方式完成检查：${basename(srcRoot)}`,
    {
      metrics: { counts: initC, scannedFiles: initialAudit.scannedFiles, sandbox: useSandbox },
      artifacts: {
        issues: initialAudit.issues,
        viewports: initialAudit.viewports,
        reportDir: initialAudit.reportDir,
      },
    }
  );

  // Step 2 & 3: fix + verify
  let finalAudit = initialAudit;
  const rounds = [];
  const canFix = initC.total > 0 && isEnabled('fix');

  if (canFix) {
    let curBefore = initialAudit;
    for (let round = 1; round <= maxRounds; round++) {
      emit('fix', 'running', `第 ${round} 轮：先备份快照，正在自动修补 ${curBefore.counts.total} 个问题`, '原代码受快照保护，修完立刻复查');
      const reflection = await callLlmReflection(curBefore, llmConfig);
      const plan = await applyDeterministicFixes(workDir, curBefore, { versionTag: `gf-r${round}` });

      if (plan.changedFiles.length === 0) {
        rounds.push({
          round,
          status: 'no-patch-available',
          countsBefore: curBefore.counts,
          countsAfter: curBefore.counts,
          actions: [],
          reflection,
        });
        emit('fix', 'warn', `第 ${round} 轮暂未找到可自动修补的规则`, reflection.summary, { metrics: { round } });
        if (isEnabled('verify')) emit('verify', 'skipped', '本轮未改代码，跳过复查', '');
        break;
      }

      const snapDir = join(workDir, '.gameforge-snapshots', `round-${round}`);
      const saved = await createSnapshot(workDir, snapDir, plan.changedFiles.map(f => f.rel));
      await plan.applyWrites();
      const actions = plan.changedFiles.flatMap(f => f.actions.map(a => ({ file: f.rel, detail: a })));

      emit(
        'fix',
        'passed',
        `第 ${round} 轮已自动修补 ${actions.length} 处代码（涉及 ${saved.length} 个文件已备份）`,
        actions.map(a => `${a.file}：${a.detail}`).join('；'),
        { metrics: { round, actionsCount: actions.length }, artifacts: { actions, reflection, snapDir } }
      );

      if (!isEnabled('verify')) {
        rounds.push({
          round,
          status: 'patched-unverified',
          countsBefore: curBefore.counts,
          countsAfter: curBefore.counts,
          actions,
          reflection,
        });
        emit('verify', 'skipped', '未开启复查步骤（仅做了修补）', '建议勾选复查步骤以确认修补有效');
        break;
      }

      emit('verify', 'running', `第 ${round} 轮：重开浏览器玩一遍，确认是否修好`, '同时在电脑和手机界面核对');
      const rawAfter = await runAudit(workDir, {
        outDir: join(reportRoot, `round-${round}-after`),
        tag: `round-${round}-after`,
      });
      const auditAfter = { ...rawAfter, issues: enrichIssues(rawAfter.issues) };

      const improved = auditAfter.counts.total < curBefore.counts.total
        && auditAfter.counts.critical <= curBefore.counts.critical;

      if (!improved) {
        await restoreSnapshot(workDir, snapDir, saved);
        rounds.push({
          round,
          status: 'rolled-back',
          countsBefore: curBefore.counts,
          countsAfter: auditAfter.counts,
          actions,
          reflection,
          note: '复查发现问题没有减少，已自动从快照撤回所有修改！',
        });
        emit(
          'verify',
          'failed',
          `第 ${round} 轮发现修完未变好，已用快照一键撤回修改！`,
          `问题变化 ${curBefore.counts.total} → ${auditAfter.counts.total}，已保护原代码`,
          { metrics: { round, rolledBack: true, before: curBefore.counts.total, after: auditAfter.counts.total } }
        );
        break;
      }

      finalAudit = auditAfter;
      rounds.push({
        round,
        status: auditAfter.counts.total === 0 ? 'fixed-and-converged' : 'improved',
        countsBefore: curBefore.counts,
        countsAfter: auditAfter.counts,
        actions,
        reflection,
      });

      emit(
        'verify',
        auditAfter.counts.total === 0 ? 'passed' : 'warn',
        auditAfter.counts.total === 0
          ? `第 ${round} 轮复查全部通过！问题从 ${curBefore.counts.total} 个降到 0 个`
          : `第 ${round} 轮已减少到 ${auditAfter.counts.total} 个问题，继续下一轮`,
        '电脑横屏、手机竖屏、手机横屏均已重测完毕',
        {
          metrics: { round, before: curBefore.counts.total, after: auditAfter.counts.total },
          artifacts: { viewports: auditAfter.viewports, issues: auditAfter.issues },
        }
      );

      if (auditAfter.counts.total === 0) break;
      curBefore = auditAfter;
    }
  } else {
    const whySkip = initC.total === 0
      ? '体检本来就 0 问题，无需改动任何一行代码，直接跳到下一步'
      : '当前模式是只读体检，不自动改代码';
    if (isEnabled('fix')) emit('fix', 'skipped', '无需修代码（直接跳过）', whySkip);
    if (isEnabled('verify')) emit('verify', 'skipped', '无需复查（直接跳过）', whySkip);
  }

  // Step 4: pack (clean dual pack + smoke run)
  let packResult = null;
  if (isEnabled('pack')) {
    emit('pack', 'running', '清理杂文件、打双平台 ZIP 包并起临时服务试跑验证', `版本号 ?v=${versionTag}`);
    packResult = await packRelease(workDir, {
      outDir: outDir || undefined,
      name: packName || undefined,
      versionTag,
      runSmoke: true,
    });
    const smokeOk = Boolean(packResult.smoke?.ok);
    emit(
      'pack',
      smokeOk ? 'passed' : 'failed',
      smokeOk
        ? `双平台打包完成且试跑 0 报错（魔搭 ${packResult.modelscope.entries} 项 / GitHub ${packResult.github.entries} 项）`
        : '打包完成但独立试跑检测到页面报错',
      `已校验两平台游戏核心 ${packResult.coreFilesCount} 个文件 SHA-256 完全一致；试跑网页标题「${packResult.smoke?.title || ''}」HTTP 错=${packResult.smoke?.httpErrors ?? 0}`,
      {
        metrics: {
          coreFilesCount: packResult.coreFilesCount,
          shaParityVerified: packResult.shaParityVerified,
          modelscopeEntries: packResult.modelscope.entries,
          githubEntries: packResult.github.entries,
          smoke: packResult.smoke,
        },
        artifacts: packResult,
      }
    );
  }

  const converged = finalAudit ? finalAudit.counts.total === 0 : false;
  const passed = (finalAudit ? finalAudit.passed : false) && (!packResult || Boolean(packResult.smoke?.ok));

  const workflowReport = {
    tool: 'gameforge-qa',
    presetId: preset.id,
    timestamp: new Date().toISOString(),
    sourceDir: srcRoot,
    workDir,
    sandbox: useSandbox,
    enabledNodes: [...activeSet],
    converged,
    passed,
    nodeStates,
    trace,
    before: initialAudit ? {
      counts: initialAudit.counts,
      issues: initialAudit.issues,
      viewports: initialAudit.viewports,
      scannedFiles: initialAudit.scannedFiles,
    } : null,
    after: finalAudit ? {
      counts: finalAudit.counts,
      issues: finalAudit.issues,
      viewports: finalAudit.viewports,
      scannedFiles: finalAudit.scannedFiles,
    } : null,
    rounds,
    pack: packResult,
  };

  await writeFile(join(reportRoot, 'workflow-report.json'), JSON.stringify(workflowReport, null, 2), 'utf8');
  return workflowReport;
}
