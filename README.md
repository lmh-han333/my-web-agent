# My Web Agent (基于 DSH 思想的智能调研 Agent)

本项目是一个基于 TypeScript、Node.js 和 DeepSeek API 开发的最小化 Web 调研 Agent。

## 🌟 核心特性
- **多 Backend 融合**：支持 DeepSeek 官方 Search 与 Bing 爬虫无缝切换，具备 Fallback（故障转移）和 Parallel（并发合并）策略。
- **DSH 风格插件化**：复刻 DeepSeek Harness (Cordis) 核心思想，使用 `PresetContainer` 实现依赖注入（`inject`）和插件按需加载。
- **流式 TUI 体验**：基于 `@inquirer/core` 构建命令行聊天界面，支持打字机效果、Markdown 实时渲染及工具执行状态提示。
- **Agent 闭环**：大模型自主判断是否调用 `web_search` 和 `web_fetch`，并读取网页内容进行多跳推理。

## 🚀 快速开始
1. 安装依赖：`npm install`
2. 配置环境变量：在根目录创建 `.env` 并写入 `DEEPSEEK_API_KEY=你的Key`
3. 运行项目：`npm run dev`

> 提示：终端中使用 `/exit` 退出聊天。
