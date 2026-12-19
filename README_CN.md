<p align="center">
<img src="./icons/icon128.png">
</p>

<p align="center">
<a href="https://chromewebstore.google.com/detail/cerebr/kjojanemcpiamhohkcpcddpkbnciojkj">
    <img src="https://img.shields.io/chrome-web-store/v/kjojanemcpiamhohkcpcddpkbnciojkj?color=blue&label=Chrome%20商店&logo=google-chrome&logoColor=white" alt="Chrome Web Store">
</a>
<a href="https://microsoftedge.microsoft.com/addons/detail/cerebr/gafelkdahhgmlccdmpnohckjfkmcdlfe">
    <img src="https://img.shields.io/badge/dynamic/json?label=Edge%20商店&query=%24.version&url=https%3A%2F%2Fmicrosoftedge.microsoft.com%2Faddons%2Fgetproductdetailsbycrxid%2Fgafelkdahhgmlccdmpnohckjfkmcdlfe&logo=microsoft-edge&logoColor=white" alt="Edge Add-on">
</a>
<a href="https://addons.mozilla.org/en-US/firefox/addon/cerebr/">
    <img src="https://img.shields.io/amo/v/cerebr?label=Firefox%20商店&logo=firefox&logoColor=white" alt="Firefox Add-on">
</a>
  <a href="https://t.me/uni_api">
    <img src="https://img.shields.io/badge/Join Telegram Group-blue?&logo=telegram">
  </a>
</p>

[English](./README.md) | [简体中文](./README_CN.md)

# 🧠 Cerebr - 智能 AI 助手

![screenshot](./statics/image.png)

Cerebr 是一款强大的浏览器 AI 助手扩展，现已支持 Chrome、Firefox 和 Edge，专注于提升您的工作效率和学习体验。"Cerebr"源自拉丁语词根，与"大脑"或"脑"相关。这个命名体现了我们的愿景：整合 Claude、OpenAI 等 AI 的强大能力，使 Cerebr 成为您的第二大脑，为您提供深度阅读和理解支持。

在尝试了市面上现有的浏览器 AI 助手后，我们发现它们要么有使用次数限制，要么界面过于花哨。Cerebr 应运而生，专注于提供一个简洁、高效、无干扰的 AI 助手体验。

## ✨ 核心特性

- 🎯 **智能侧边栏** - 通过快捷键(Windows: `Alt+Z` / Mac: `Ctrl+Z`)快速唤出,随时随地与 AI 对话
- 🔄 **多 API 支持** - 支持配置多个 API,灵活切换不同的 AI 助手
- 🔁 **配置同步** - 支持跨浏览器的 API 配置同步，轻松在不同设备间共享设置
- 💻 **多平台支持** - 已上架 Chrome、Firefox 和 Edge 商店，在不同浏览器中提供一致的体验。
- 📝 **全能问答** - 支持网页内容问答、PDF 文档问答、图片问答等多种场景
- 🎨 **优雅渲染** - 完美支持 Markdown 文本渲染、LaTeX 数学公式显示
- ⚡ **实时响应** - 采用流式输出,即时获取 AI 回复
- ⏹️ **灵活控制** - 支持在生成过程中随时停止，发送新消息自动停止当前生成
- 🌓 **主题切换** - 支持浅色/深色主题,呵护您的眼睛
- 🌐 **网页版** - 支持网页版，无需安装，通过任何浏览器访问，支持 vercel、GitHub Pages 和 cloudflare pages 部署

## 🛠️ 技术特性

- 💾 **状态持久化** - 自动保存对话历史、侧边栏状态等
- 🔄 **配置同步** - 支持通过浏览器原生同步API实现跨设备配置共享
- 🔍 **智能提取** - 自动识别并提取网页/PDF 内容
- ⌨️ **快捷操作** - 支持快捷键清空聊天(Windows: `Alt+X` / Mac: `Ctrl+X`)、上下键快速调用历史问题
- 🔒 **安全可靠** - 支持多 API Key 管理,数据本地存储
- 🎭 **兼容性强** - 官方支持 Chrome、Firefox、Edge 等主流浏览器，适配各类网页环境。

## 🎮 使用指南

1. 🔑 **配置 API**
   - 点击设置按钮
   - 填写 API Key 和 Base URL，自动从连接的 `v1/models` 端点获取模型列表
   - 在聊天输入栏搜索、切换模型；也可以在高级设置中指定模型名，已获取列表时支持筛选补全，端点不支持时保持静默，仍可手动填写
   - 支持添加多个 API 配置

2. 💬 **开始对话**
   - 点击扩展图标，或按 Windows 的 `Alt+Z`、Mac 的 `Ctrl+Z` 打开 Cerebr。默认使用悬浮窗，可在「+ → 偏好设置 → 默认打开方式」选择「侧栏」。此设置仅对当前浏览器生效。
   - 输入问题并发送
   - 支持图片上传进行图像问答

3. 📚 **网页/PDF 问答**
   - 开启网页问答开关
   - 自动识别并提取当前页面内容
   - 支持 PDF 文件智能问答
   - Chrome 的 PDF 默认使用页内悬浮窗，打开本地 PDF 时需要为扩展开启「允许访问文件网址」。Firefox 和 Zen 的内置 PDF 阅读器始终使用浏览器侧栏。
   - 新建对话时，Cerebr 读取到 PDF 正文后才会在输入框上方显示附件。读取失败时仍可正常发消息。Firefox 和 Zen 首次使用本地 PDF 时，可通过「+ → 选择本地 PDF」或拖入同名文件附加正文。同一标签页后续的新对话可复用已读取的正文。点击 × 可移除附件。
   - 要使用本地 PDF 划词操作，在「+」菜单中选择 PDF 预览。Zen 和 Firefox 也可按住 Shift 点击扩展图标。按提示选择同一份 PDF，然后在预览中选中文字。

## 💡 使用技巧

- ↔️ **调整侧边栏宽度** - 拖动侧边栏左侧边界可调整宽度；双击边界可重置为默认宽度
- ⌨️ **发送消息** - `Enter` 发送，`Shift+Enter` 换行，`Esc` 取消输入框焦点
- ⬆️⬇️ **历史问题回溯** - 输入框为空时，按 `↑`/`↓` 可循环切换最近的问题；在最新一条时再按 `↓` 可回到空输入框
- 📋 **消息菜单** - 对消息右键（触屏设备长按）可复制/重新生成/删除；`Esc` 关闭菜单
- 🖼️ **图片预览** - 点击图片预览大图；按 `Esc` 或点击遮罩关闭

## 🔧 高级功能

- 📋 **右键复制** - 支持右键直接复制消息文本
- 🔄 **历史记录** - 使用上下方向键快速调用历史问题
- ⏹️ **停止生成** - 在生成消息时右键显示停止按钮，可随时中断生成
- 🖼️ **图片预览** - 点击图片可查看大图
- ⚙️ **自定义配置** - 支持自定义快捷键、主题等设置

## 🚀 网页版部署

1. 你可以一键将 Cerebr 的 Web 版本部署到 Fugue：

[![Deploy to Fugue](https://api.fugue.pro/button.svg?v=a37d3d9)](https://fugue.pro/new/repository?repository-url=https%3A%2F%2Fgithub.com%2Fyym68686%2Fcerebr)

2. 你可以一键将 Cerebr 的 Web 版本部署到 Vercel：

[![使用 Vercel 部署](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fyym68686%2Fcerebr)

3. Cloudflare Pages：连接本仓库，使用 Node.js 24，将**构建命令**设为 `npm run build`，**构建输出目录**设为 `dist`。非 Git 集成构建时需先初始化 `htmd` 子模块。无需服务器或 API 代理。

4. GitHub Pages：Fork 仓库后，在 **Settings → Pages** 中将 Source 设为 **GitHub Actions**。仓库自带工作流会运行测试、Vite 构建并发布 `dist`。相对资源路径支持 `https://<用户名>.github.io/cerebr/` 项目地址。

Vercel 通过 `vercel.json` 使用相同的构建命令与输出目录。发布构建产物，不再直接发布源码目录。API Key 由用户在应用中填写，不应放入 Vite 环境变量。

### Web 版本特点
- 🌐 无需安装，通过任何浏览器访问
- 💻 与 Chrome 扩展版本具有相同的强大功能
- ☁️ 部署自己的实例以获得更好的控制
- 🔒 安全私密的部署方案

## mac 桌面应用

安装 dmg 后，需要执行以下命令：

```bash
sudo xattr -r -d com.apple.quarantine /Applications/Cerebr.app
```

本项目使用 Pake 打包，打包命令如下：

```bash
iconutil -c icns icon.iconset
pake https://xxx/ --name Cerebr --hide-title-bar --icon ./icon.icns
```

https://github.com/tw93/Pake

## 🚀 最新更新

- 🆕 支持图片问答功能
- 🔄 优化网页内容提取算法
- 🐛 修复数学公式渲染问题
- ⚡ 提升整体性能和稳定性

## 📝 开发说明

本项目采用 Chrome Extension Manifest V3 开发,主要技术栈:

- 🎨 React 19 + Vite 7 + CSS
- 📦 Chrome Extension API
- 🔧 PDF.js + MathJax + Marked.js

需要 Node.js 22.12+（CI 使用 24）。本地开发先运行 `npm run build`，然后可以在 Chrome「加载已解压的扩展程序」选择仓库根目录；根目录 manifest 只加载 `dist` 内的编译产物。原来已安装根目录的用户，只需在扩展管理页重新加载 Cerebr，再刷新网页，无需卸载或更换目录。独立分发时构建并打包，安装 `artifacts/chrome` 或 Firefox 对应包。Web 与扩展使用同一套编译后的 React 界面。

Firefox / Zen 在 `about:debugging#/runtime/this-firefox` 点击「临时加载附加组件」，选择根目录 `manifest.json` 即可。选中 `manifest.firefox.json` 也会加载同目录的 `manifest.json`，不会切换清单；根目录清单同时声明 Chrome 的 service worker 与 Firefox 的 background scripts，需要 Chrome / Firefox 121+。打包后的 Firefox 扩展使用专用清单：运行 `npm run package:extension` 后，选择 `artifacts/firefox/manifest.json` 或 `artifacts/cerebr-firefox.zip`。

要消除 Chrome 对 Firefox 专用 `background.scripts` 的警告，请运行 `npm run package:extension`，在 Chrome 加载 `artifacts/chrome`，不要加载仓库根目录；Firefox / Zen 可加载 `artifacts/firefox/manifest.json`。

```bash
git submodule update --init --recursive
npm ci
npm run dev                  # React + Vite development server
npm run check                # tests and production build
npm run preview              # serve the static dist output
npm run package:extension    # artifacts/cerebr.zip and cerebr-firefox.zip
```

## 🤝 贡献指南

欢迎提交 Issue 进行讨论。为减少维护成本，本项目禁止任何 Feature PR（新增/改进功能）；任何功能增加/改进请移步 Issue 讨论。PR 仅接受 Bug 修复类。

提交 Bug 修复 PR 之前,请确保:

- 🔍 已经搜索过相关的 Issue
- ✅ 遵循现有的代码风格
- 📝 提供清晰的描述和复现步骤

## 📄 许可证

本项目采用 GPLv3 许可证

## 桌面应用

Electron 桌面端位于 `desktop/`，与 Web 和扩展共用 React 界面，支持同机浏览器扩展历史双向同步。开发运行 `npm run dev:desktop`，打包运行 `npm run package:desktop`。详见 [桌面开发、配对和数据说明](docs/desktop.md)。
