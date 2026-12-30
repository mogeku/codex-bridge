# Codex Bridge MCP Server (v2.1.0 — 后台异步防超时版)

针对本机 OpenAI Codex CLI 的专用 MCP 服务。为彻底解决 Antigravity 宿主单次 MCP 同步调用 3 分钟（180s）上限问题，现已全面升级为**后台异步任务 + 持久化执行日志**架构。

## 核心机制

1. **短任务直出、长任务自动转后台（永不撞 3 分钟超时墙）**：
   - `codex_run_task`、`codex_code_review`、`codex_web_research` 均支持可选参数 `wait_seconds`（默认 `120` 秒，上限 `150` 秒，传 `0` 立即返回）。
   - 若任务在 `wait_seconds` 内完成，直接返回完整结果；若尚未完成，自动返回 `status: running` 与 `job_id`，后台 `codex.exe` 继续跑完（全档位后台超时上限统一放宽至 **30 分钟 / 1800 秒**，并支持按需传入 `timeout_seconds` 最高至 120 分钟）。
2. **配套后台任务管理工具**：
   - `codex_get_job`：按 `job_id` 查询状态与结果（默认长轮询 `30` 秒，上限 `150` 秒；支持服务重启后读取磁盘历史结果）。
   - `codex_list_jobs`：列出当前运行中及近期所有持久化的 Codex 执行记录。
   - `codex_cancel_job`：按 `job_id` 终止运行中的后台 `codex.exe` 进程树。
3. **每次执行自动落盘留痕**：
   - 每次任务都在 `~/.gemini/antigravity/scratch/codex-jobs/<job_id>/` 保存 `meta.json`、`output.md`、`stdout.log`、`stderr.log`，随时可核验 Codex 真实执行记录。

## 文件路径

- **服务源码**：`./server.mjs`
- **全局配置**：`~/.gemini/config/mcp_config.json`
- **任务记录目录**：`~/.gemini/antigravity/scratch/codex-jobs/`
- **调研持久化目录**：`~/.gemini/antigravity/scratch/codex-research/`
