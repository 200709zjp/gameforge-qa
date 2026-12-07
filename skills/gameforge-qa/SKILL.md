---
name: gameforge-qa
description: 当开发、修改或即将发布任意 HTML5 网页游戏时激活。使用 GameForge QA 执行零侵入三端真机验收（404资源/运行时异常/空白画布/移动端控件重叠/凭据泄露）、可控快照反馈自修复收敛循环，并生成魔搭创空间与 GitHub Pages 双平台纯净发布包。
---

# GameForge QA — H5 游戏自动验收与反馈自修复工作流

本技能将「先盲改后靠肉眼测」升级为可靠的 **`Audit → Reflect & Patch → Verify → Pack`** 闭环。

## 何时调用
1. AI 新增/重构了游戏玩法、特效、UI 或音频资源，需要立刻确认无 404 与运行时报错；
2. 需要验证桌面横屏、手机竖屏、手机横屏三端 UI 是否重叠或越界；
3. 需要清理临时文件并一键产出魔搭创空间 Static 与 GitHub Pages 双平台发布包。

## 标准工作流

### 1. 运行三端真机与静态体检
```bash
node <path-to-gameforge-qa>/bin/gameforge.mjs audit <your-game-dir>
```
检查产出的 `report.json` 与 `desktop.png` / `mobile-portrait.png` / `mobile-landscape.png`。

### 2. 运行沙盒/就地反馈自修复收敛循环
```bash
# 先在沙盒副本试跑收敛（不污染原目录）：
node <path-to-gameforge-qa>/bin/gameforge.mjs loop <your-game-dir> --sandbox --pack

# 确认收敛报告 loop-report.md 后就地应用并保留快照：
node <path-to-gameforge-qa>/bin/gameforge.mjs loop <your-game-dir> --apply
```
> 若某轮修改未能严格减少缺陷数，调度器会自动依据 `.gameforge-snapshots/` 还原文件并中止。

### 3. 一键纯净打包与独立静态站冒烟
```bash
node <path-to-gameforge-qa>/bin/gameforge.mjs pack <your-game-dir> --out <release-dir> --name my-game
```
自动完成垃圾目录剔除、脚本 `?v=` 缓存更新、纯正斜杠根目录 ZIP 生成，并直接对成品目录执行独立静态站 0-404 / 0-异常 CDP 冒烟校验。
