# LawSearch Desktop · 中国大陆法律法规检索（桌面版）

一款**极致视觉**、**完全离线**的**中国大陆法律法规**阅读器。旨在将 Windows 应用的性能与 macOS 的优雅设计语言相结合，为法律从业者、学生及研究人员提供一个沉浸式的法规查阅环境。

![Platform](https://img.shields.io/badge/platform-Windows-blue)
![Laws](https://img.shields.io/badge/laws-4%2C628-brightgreen)
![Articles](https://img.shields.io/badge/articles-167%2C878-brightgreen)
![AI](https://img.shields.io/badge/AI-Local%20LLM-purple)
![License](https://img.shields.io/badge/code-Apache--2.0-blue)

---

## 🌟 核心特性

### 🎨 极致视觉体验
- **macOS 风格设计**：深度致敬 macOS 的界面美学，采用精致的侧边栏导航与圆角窗口设计。
- **液态玻璃 (Liquid Glass)**：实现实时高斯模糊背景与光线折射效果，使界面在现代感与专业感之间达到平衡。
- **自定义壁纸**：支持用户更换背景，使法律查阅不再枯燥。

### 🤖 本地 AI 法律助手
- **纯本地推理**：集成本地大模型（LLM），无需联网即可进行法律条文的解读与问答。
- **隐私安全**：所有问答过程在本地完成，绝不上传任何用户数据或查询记录。
- **智能检索增强**：结合精准的条文索引，AI 可快速定位具体法条并给出分析建议。

### 📚 工业级离线法律库
- **全量收录**：内置 **4,628 部**现行有效法律法规，约 **17 万条**条文。
- **完整层级**：严格还原「编 $\rightarrow$ 分编 $\rightarrow$ 章 $\rightarrow$ 节 $\rightarrow$ 条」结构，支持高效的章节折叠。
- **秒级检索**：针对海量文本优化的本地索引，实现毫秒级全文响应。

---

## 📦 数据范围

本应用收录的是**中国大陆**（中华人民共和国）的法律、行政法规、司法解释等规范性文件。

| 类别 | 部数 | 备注 |
|---|---:|---|
| **宪法** | 8 | 核心根本法 |
| **法律** | 439 | 全国人大及其常委会制定 |
| **行政法规** | 876 | 国务院制定 |
| **司法解释** | 551 | 最高法/最高检发布 |
| **部门规章** | 2,754 | 各部委发布 |
| **总计** | **4,628** | **完全离线存储** |

> **数据来源**：来源于[国家法律法规数据库](https://flk.npc.gov.cn/)，由开源项目 [LawRefBook/Laws](https://github.com/LawRefBook/Laws) 结构化整理。

---

## 🚀 快速开始

### 安装要求
- **操作系统**：Windows 10 / 11
- **运行环境**：Node.js (运行时) 或直接使用分发包
- **AI 功能**：需安装 [Ollama](https://ollama.com/) 并下载相应模型（详见 `一键安装Ollama.bat`）

### 启动步骤
1. 下载最新 Release 版本。
2. 运行 `启动桌面版.bat` 即可进入应用。
3. 如需启用 AI 功能，请先运行 `一键安装Ollama.bat` 完成环境配置。

---

## 🛠 技术栈
- **Runtime**: Electron / Node.js
- **UI**: HTML5 / CSS3 (Liquid Glass Engine)
- **AI Engine**: Ollama (Local LLM)
- **Data Format**: Structured JSON (Optimized for rapid access)

---

## ⚖️ 开源协议
- **代码**：[Apache-2.0](https://github.com/geydan81-ship-it/LawSearch-Desktop/blob/main/LICENSE)
- **数据**：法律法规为官方文献，不受著作权保护，可自由使用。

---

## ⚠️ 免责声明
本项目仅供**学习、查阅与研究**使用，**不构成法律意见**，不能替代专业法律咨询。在涉及实际法律事务时，请务必以[国家法律法规数据库](https://flk.npc.gov.cn/)的官方文本为准。
