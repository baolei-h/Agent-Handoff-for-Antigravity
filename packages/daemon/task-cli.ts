import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { daemonInfoPath, readJson } from './paths.ts';
import type { DaemonInfo } from './server.ts';

const help = `AHA task commands
  aha agents
  aha allow --cwd <directory>
  aha delegate --agent <id> [--cwd .] [--model <id>] [--effort <level>] [--permission ask|auto-edit|yolo] <prompt>
  aha tasks
  aha status|wait|result|cancel|observe <task-id>
  aha model <task-id> --model <id> [--effort <level>]
  aha continue <task-id> <prompt>
  aha message <task-id> [--interrupt] <prompt>
  aha withdraw <task-id> <message-id>

Commands emit JSON. Delegate, continue and message accept --request-id for retry and
delegate accepts --source to associate a task with a conversation.`;

async function currentDaemon(): Promise<DaemonInfo | null> {
  const info = readJson<DaemonInfo | null>(daemonInfoPath(), null);
  if (!info || !Number.isInteger(info.port) || !info.token) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${info.port}/healthz`, { signal: AbortSignal.timeout(700) });
    const data = await response.json() as { pid?: number };
    return response.ok && data.pid === info.pid ? info : null;
  } catch {
    return null;
  }
}

async function connect(): Promise<DaemonInfo> {
  const running = await currentDaemon();
  if (running) return running;
  const entry = process.env.AHA_DAEMON_SCRIPT ?? fileURLToPath(new URL('./daemon.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => undefined);
  child.unref();
  for (let attempt = 0; attempt < 50; attempt++) {
    await delay(150);
    const info = await currentDaemon();
    if (info) return info;
  }
  throw new Error('AHA daemon did not start');
}

async function main(): Promise<void> {
  const { values, positionals: [command, subject, ...rest] } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      agent: { type: 'string' }, cwd: { type: 'string' },
      model: { type: 'string' }, effort: { type: 'string' }, permission: { type: 'string' },
      source: { type: 'string' }, 'request-id': { type: 'string' },
      interrupt: { type: 'boolean' },
    },
  });
  if (values.help || !command || command === 'help') {
    console.log(help);
    return;
  }
  const prompt = [subject, ...rest].filter(Boolean).join(' ');
  const selection = { modelId: values.model, effort: values.effort };
  let route = `/api/tasks/aha_task_${command}`;
  let method = 'POST';
  let body: unknown = { taskId: subject };
  switch (command) {
    case 'agents': route = '/api/tasks/aha_list_agents'; body = {}; break;
    case 'tasks': route = '/api/tasks'; method = 'GET'; body = undefined; break;
    case 'allow': route = '/api/tasks/workspace'; body = { cwd: path.resolve(values.cwd ?? '.') }; break;
    case 'delegate':
      route = '/api/tasks/delegate';
      body = { ...selection, prompt, requestId: values['request-id'] ?? randomUUID(), agentId: values.agent,
        permissionMode: values.permission, cwd: path.resolve(values.cwd ?? '.'), sourceSessionId: values.source ?? 'powershell' };
      break;
    case 'model':
      method = 'PATCH'; route = '/api/tasks/model'; body = { taskId: subject, ...selection };
      break;
    case 'continue':
      route = '/api/tasks/continue';
      body = { taskId: subject, requestId: values['request-id'] ?? randomUUID(), prompt: rest.join(' ') };
      break;
    case 'message':
      route = '/api/tasks/message';
      body = { taskId: subject, requestId: values['request-id'] ?? randomUUID(), prompt: rest.join(' '),
        mode: values.interrupt ? 'interrupt' : 'queue' };
      break;
    case 'withdraw':
      body = { taskId: subject, messageId: rest[0] };
      break;
    case 'status': case 'wait': case 'result': case 'cancel': case 'observe': break;
    default: throw new Error(`Unknown AHA command: ${command}`);
  }
  const daemon = await connect();
  const response = await fetch(`http://127.0.0.1:${daemon.port}${route}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  const payload = await response.json() as { error?: string };
  if (!response.ok) throw new Error(payload.error ?? `HTTP ${response.status}`);
  console.log(JSON.stringify(payload, null, 2));
}

void main().catch((error) => {
  process.stderr.write(`AHA: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
