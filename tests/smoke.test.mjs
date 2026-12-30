import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as readline from 'node:readline';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '..', 'server.mjs');

const proc = spawn(process.execPath, [serverPath], {
  stdio: ['pipe', 'pipe', 'pipe']
});

const rl = readline.createInterface({ input: proc.stdout });
const pending = new Map();

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && pending.has(msg.id)) {
    const { resolve } = pending.get(msg.id);
    pending.delete(msg.id);
    resolve(msg);
  }
});

function sendRequest(id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timeout waiting for response to ${method}`));
    }, 5000);
    pending.set(id, {
      resolve: (msg) => {
        clearTimeout(timer);
        resolve(msg);
      }
    });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

try {
  const initRes = await sendRequest(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'smoke-test', version: '1.0.0' }
  });
  assert.equal(initRes.result?.serverInfo?.name, 'codex-bridge');
  assert.equal(initRes.result?.serverInfo?.version, '2.1.0');

  const pingRes = await sendRequest(2, 'ping');
  assert.deepEqual(pingRes.result, {});

  const listRes = await sendRequest(3, 'tools/list');
  const toolNames = (listRes.result?.tools || []).map((t) => t.name);
  for (const expected of [
    'codex_run_task',
    'codex_web_research',
    'codex_code_review',
    'codex_get_job',
    'codex_list_jobs',
    'codex_cancel_job',
    'codex_status'
  ]) {
    assert.ok(toolNames.includes(expected), `Missing tool: ${expected}`);
  }

  console.log(`Smoke test passed: ${toolNames.length} tools verified.`);
} finally {
  rl.close();
  proc.kill('SIGTERM');
}
