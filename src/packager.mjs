import crypto from 'node:crypto';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchCdpSession, startStaticServer, wait } from './cdp.mjs';
import { createZipFromDir, listZipEntries, walkFiles } from './zip.mjs';

const EXCLUDE_PATTERN = /(^|\/)(node_modules|\.git|\.gameforge[^/]*|artifacts|tools|dist|发布|版本备份|报名|开发交接|设计|\.edge-[^/]*|assets\/_bak[^/]*|assets\/_legacy[^/]*)(\/|$)/i;
const EXCLUDE_FILE = /(^|\/)(shot-[^/]*\.png|mobile-.*check.*\.png|crop-[^/]*\.png|.*\.bak[^/]*|.*\.apk|49c45907.*\.png|\.魔塔的空间\.qoder\.site|demo_knife_audio\.html|audio_knife_.*\.wav|lan-qr.*\.png)$/i;

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

export function shouldExcludePack(rel) {
  return EXCLUDE_PATTERN.test(rel) || EXCLUDE_FILE.test(rel);
}

function defaultMsReadme(title) {
  return [
    '---',
    'license: Apache License 2.0',
    'sdk: static',
    'deployspec:',
    '  entry_file: index.html',
    '---',
    '',
    `# ${title}`,
    '',
    '纯静态 HTML5 游戏包，由 **GameForge QA** 自动核验并清洗冗余开发文件后打包。',
    '',
    '- `index.html`：静态入口',
    '- `ms_deploy.json`：魔搭创空间 Static 部署配置',
    '- `LICENSE`：Apache License 2.0',
    '',
    'License: Apache License 2.0',
    '',
  ].join('\n');
}

function defaultGhReadme(title) {
  return [
    `# ${title}`,
    '',
    '纯静态 HTML5 游戏开源发布包，已内置 `.nojekyll` 与 `.gitignore`，可直接部署至 GitHub Pages。',
    '',
    '## 部署到 GitHub Pages',
    '1. 将本包所有文件推送到 GitHub Public 仓库根目录。',
    '2. 在仓库 **Settings → Pages** 中选择 `Deploy from a branch`，分支选 `main`、目录选 `/ (root)` 并保存。',
    '',
  ].join('\n');
}

export async function packRelease(sourceDir, {
  outDir = null,
  name = null,
  versionTag = 'release-clean',
  title = null,
  runSmoke = true,
} = {}) {
  const srcRoot = resolve(sourceDir);
  const pkgName = name || basename(srcRoot) || 'h5-game';
  const releaseTitle = title || pkgName;
  const targetRoot = resolve(outDir || join(srcRoot, '..', '.gameforge-release'));

  const msDir = join(targetRoot, `${pkgName}-魔搭创空间`);
  const ghDir = join(targetRoot, `${pkgName}-GitHub发布包`);
  const msZip = join(targetRoot, `${pkgName}-魔搭创空间.zip`);
  const ghZip = join(targetRoot, `${pkgName}-GitHub发布包.zip`);

  await rm(msDir, { recursive: true, force: true });
  await rm(ghDir, { recursive: true, force: true });
  await mkdir(msDir, { recursive: true });
  await mkdir(ghDir, { recursive: true });

  const cleanFiles = await walkFiles(srcRoot, {
    exclude: (rel) => shouldExcludePack(rel),
  });

  const copiedCore = [];
  for (const f of cleanFiles) {
    if (/^(ms_deploy\.json|\.nojekyll|\.gitignore|README\.md)$/i.test(f.rel)) continue;
    let buf = await readFile(f.full);
    if (f.rel.toLowerCase() === 'index.html') {
      let html = buf.toString('utf8');
      html = html.replace(
        /(<(?:script|link)\b[^>]*\b(?:src|href)=["'])([^"'?:#]+\.(?:js|mjs|css))(\?v=[^"']*)?(["'][^>]*>)/gi,
        `$1$2?v=${versionTag}$4`
      );
      buf = Buffer.from(html, 'utf8');
    }
    for (const dstDir of [msDir, ghDir]) {
      const dst = join(dstDir, f.rel);
      await mkdir(dirname(dst), { recursive: true });
      await writeFile(dst, buf);
    }
    copiedCore.push(f.rel);
  }

  // Ensure LICENSE present
  if (!existsSync(join(msDir, 'LICENSE'))) {
    const licFallback = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'LICENSE');
    if (existsSync(licFallback)) {
      await copyFile(licFallback, join(msDir, 'LICENSE'));
      await copyFile(licFallback, join(ghDir, 'LICENSE'));
    }
  }

  // Platform files
  await writeFile(join(msDir, 'ms_deploy.json'), JSON.stringify({
    $schema: 'https://modelscope.cn/api/v1/studios/deploy_schema.json',
    sdk_type: 'static',
    resource_configuration: 'platform/2v-cpu-16g-mem',
  }, null, 2) + '\n', 'utf8');
  await writeFile(join(msDir, 'README.md'), defaultMsReadme(releaseTitle), 'utf8');

  await writeFile(join(ghDir, '.nojekyll'), '', 'utf8');
  await writeFile(join(ghDir, '.gitignore'), '.DS_Store\nThumbs.db\n*.log\nnode_modules/\n', 'utf8');
  await writeFile(join(ghDir, 'README.md'), defaultGhReadme(releaseTitle), 'utf8');

  // Verify core SHA-256 parity across both packages
  for (const rel of copiedCore) {
    const h1 = sha256(await readFile(join(msDir, rel)));
    const h2 = sha256(await readFile(join(ghDir, rel)));
    if (h1 !== h2) throw new Error(`Core file parity mismatch: ${rel}`);
  }

  const msPack = await createZipFromDir(msDir, msZip);
  const ghPack = await createZipFromDir(ghDir, ghZip);

  // Validate pure forward slash entries via independent pure-Node ZIP parser
  for (const zp of [msZip, ghZip]) {
    const ents = await listZipEntries(zp);
    const bad = ents.filter(e => e.name.includes('\\') || e.name.startsWith('/'));
    if (bad.length) throw new Error(`Invalid ZIP paths in ${zp}: ${bad.map(b => b.name).join(',')}`);
  }

  let smoke = { skipped: true };
  if (runSmoke) {
    const srv = await startStaticServer(msDir);
    const session = await launchCdpSession({ width: 1280, height: 720, mobile: false });
    try {
      await session.navigate(`${srv.url}/index.html`, 650);
      await wait(120);
      const tel = session.getTelemetry();
      const titleRead = await session.evalJs('return document.title;');
      smoke = {
        skipped: false,
        title: titleRead,
        httpErrors: tel.httpErrors.length,
        exceptions: tel.exceptions.length,
        consoleErrors: tel.consoleErrors.length,
        ok: tel.httpErrors.length === 0 && tel.exceptions.length === 0 && tel.consoleErrors.length === 0,
      };
      if (!smoke.ok) {
        throw new Error(`Standalone smoke failed: ${JSON.stringify(tel)}`);
      }
    } finally {
      await session.close();
      await srv.close();
    }
  }

  return {
    sourceDir: srcRoot,
    targetRoot,
    coreFilesCount: copiedCore.length,
    shaParityVerified: true,
    modelscope: { dir: msDir, zip: msZip, entries: msPack.entries, bytes: msPack.bytes },
    github: { dir: ghDir, zip: ghZip, entries: ghPack.entries, bytes: ghPack.bytes },
    smoke,
  };
}
