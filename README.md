# Codex Bridge MCP Server

[![CI](https://github.com/mogeku/codex-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/mogeku/codex-bridge/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

零依赖的 OpenAI Codex CLI 专用 [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) 服务端。采用**短任务直出 + 长任务后台异步 + 持久化执行日志**架构，避免 MCP 宿主单次同步调用超时（如 180 秒限制）。

## 核心特性

- **零外部依赖**：仅使用 Node.js 内置模块，克隆即用，无需 `npm install`。
- **后台异步防超时**：`codex_run_task`、`codex_code_review`、`codex_web_research` 均支持 `wait_seconds`（默认 `120s`，上限 `150s`，传 `0` 立即转后台）。未完成时自动返回 `job_id`，后台任务默认最长运行 30 分钟（可配置至 120 分钟）。
- **持久化执行记录**：每次任务在 `~/.gemini/antigravity/scratch/codex-jobs/<job_id>/` 保存 `meta.json`、`output.md`、`stdout.log`、`stderr.log`，支持服务重启后通过 `codex_get_job` / `codex_list_jobs` 查回历史结果。
- **跨平台 CLI 适配**：支持通过 `CODEX_EXE_PATH` 环境变量指定 WSL/Linux、macOS 或 Windows 下的 Codex CLI 可执行文件路径。

## 环境要求

- **Node.js** >= 18.0.0
- 已安装并登录 **OpenAI Codex CLI**（`codex` / `codex.exe`）

## 快速开始

### 1. 克隆仓库

```bash
git clone https://github.com/mogeku/codex-bridge.git
cd codex-bridge
```

### 2. 配置 MCP 客户端

在你的 MCP 客户端配置文件（如 Antigravity 的 `~/.gemini/config/mcp_config.json`，或其他支持 stdio MCP 的客户端）中添加：

```json
{
  "mcpServers": {
    "codex-bridge": {
      "command": "node",
      "args": ["/path/to/codex-bridge/server.mjs"],
      "env": {
        "CODEX_EXE_PATH": "/home/<user>/.local/bin/codex",
        "CODEX_JOB_TIMEOUT_SECONDS": "1800"
      }
    }
  }
}
```

## 环境变量

参考 [`.env.example`](./.env.example)：

| 变量名 | 必填 | 默认值 | 说明 |
| :--- | :---: | :--- | :--- |
| `CODEX_EXE_PATH` | 建议 | Windows 默认安装路径 | Codex CLI 可执行文件的绝对路径 |
| `CODEX_JOB_TIMEOUT_SECONDS` | 否 | `1800` | 后台任务默认超时秒数（60–7200） |

## 可用工具

| 工具名 | 说明 | 主要参数 |
| :--- | :--- | :--- |
| `codex_run_task` | 执行自主编程、架构设计或通用推理任务 | `prompt` (必填), `model`, `reasoning_effort`, `work_dir`, `sandbox_mode`, `wait_seconds`, `timeout_seconds` |
| `codex_code_review` | 对指定本地目录执行代码审查（只读沙箱） | `target_dir` (必填), `focus`, `model`, `reasoning_effort`, `wait_seconds`, `timeout_seconds` |
| `codex_web_research` | 执行深度网页调研并持久化报告与截图 | `query` (必填), `target_urls`, `output_dir`, `model`, `reasoning_effort`, `wait_seconds`, `timeout_seconds` |
| `codex_get_job` | 查询或长轮询等待后台任务结果 | `job_id` (必填), `wait_seconds` |
| `codex_list_jobs` | 列出近期运行中及已落盘的任务记录 | `limit` |
| `codex_cancel_job` | 终止运行中的后台 Codex 进程树 | `job_id` (必填) |
| `codex_status` | 检查 Codex CLI 可执行状态、版本与活跃任务数 | 无 |

## 本地验证

```bash
# 语法检查
npm run check

# 运行 MCP 协议冒烟测试（无需启动 Codex CLI）
npm test
```

## 项目结构

```text
codex-bridge/
├── .github/workflows/ci.yml   # GitHub Actions CI（Node 18/20/22）
├── tests/smoke.test.mjs       # MCP 协议冒烟测试
├── .env.example               # 环境变量示例
├── .gitignore                 # 忽略规则
├── LICENSE                    # MIT 开源协议
├── package.json               # 包元信息与脚本
├── README.md                  # 项目文档
└── server.mjs                 # MCP 服务端主程序
```

## 安全与隐私提示

- 默认沙箱模式为 `read-only`，仅在明确需要修改代码时再传入 `workspace-write`。
- `codex-jobs/` 与 `codex-research/` 可能包含提示词、代码片段或调研数据，**请勿**提交到公共仓库（已在 `.gitignore` 中排除）。

## 开源协议

[MIT](./LICENSE)
