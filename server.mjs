import { spawn } from 'node:child_process';
import * as readline from 'node:readline';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

const CODEX_EXE_PATH = process.env.CODEX_EXE_PATH || path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const DEFAULT_RESEARCH_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'scratch', 'codex-research');
const DEFAULT_JOBS_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'scratch', 'codex-jobs');
const MAX_INLINE_OUTPUT_CHARS = 24000;
const MAX_MEMORY_LOG_CHARS = 65536;
const DEFAULT_INITIAL_WAIT_SECONDS = 120;
const DEFAULT_POLL_WAIT_SECONDS = 30;
const MAX_WAIT_SECONDS = 150; // 严格低于宿主 180 秒同步调用上限，留 30 秒缓冲
const DEFAULT_JOB_TIMEOUT_MS = (Number(process.env.CODEX_JOB_TIMEOUT_SECONDS) || 1800) * 1000; // 后台任务统一默认放宽至 30 分钟（1800 秒）
const MIN_JOB_TIMEOUT_MS = 60 * 1000;
const MAX_JOB_TIMEOUT_MS = 120 * 60 * 1000; // 手动指定时最高允许 120 分钟

fs.mkdirSync(DEFAULT_JOBS_DIR, { recursive: true });

/** 内存中的活跃/近期任务表：jobId -> runtime job state */
const jobs = new Map();

function getTimeoutMs(_effort, baseMs = DEFAULT_JOB_TIMEOUT_MS, customTimeoutSec = undefined) {
  if (customTimeoutSec !== undefined && customTimeoutSec !== null && customTimeoutSec !== '') {
    const sec = Number(customTimeoutSec);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.max(MIN_JOB_TIMEOUT_MS, Math.min(MAX_JOB_TIMEOUT_MS, Math.round(sec * 1000)));
    }
  }
  return Math.max(baseMs, DEFAULT_JOB_TIMEOUT_MS);
}

function clampWaitSeconds(raw, fallbackSec) {
  if (raw === undefined || raw === null || raw === '') return fallbackSec;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallbackSec;
  return Math.max(0, Math.min(MAX_WAIT_SECONDS, Math.floor(n)));
}

function formatRunId() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const datePart = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const randPart = Math.random().toString(36).slice(2, 6);
  return `${datePart}_${timePart}_${randPart}`;
}

function listFilesRecursive(dir, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listFilesRecursive(fullPath, results);
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

function appendTail(current, chunk) {
  const combined = current + chunk;
  if (combined.length <= MAX_MEMORY_LOG_CHARS) return combined;
  return combined.slice(-MAX_MEMORY_LOG_CHARS);
}

function killProcessTree(proc) {
  if (!proc || proc.killed) return;
  try {
    if (process.platform === 'win32' && proc.pid) {
      const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.on('error', () => {
        try {
          proc.kill('SIGTERM');
        } catch {
          // 忽略
        }
      });
    } else {
      proc.kill('SIGTERM');
    }
  } catch {
    // 忽略
  }
}

function writeJobMeta(jobDir, meta) {
  try {
    fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf-8');
  } catch {
    // 忽略元数据写入失败
  }
}

function readDiskJobMeta(jobId) {
  if (!/^[a-zA-Z0-9_-]+$/.test(jobId)) return null;
  const metaPath = path.join(DEFAULT_JOBS_DIR, jobId, 'meta.json');
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
  } catch {
    return null;
  }
}

function formatFailureResult(label, result, outputText, extraLines = []) {
  const parts = [`${label} (Exit Code: ${result.code ?? 'N/A'})`];
  const errDetail = [result.error, result.stderr?.trim()].filter(Boolean).join('\n');
  if (errDetail) {
    parts.push(`【错误输出】\n${errDetail}`);
  }
  const partialOutput = outputText?.trim();
  if (partialOutput && partialOutput !== errDetail) {
    parts.push(`【部分输出】\n${partialOutput}`);
  }
  if (!errDetail && !partialOutput) {
    parts.push('未知错误');
  }
  if (extraLines.length > 0) {
    parts.push(extraLines.join('\n'));
  }
  return {
    content: [{ type: 'text', text: parts.join('\n\n') }],
    isError: true
  };
}

function formatInlineBody(outputText, outputFile) {
  let bodyText = outputText || '任务已完成，但未捕获到文本输出内容。';
  if (bodyText.length > MAX_INLINE_OUTPUT_CHARS) {
    const head = bodyText.slice(0, 16000);
    const tail = bodyText.slice(-4000);
    bodyText = `${head}\n\n...（中间内容较长已折叠，共 ${bodyText.length} 字符，完整版已持久化保存至 ${outputFile}）...\n\n${tail}`;
  }
  return bodyText;
}

const TOOLS = [
  {
    name: 'codex_run_task',
    description: '使用本机 OpenAI Codex CLI 执行自主编程、架构设计或通用推理任务。支持后台异步防超时：默认等待最多 120 秒，若未完成自动转入后台并返回 job_id（配合 codex_get_job 查询结果），绝不触发宿主 3 分钟超时。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: '下发给 Codex 的完整任务描述、提示词或代码需求。'
        },
        model: {
          type: 'string',
          description: '可选，指定执行的模型名称（如 "gpt-6.3-astra", "gpt-6.2-sol"；默认 "gpt-6.2-sol"）。'
        },
        reasoning_effort: {
          type: 'string',
          enum: REASONING_EFFORTS,
          description: '可选，模型的思考推理档位：low（轻）、medium（中）、high（高）、xhigh（极高）、max、ultra（Ultra 最高档）。默认值为 "medium"。'
        },
        work_dir: {
          type: 'string',
          description: '可选，指定任务运行的工作目录路径（绝对路径）。如果不填则使用当前工作区。'
        },
        sandbox_mode: {
          type: 'string',
          enum: ['read-only', 'workspace-write'],
          description: '可选，沙箱安全策略。默认使用 read-only（只读安全保护）。'
        },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description: `可选，本次调用最多同步等待的秒数（默认 ${DEFAULT_INITIAL_WAIT_SECONDS}，上限 ${MAX_WAIT_SECONDS}；传 0 表示立即转后台返回 job_id）。超时未结束会自动返回 job_id 供 codex_get_job 续查（后台默认运行上限 30 分钟）。`
        },
        timeout_seconds: {
          type: 'integer',
          minimum: 60,
          maximum: 7200,
          description: '可选，后台任务总超时秒数（默认 1800 秒即 30 分钟，最高可设 7200 秒即 120 分钟）。'
        }
      },
      required: ['prompt']
    }
  },
  {
    name: 'codex_web_research',
    description: '调用本机 Codex CLI，通过 playwright_research 执行深度网页搜索与调研，并持久化保存完整报告与截图。支持后台异步防超时（默认先等 120 秒，未完成自动返回 job_id）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '需要调研的技术主题、问题或检索需求。'
        },
        target_urls: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，需要重点阅读、分析或抓取内容的网页 URL 列表。'
        },
        output_dir: {
          type: 'string',
          description: '可选，截图与完整长结果的持久化保存根目录（绝对路径）。不填时自动保存到默认持久化目录（~/.gemini/antigravity/scratch/codex-research）。'
        },
        model: {
          type: 'string',
          description: '可选，用于调研的模型名称（默认 "gpt-6.2-sol"）。'
        },
        reasoning_effort: {
          type: 'string',
          enum: REASONING_EFFORTS,
          description: '思考推理档位：low（轻）、medium（中）、high（高）、xhigh（极高）、max、ultra（Ultra 最高档）。默认为 "medium"。'
        },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description: `可选，本次调用最多同步等待的秒数（默认 ${DEFAULT_INITIAL_WAIT_SECONDS}，上限 ${MAX_WAIT_SECONDS}；传 0 立即转后台返回 job_id，后台默认运行上限 30 分钟）。`
        },
        timeout_seconds: {
          type: 'integer',
          minimum: 60,
          maximum: 7200,
          description: '可选，后台任务总超时秒数（默认 1800 秒即 30 分钟，最高可设 7200 秒）。'
        }
      },
      required: ['query']
    }
  },
  {
    name: 'codex_code_review',
    description: '调用本机 Codex 针对指定本地代码目录执行代码审查（Code Review）。支持后台异步防超时（默认先等 120 秒，未完成自动返回 job_id 供 codex_get_job 获取完整报告）。',
    inputSchema: {
      type: 'object',
      properties: {
        target_dir: {
          type: 'string',
          description: '待审查的代码库或目录路径（绝对路径）。'
        },
        focus: {
          type: 'string',
          description: '可选，特别关注的维度（例如："安全漏洞与输入验证", "并发控制与性能瓶颈", "架构规范与重构建议"）。'
        },
        model: {
          type: 'string',
          description: '可选，执行代码审查的模型名称（默认 "gpt-6.2-sol"）。'
        },
        reasoning_effort: {
          type: 'string',
          enum: REASONING_EFFORTS,
          description: '思考推理档位：low（轻）、medium（中）、high（高）、xhigh（极高）、max、ultra（Ultra 最高档）。默认为 "medium"。'
        },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description: `可选，本次调用最多同步等待的秒数（默认 ${DEFAULT_INITIAL_WAIT_SECONDS}，上限 ${MAX_WAIT_SECONDS}；传 0 立即转后台返回 job_id，后台默认运行上限 30 分钟）。`
        },
        timeout_seconds: {
          type: 'integer',
          minimum: 60,
          maximum: 7200,
          description: '可选，后台任务总超时秒数（默认 1800 秒即 30 分钟，最高可设 7200 秒）。'
        }
      },
      required: ['target_dir']
    }
  },
  {
    name: 'codex_get_job',
    description: '查询后台运行的 Codex 任务状态与完整输出；支持在指定秒数内长轮询等待完成（默认 30 秒，上限 150 秒），服务重启后仍可读取已落盘的历史任务结果。',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: '由 codex_run_task / codex_code_review / codex_web_research 返回的 job_id。'
        },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description: `可选，若任务仍在运行，最多等待的秒数（默认 ${DEFAULT_POLL_WAIT_SECONDS}，上限 ${MAX_WAIT_SECONDS}；传 0 立即返回当前快照）。`
        }
      },
      required: ['job_id']
    }
  },
  {
    name: 'codex_list_jobs',
    description: '列出当前运行中及近期持久化的 Codex 执行记录（含 job_id、状态、模型、档位、耗时与落盘结果文件路径）。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: '可选，最多返回的记录条数（默认 15）。'
        }
      }
    }
  },
  {
    name: 'codex_cancel_job',
    description: '取消并终止指定 job_id 正在后台运行的 Codex 进程树。',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: '要终止的运行中任务 job_id。'
        }
      },
      required: ['job_id']
    }
  },
  {
    name: 'codex_status',
    description: '检查本机 Codex CLI 的可执行状态、当前版本、活跃后台任务数及持久化目录。',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  }
];

function executeCodexCommandSync(args, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';

    const proc = spawn(CODEX_EXE_PATH, args, {
      windowsHide: true,
      env: { ...process.env }
    });
    proc.stdin.end();

    const timer = setTimeout(() => {
      killProcessTree(proc);
      resolve({
        success: false,
        error: `Codex 命令执行超时（超过 ${timeoutMs / 1000} 秒）。`,
        stdout,
        stderr
      });
    }, timeoutMs);

    proc.stdout.on('data', (data) => {
      stdout += data.toString('utf-8');
    });
    proc.stderr.on('data', (data) => {
      stderr += data.toString('utf-8');
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ success: code === 0, code, stdout, stderr });
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      resolve({ success: false, error: `启动 Codex 进程失败: ${err.message}`, stdout, stderr });
    });
  });
}

function startCodexJob(config) {
  const {
    toolName,
    model,
    effort,
    workDir,
    cliArgs,
    timeoutMs,
    outputFile,
    researchDir = null,
    screenshotsDir = null,
    failureLabel = 'Codex 任务执行失败'
  } = config;

  const jobId = `job_${formatRunId()}`;
  const jobDir = path.join(DEFAULT_JOBS_DIR, jobId);
  fs.mkdirSync(jobDir, { recursive: true });

  const resolvedOutputFile = outputFile || path.join(jobDir, 'output.md');
  const stdoutLogPath = path.join(jobDir, 'stdout.log');
  const stderrLogPath = path.join(jobDir, 'stderr.log');
  const stdoutStream = fs.createWriteStream(stdoutLogPath, { flags: 'a' });
  const stderrStream = fs.createWriteStream(stderrLogPath, { flags: 'a' });

  const startedAtMs = Date.now();
  const meta = {
    jobId,
    toolName,
    model,
    effort,
    workDir: workDir || process.cwd(),
    status: 'running',
    pid: null,
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: null,
    durationSec: null,
    exitCode: null,
    error: null,
    timeoutSec: Math.round(timeoutMs / 1000),
    jobDir,
    outputFile: resolvedOutputFile,
    stdoutLogPath,
    stderrLogPath,
    researchDir,
    screenshotsDir,
    failureLabel
  };

  let resolveDone;
  const donePromise = new Promise((r) => {
    resolveDone = r;
  });

  const job = {
    meta,
    stdoutTail: '',
    stderrTail: '',
    proc: null,
    timer: null,
    settled: false,
    donePromise
  };

  const finalCliArgs = cliArgs.map((arg) => (arg === '__OUTPUT_FILE__' ? resolvedOutputFile : arg));

  const proc = spawn(CODEX_EXE_PATH, finalCliArgs, {
    windowsHide: true,
    env: { ...process.env }
  });
  job.proc = proc;
  meta.pid = proc.pid ?? null;
  writeJobMeta(jobDir, meta);

  // 立即关闭 stdin，防止 Codex 挂起等待标准输入
  proc.stdin.end();

  const finalize = (status, code, errorMsg) => {
    if (job.settled) return;
    job.settled = true;
    if (job.timer) clearTimeout(job.timer);

    stdoutStream.end();
    stderrStream.end();

    const finishedAtMs = Date.now();
    meta.status = status;
    meta.exitCode = code ?? null;
    meta.error = errorMsg ?? null;
    meta.finishedAt = new Date(finishedAtMs).toISOString();
    meta.durationSec = Math.max(0, Math.round((finishedAtMs - startedAtMs) / 1000));

    // 如果 -o 文件未生成但有 stdout，则自动落盘到 outputFile，确保所有记录统一可查
    if (!fs.existsSync(resolvedOutputFile) && job.stdoutTail.trim()) {
      try {
        const fullStdout = fs.existsSync(stdoutLogPath)
          ? fs.readFileSync(stdoutLogPath, 'utf-8')
          : job.stdoutTail;
        fs.writeFileSync(resolvedOutputFile, fullStdout, 'utf-8');
      } catch {
        // 忽略落盘异常
      }
    }

    writeJobMeta(jobDir, meta);
    resolveDone(job);
  };

  job.timer = setTimeout(() => {
    killProcessTree(proc);
    finalize('timeout', null, `Codex 后台任务执行超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`);
  }, timeoutMs);

  proc.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf-8');
    job.stdoutTail = appendTail(job.stdoutTail, text);
    stdoutStream.write(text);
  });

  proc.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf-8');
    job.stderrTail = appendTail(job.stderrTail, text);
    stderrStream.write(text);
  });

  proc.on('close', (code) => {
    if (meta.status === 'cancelled') {
      finalize('cancelled', code, '任务已被用户手动取消');
      return;
    }
    finalize(code === 0 ? 'completed' : 'failed', code, null);
  });

  proc.on('error', (err) => {
    finalize('failed', null, `启动 Codex 进程失败: ${err.message}`);
  });

  jobs.set(jobId, job);
  return job;
}

async function waitForJob(job, waitSeconds) {
  if (job.settled || waitSeconds <= 0) return;
  await Promise.race([
    job.donePromise,
    new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000))
  ]);
}

function buildRunningResponse(meta, stderrTail = '', stdoutTail = '') {
  const elapsedSec = Math.max(
    0,
    Math.round((Date.now() - Date.parse(meta.startedAt)) / 1000)
  );
  const recentLog = (stderrTail || stdoutTail).trim().slice(-800);
  const lines = [
    '【Codex 后台任务运行中】',
    `- job_id: ${meta.jobId}`,
    `- 状态: running（已运行 ${elapsedSec} 秒，后台上限 ${meta.timeoutSec} 秒）`,
    `- 工具 / 模型 / 档位: ${meta.toolName} / ${meta.model} / ${meta.effort}`,
    `- 工作目录: ${meta.workDir}`,
    `- 结果落盘路径: ${meta.outputFile}`,
    `- 日志目录: ${meta.jobDir}`,
    '',
    `请稍后调用 \`codex_get_job\`（传入 \`job_id: "${meta.jobId}"\`）继续等待或获取最终结果；如需终止请调用 \`codex_cancel_job\`。`
  ];
  if (recentLog) {
    lines.push('', '【最近进度日志片段】', recentLog);
  }
  return {
    content: [{ type: 'text', text: lines.join('\n') }]
  };
}

function buildFinishedResponse(meta, stderrTail = '') {
  let outputText = '';
  if (meta.outputFile && fs.existsSync(meta.outputFile)) {
    try {
      outputText = fs.readFileSync(meta.outputFile, 'utf-8');
    } catch {
      // 忽略读取异常
    }
  }
  if (!outputText && meta.stdoutLogPath && fs.existsSync(meta.stdoutLogPath)) {
    try {
      outputText = fs.readFileSync(meta.stdoutLogPath, 'utf-8');
    } catch {
      // 忽略
    }
  }

  let stderrText = stderrTail;
  if (!stderrText && meta.stderrLogPath && fs.existsSync(meta.stderrLogPath)) {
    try {
      stderrText = fs.readFileSync(meta.stderrLogPath, 'utf-8').slice(-4000);
    } catch {
      // 忽略
    }
  }

  if (meta.status !== 'completed') {
    const extra = [
      `job_id: ${meta.jobId}`,
      `状态: ${meta.status}`,
      `耗时: ${meta.durationSec ?? 0} 秒`,
      `持久化目录: ${meta.researchDir || meta.jobDir}`
    ];
    return formatFailureResult(
      meta.failureLabel || 'Codex 任务执行失败',
      { code: meta.exitCode, error: meta.error, stderr: stderrText },
      outputText,
      extra
    );
  }

  const headerLines = [
    `【Codex 执行完成 · ${meta.jobId}】`,
    `- 工具 / 模型 / 档位: ${meta.toolName} / ${meta.model} / ${meta.effort}`,
    `- 耗时: ${meta.durationSec ?? 0} 秒`,
    `- 结果文件: ${meta.outputFile}`
  ];

  if (meta.researchDir) {
    headerLines.push(`- 调研目录: ${meta.researchDir}`);
    const savedFiles = listFilesRecursive(meta.researchDir).filter(
      (f) => path.resolve(f) !== path.resolve(meta.outputFile)
    );
    if (savedFiles.length > 0) {
      headerLines.push('- 截图与附加文件:');
      for (const fp of savedFiles) headerLines.push(`  - ${fp}`);
    } else if (meta.screenshotsDir) {
      headerLines.push(`- 截图目录: ${meta.screenshotsDir}（本次未生成额外截图或附件）`);
    }
  }

  const bodyText = formatInlineBody(outputText, meta.outputFile);
  return {
    content: [{ type: 'text', text: `${headerLines.join('\n')}\n\n---\n\n${bodyText}` }]
  };
}

async function handleToolCall(name, args) {
  if (name === 'codex_status') {
    const res = await executeCodexCommandSync(['--version'], 10000);
    if (!res.success) {
      return {
        content: [{ type: 'text', text: `Codex 状态异常:\n${res.error || res.stderr}` }],
        isError: true
      };
    }
    const activeCount = [...jobs.values()].filter((j) => !j.settled).length;
    return {
      content: [
        {
          type: 'text',
          text: [
            'Codex CLI 运行正常（异步后台模式 v2.1.0）！',
            `版本信息: ${res.stdout.trim()}`,
            `CLI 路径: ${CODEX_EXE_PATH}`,
            `支持推理档位: ${REASONING_EFFORTS.join(', ')}`,
            `后台任务超时上限: ${Math.round(DEFAULT_JOB_TIMEOUT_MS / 60000)} 分钟（${Math.round(DEFAULT_JOB_TIMEOUT_MS / 1000)} 秒）`,
            `当前后台运行任务数: ${activeCount}`,
            `任务日志持久化目录: ${DEFAULT_JOBS_DIR}`,
            `默认调研持久化目录: ${DEFAULT_RESEARCH_DIR}`
          ].join('\n')
        }
      ]
    };
  }

  if (name === 'codex_run_task') {
    if (!args.prompt || typeof args.prompt !== 'string') {
      return { content: [{ type: 'text', text: '缺少必填参数 prompt' }], isError: true };
    }
    const model = args.model || 'gpt-6.2-sol';
    const effort = args.reasoning_effort || 'medium';
    const timeoutMs = getTimeoutMs(effort, DEFAULT_JOB_TIMEOUT_MS, args.timeout_seconds);
    const waitSeconds = clampWaitSeconds(args.wait_seconds, DEFAULT_INITIAL_WAIT_SECONDS);

    const cliArgs = [
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '-m', model,
      '-c', `model_reasoning_effort="${effort}"`,
      '-o', '__OUTPUT_FILE__',
      '-s', args.sandbox_mode || 'read-only'
    ];
    if (args.work_dir) {
      cliArgs.push('-C', args.work_dir);
    }
    cliArgs.push(args.prompt);

    const job = startCodexJob({
      toolName: 'codex_run_task',
      model,
      effort,
      workDir: args.work_dir,
      cliArgs,
      timeoutMs,
      failureLabel: 'Codex 任务执行失败'
    });

    await waitForJob(job, waitSeconds);
    return job.settled
      ? buildFinishedResponse(job.meta, job.stderrTail)
      : buildRunningResponse(job.meta, job.stderrTail, job.stdoutTail);
  }

  if (name === 'codex_web_research') {
    if (!args.query || typeof args.query !== 'string') {
      return { content: [{ type: 'text', text: '缺少必填参数 query' }], isError: true };
    }
    const baseDir = args.output_dir ? path.resolve(args.output_dir) : DEFAULT_RESEARCH_DIR;
    const runDir = path.join(baseDir, `research_${formatRunId()}`);
    const screenshotsDir = path.join(runDir, 'screenshots');
    const reportFile = path.join(runDir, 'report.md');
    fs.mkdirSync(screenshotsDir, { recursive: true });

    const model = args.model || 'gpt-6.2-sol';
    const effort = args.reasoning_effort || 'medium';
    const timeoutMs = getTimeoutMs(effort, DEFAULT_JOB_TIMEOUT_MS, args.timeout_seconds);
    const waitSeconds = clampWaitSeconds(args.wait_seconds, DEFAULT_INITIAL_WAIT_SECONDS);

    const cliArgs = [
      'exec',
      '--approve-for-me',
      '--skip-git-repo-check',
      '--ephemeral',
      '-m', model,
      '-c', `model_reasoning_effort="${effort}"`,
      '-c', 'plugins."computer-use@openai-bundled".enabled=false',
      '-c', 'plugins."unified-computer-use@openai-bundled".enabled=false',
      '-C', runDir,
      '-o', '__OUTPUT_FILE__'
    ];

    let fullPrompt = [
      '只使用 playwright_research 的 research_site 工具完成本次网页调研任务。',
      '',
      '【调研任务】',
      args.query,
      '',
      '【输出与持久化要求】',
      '- 基于页面中实际看到的内容结构化整理调研结论，每条发现尽量附带实际看到的笔记/文章标题与原始 URL 链接。',
      '- 如果目标网站需要登录、扫码或遇到风控阻断，请明确说明具体卡在哪一步。',
      `- 如保存了截图或附加原始数据，请存入目录：${screenshotsDir} 或 ${runDir}，并在最终报告中列出路径。`
    ].join('\n');

    if (Array.isArray(args.target_urls) && args.target_urls.length > 0) {
      fullPrompt += `\n\n【重点目标网址】\n${args.target_urls.map((u) => `- ${u}`).join('\n')}`;
    }
    cliArgs.push(fullPrompt);

    const job = startCodexJob({
      toolName: 'codex_web_research',
      model,
      effort,
      workDir: runDir,
      cliArgs,
      timeoutMs,
      outputFile: reportFile,
      researchDir: runDir,
      screenshotsDir,
      failureLabel: 'Codex 网页调研执行失败'
    });

    await waitForJob(job, waitSeconds);
    return job.settled
      ? buildFinishedResponse(job.meta, job.stderrTail)
      : buildRunningResponse(job.meta, job.stderrTail, job.stdoutTail);
  }

  if (name === 'codex_code_review') {
    if (!args.target_dir || typeof args.target_dir !== 'string') {
      return { content: [{ type: 'text', text: '缺少必填参数 target_dir' }], isError: true };
    }
    const model = args.model || 'gpt-6.2-sol';
    const effort = args.reasoning_effort || 'medium';
    const timeoutMs = getTimeoutMs(effort, DEFAULT_JOB_TIMEOUT_MS, args.timeout_seconds);
    const waitSeconds = clampWaitSeconds(args.wait_seconds, DEFAULT_INITIAL_WAIT_SECONDS);

    const cliArgs = [
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '-m', model,
      '-c', `model_reasoning_effort="${effort}"`,
      '-s', 'read-only',
      '-C', args.target_dir,
      '-o', '__OUTPUT_FILE__'
    ];

    let reviewPrompt = '请作为资深软件架构师与安全专家，对当前目录下的项目代码进行严谨、全面的代码审查（Code Review）。重点检查：潜在逻辑 Bug、边界条件遗漏、安全漏洞（注入/未授权/权限绕过等）、并发与性能瓶颈，并给出具体的改进代码建议。';
    if (args.focus) {
      reviewPrompt += `\n特别关注审查重点：${args.focus}`;
    }
    cliArgs.push(reviewPrompt);

    const job = startCodexJob({
      toolName: 'codex_code_review',
      model,
      effort,
      workDir: args.target_dir,
      cliArgs,
      timeoutMs,
      failureLabel: 'Codex 代码审查执行失败'
    });

    await waitForJob(job, waitSeconds);
    return job.settled
      ? buildFinishedResponse(job.meta, job.stderrTail)
      : buildRunningResponse(job.meta, job.stderrTail, job.stdoutTail);
  }

  if (name === 'codex_get_job') {
    const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : '';
    if (!jobId) {
      return { content: [{ type: 'text', text: '缺少必填参数 job_id' }], isError: true };
    }
    const waitSeconds = clampWaitSeconds(args.wait_seconds, DEFAULT_POLL_WAIT_SECONDS);
    const memJob = jobs.get(jobId);
    if (memJob) {
      await waitForJob(memJob, waitSeconds);
      return memJob.settled
        ? buildFinishedResponse(memJob.meta, memJob.stderrTail)
        : buildRunningResponse(memJob.meta, memJob.stderrTail, memJob.stdoutTail);
    }

    const diskMeta = readDiskJobMeta(jobId);
    if (!diskMeta) {
      return {
        content: [{ type: 'text', text: `未找到任务 ${jobId}（请用 codex_list_jobs 查看最近任务列表）` }],
        isError: true
      };
    }
    if (diskMeta.status === 'running') {
      diskMeta.status = 'failed';
      diskMeta.error = 'MCP 服务已重启，原后台进程状态已中断';
      writeJobMeta(path.join(DEFAULT_JOBS_DIR, jobId), diskMeta);
    }
    return buildFinishedResponse(diskMeta);
  }

  if (name === 'codex_list_jobs') {
    const limit = Math.max(1, Math.min(50, Number(args.limit) || 15));
    const merged = new Map();

    if (fs.existsSync(DEFAULT_JOBS_DIR)) {
      for (const entry of fs.readdirSync(DEFAULT_JOBS_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const m = readDiskJobMeta(entry.name);
        if (m) merged.set(m.jobId, m);
      }
    }
    for (const [id, j] of jobs.entries()) {
      merged.set(id, j.meta);
    }

    const sorted = [...merged.values()]
      .sort((a, b) => Date.parse(b.startedAt || 0) - Date.parse(a.startedAt || 0))
      .slice(0, limit);

    if (sorted.length === 0) {
      return {
        content: [{ type: 'text', text: `暂无历史任务记录（持久化目录：${DEFAULT_JOBS_DIR}）。` }]
      };
    }

    const rows = sorted.map((m) => {
      const dur =
        m.durationSec !== null && m.durationSec !== undefined
          ? `${m.durationSec}s`
          : `运行中(${Math.max(0, Math.round((Date.now() - Date.parse(m.startedAt)) / 1000))}s)`;
      return `- ${m.jobId} | ${m.status} | ${m.toolName} | ${m.model} (${m.effort}) | ${dur} | ${m.startedAt}\n  结果: ${m.outputFile}`;
    });

    return {
      content: [
        {
          type: 'text',
          text: `最近 ${sorted.length} 条 Codex 执行记录（目录：${DEFAULT_JOBS_DIR}）：\n\n${rows.join('\n')}`
        }
      ]
    };
  }

  if (name === 'codex_cancel_job') {
    const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : '';
    if (!jobId) {
      return { content: [{ type: 'text', text: '缺少必填参数 job_id' }], isError: true };
    }
    const memJob = jobs.get(jobId);
    if (!memJob) {
      return {
        content: [{ type: 'text', text: `未找到正在运行的任务 ${jobId}` }],
        isError: true
      };
    }
    if (memJob.settled) {
      return {
        content: [{ type: 'text', text: `任务 ${jobId} 已结束（当前状态：${memJob.meta.status}），无需取消。` }]
      };
    }
    memJob.meta.status = 'cancelled';
    killProcessTree(memJob.proc);
    return {
      content: [{ type: 'text', text: `已发送终止指令给任务 ${jobId}（PID: ${memJob.meta.pid ?? '未知'}）。` }]
    };
  }

  return {
    content: [{ type: 'text', text: `未知的工具名称: ${name}` }],
    isError: true
  };
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: false
});

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  void (async () => {
    let id;
    try {
      const request = JSON.parse(trimmed);
      id = request.id;
      const { method, params } = request;

      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: {
              tools: {}
            },
            serverInfo: {
              name: 'codex-bridge',
              version: '2.1.0'
            }
          }
        });
        return;
      }

      if (method === 'notifications/initialized') {
        return;
      }

      if (method === 'ping') {
        send({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        const callResult = await handleToolCall(toolName, toolArgs);
        send({ jsonrpc: '2.0', id, result: callResult });
        return;
      }

      if (id !== undefined) {
        send({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32601,
            message: `Method not found: ${method}`
          }
        });
      }
    } catch (err) {
      if (id !== undefined) {
        send({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : 'Internal server error'
          }
        });
      }
    }
  })();
});
