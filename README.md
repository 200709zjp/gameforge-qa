# GameForge QA — 面向 AI 游戏创作者的自动验收、反馈自修复与纯净发布工作流

> **零外部依赖 · 纯 Node.js >= 20 + 本机 Chrome / Edge CDP · Apache-2.0 开源**  
> 专治 AI 写小游戏常见四大顽疾：**改两轮就运行时崩溃白屏、移动端 UI 重叠越界、测试 Key/本地地址泄露、打包上传后 404 或旧缓存不刷新。**

---

## 为什么做这个工具？

用 AI 做游戏原型非常快，但后续迭代与发布极易踩坑：
1. **改出隐蔽异常不自知**：AI 修一个功能常引入未捕获 `TypeError` 或断链路径，人工点击未必全覆盖；
2. **手机端排版崩坏**：桌面 1280×720 看似正常，一上手机 390×844 竖屏就出现按钮重叠或飞出屏幕；
3. **反馈修正不可靠、不收敛**：直接让模型盲改经常越改越乱，缺少“测试反馈 → 快照保护 → 定向修补 → 复测确认收敛（失败回滚）”的闭环；
4. **发布打包容易漏掉平台细节**：魔搭创空间 Static 与 GitHub Pages 对 ZIP 正斜杠根目录、`.nojekyll`、`ms_deploy.json` 及 `?v=` 缓存参数各有坑点。

**GameForge QA** 把以上流程沉淀成了一套**任何 H5 游戏创作者 3 分钟即可复用的开源工具 + Agent Skill + 可视化控制台**。

---

## 核心能力与架构

```text
任意 H5 游戏目录 (含 index.html)
   │
   ├─► 1. Audit（静态规则扫描 + Edge/Chrome CDP 三端 1280×720 / 390×844 / 844×390 真机审计）
   │      • MISSING_ASSET_404      • RUNTIME_EXCEPTION / S.errors
   │      • BLANK_CANVAS           • MOBILE_UI_OVERLAP（控件重叠与越界几何检测）
   │      • SECRET_OR_LOCAL_LEAK   • UNVERSIONED_ASSETS（缺少 ?v= 缓存戳）
   │
   ├─► 2. Loop（沙盒/快照反馈修正闭环）
   │      • 每次修改先存快照 (.gameforge-snapshots/)
   │      • 双轨反思：0 延迟本地确定性自修复器（100% 可复现）+ 可选魔搭 Qwen 云端增强
   │      • 复测未严格减少缺陷或新增 Critical → 自动回滚保护
   │
   └─► 3. Pack（双平台纯净打包 + 独立静态站 0-404 冒烟）
          • 剔除备份/测试图/日志，自动刷新 ?v=，生成纯正斜杠根目录 ZIP
          • 魔搭创空间 Static 包（含 ms_deploy.json）+ GitHub Pages 包（含 .nojekyll）
          • 校验双包核心文件 SHA-256 一致，并用无头浏览器起独立服务二次冒烟验收
```

---

## 3 分钟快速复现

环境要求：**Node.js >= 20** + 本机安装 **Microsoft Edge** 或 **Google Chrome**（可通过环境变量 `GAMEFORGE_BROWSER` 指定浏览器路径），无需安装任何 npm 依赖：

```bash
cd gameforge-qa

# 1. 一键运行内置「故障靶场 (examples/buggy-arena)」自修复闭环 + 纯净打包：
#    自动检出 404/空值崩溃/竖屏按钮重叠/硬编码Key/缺缓存戳 5 类问题 → 自动修补 → 复测归 0 → 打包冒烟
npm run demo

# 2. 运行全套自动化验证测试（ZIP规范 + 靶场收敛 + 实机游戏审计 + 静包导出验证）
npm test

# 3. 启动本地实时 Web 工坊控制台
npm start

# 4. 审计你自己的任意 H5 游戏目录
node ./bin/gameforge.mjs audit /path/to/your-game
node ./bin/gameforge.mjs loop /path/to/your-game --sandbox --pack
```

---

## 对接通用 Agent Skill

将 [`skills/gameforge-qa/SKILL.md`](./skills/gameforge-qa/SKILL.md) 复制到你的 AI 编码助手（Antigravity / Claude Code / Cursor / Codex）技能目录后，Agent 在开发或重构 H5 游戏时会自动遵循 `audit → loop → pack` 工作流验证闭环，告别盲目盲改。

---

## 开源协议

基于 [Apache License 2.0](./LICENSE) 开源，欢迎所有独立游戏与 AI 创作社区开发者自由使用与二次扩展。
