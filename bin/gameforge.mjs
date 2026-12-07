#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runAudit } from '../src/auditor.mjs';
import { runLoop } from '../src/loop.mjs';
import { packRelease } from '../src/packager.mjs';
import { runWorkflow } from '../src/workflow.mjs';

function parseArgs(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { flags[k] = next; i++; }
      else flags[k] = true;
    } else {
      args.push(a);
    }
  }
  return { args, flags };
}

const { args, flags } = parseArgs(process.argv.slice(2));
const cmd = args[0] || 'help';

if (cmd === 'audit') {
  const target = resolve(args[1] || './examples/buggy-arena');
  const rep = await runAudit(target, { outDir: flags.out ? resolve(flags.out) : null });
  console.log(JSON.stringify({ passed: rep.passed, counts: rep.counts, reportDir: rep.reportDir, issues: rep.issues }, null, 2));
  process.exit(rep.passed ? 0 : 2);
} else if (cmd === 'loop') {
  const target = resolve(args[1] || './examples/buggy-arena');
  const sandbox = flags.apply ? false : true;
  const maxRounds = Number(flags['max-rounds'] || 3);
  const res = await runLoop(target, { sandbox, maxRounds });
  console.log(JSON.stringify({
    converged: res.converged,
    passed: res.passed,
    workDir: res.workDir,
    before: res.before?.counts,
    after: res.after?.counts,
    rounds: res.rounds.map(r => ({ round: r.round, status: r.status, actions: r.actions })),
  }, null, 2));
  if (flags.pack && res.passed) {
    const packRes = await packRelease(res.workDir, {
      outDir: flags.out ? resolve(flags.out) : undefined,
      name: flags.name || undefined,
      versionTag: flags.version || 'gf-release',
    });
    console.log('PACKED:', JSON.stringify(packRes, null, 2));
  }
  process.exit(res.passed ? 0 : 2);
} else if (cmd === 'pack') {
  const target = resolve(args[1] || '.');
  const res = await packRelease(target, {
    outDir: flags.out ? resolve(flags.out) : undefined,
    name: flags.name || undefined,
    versionTag: flags.version || 'release-clean',
    title: flags.title || undefined,
    runSmoke: flags['no-smoke'] ? false : true,
  });
  console.log(JSON.stringify(res, null, 2));
} else if (cmd === 'ui') {
  const { startWebServer } = await import('../src/server.mjs');
  const port = Number(flags.port || 4173);
  await startWebServer({ port, openBrowser: !flags['no-open'] });
} else if (cmd === 'workflow') {
  const target = resolve(args[1] || './examples/buggy-arena');
  let customCfg = {};
  if (flags.config) {
    customCfg = JSON.parse(await readFile(resolve(flags.config), 'utf8'));
  }
  const res = await runWorkflow({
    targetDir: target,
    presetId: flags.preset || customCfg.presetId || 'full-self-heal',
    enabledNodes: customCfg.enabledNodes || null,
    sandbox: flags.apply ? false : (customCfg.sandbox ?? true),
    maxRounds: Number(flags['max-rounds'] || customCfg.maxRounds || 3),
    quickStaticOnly: typeof customCfg.quickStaticOnly === 'boolean' ? customCfg.quickStaticOnly : null,
    outDir: flags.out ? resolve(flags.out) : undefined,
    packName: flags.name || undefined,
    versionTag: flags.version || 'gf-wf',
    onEvent: evt => {
      const tagMap = { inspect: '①体检', fix: '②修复', verify: '③复查', pack: '④打包' };
      console.log(`[${tagMap[evt.nodeId] || evt.nodeId}][${evt.status}] ${evt.title}`);
    },
  });
  console.log(JSON.stringify({
    presetId: res.presetId,
    converged: res.converged,
    passed: res.passed,
    workDir: res.workDir,
    before: res.before?.counts,
    after: res.after?.counts,
    traceEvents: res.trace.length,
    pack: res.pack ? {
      shaParityVerified: res.pack.shaParityVerified,
      modelscopeZip: res.pack.modelscope.zip,
      githubZip: res.pack.github.zip,
      smoke: res.pack.smoke,
    } : null,
  }, null, 2));
  process.exit(res.passed ? 0 : 2);
} else if (cmd === 'export-site') {
  const { exportStaticDemoSite } = await import('../src/static_export.mjs');
  const res = await exportStaticDemoSite({
    outRoot: flags.out ? resolve(flags.out) : undefined,
    gameDir: flags.game ? resolve(flags.game) : undefined,
  });
  console.log(JSON.stringify(res, null, 2));
} else {
  console.log(`GameForge QA CLI

用法:
  gameforge workflow <dir> [--preset <id>] [--config <json>]  按可视化编排预设执行完整工作流
  gameforge audit <dir> [--out <dir>]                         对任意 H5 游戏运行静态 + 三端真机浏览器审计
  gameforge loop <dir> [--sandbox|--apply] [--pack]           执行「验收→反思→修复→复测收敛」闭环并可选打包
  gameforge pack <dir> --out <dir> --name <name>              纯净打包魔搭创空间 & GitHub Pages 双平台包并冒烟校验
  gameforge ui [--port 4173]                                  启动本地可视化行为工作流编排台
  gameforge export-site [--out <dir>]                         导出带实测轨迹的纯静态魔搭在线演示包 & GitHub 开源包
`);
}
