import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const daemonPath = fileURLToPath(new URL('../dist/daemon.mjs', import.meta.url));
const mcpPath = fileURLToPath(new URL('../dist/mcp.mjs', import.meta.url));
const workerPath = fileURLToPath(new URL('./fixtures/task-worker.mjs', import.meta.url));

test('TaskScheduler over MCP and the real daemon, SQLite and ACP runner', { timeout: 60_000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aha-task-'));
  const data = path.join(root, 'data');
  const workspace = path.join(root, 'allowed tree');
  const childWorkspace = path.join(workspace, 'nested');
  const otherWorkspace = path.join(root, 'second workspace');
  const thirdWorkspace = path.join(root, 'third workspace');
  await Promise.all([data, childWorkspace, otherWorkspace, thirdWorkspace].map((dir) => fs.mkdir(dir, { recursive: true })));
  await fs.writeFile(path.join(data, 'task-settings.json'), JSON.stringify({
    workspaceRoots: [workspace, otherWorkspace, thirdWorkspace],
  }));
  const env = { ...process.env, AHA_DATA_DIR: data, AHA_PORT: '0', AHA_DAEMON_SCRIPT: daemonPath };
  let processHandle;
  let mcp;
  let daemon;
  let stderr = '';
  let sequence = 0;
  const fixture = {
    id: 'fixture-worker', name: 'Fixture ACP', command: process.execPath,
    args: [workerPath], env: { AHA_TEST_PRIVATE: 'private fixture setting' }, defaultPermissionMode: 'yolo',
  };

  async function api(route, body, token = daemon.token, method = body === undefined ? 'GET' : 'POST') {
    const res = await fetch(`http://127.0.0.1:${daemon.port}${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, data: await res.json() };
  }

  async function start() {
    stderr = '';
    processHandle = spawn(process.execPath, [daemonPath], { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    processHandle.stderr.on('data', (chunk) => { stderr += chunk; });
    for (let i = 0; i < 150; i++) {
      if (processHandle.exitCode !== null) throw new Error(stderr);
      try {
        const info = JSON.parse(await fs.readFile(path.join(data, 'daemon.json'), 'utf8'));
        if (info.pid === processHandle.pid) {
          daemon = info;
          break;
        }
      } catch {
        // daemon.json is written only after binding the server.
      }
      await sleep(50);
    }
    assert.equal(daemon?.pid, processHandle.pid, stderr);
    mcp = new Client({ name: 'aha-task-verifier', version: '1.0.0' });
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [mcpPath], env }));
  }

  async function stop() {
    await mcp?.close();
    mcp = undefined;
    if (processHandle && processHandle.exitCode === null && processHandle.signalCode === null) {
      const exited = once(processHandle, 'exit');
      processHandle.kill('SIGKILL');
      await exited;
    }
    processHandle = undefined;
  }
  t.after(async () => {
    await stop();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });

  async function call(name, args = {}, isError = false) {
    const reply = await mcp.callTool({ name, arguments: args });
    assert.equal(Boolean(reply.isError), isError, JSON.stringify(reply.content));
    assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
    return reply.structuredContent;
  }

  function input(extra = {}) {
    return {
      requestId: `fixture-${++sequence}`, sourceSessionId: 'native-fixture-session',
      agentId: 'fixture-worker', cwd: workspace, prompt: 'test:normal', timeoutMs: 10_000, ...extra,
    };
  }
  const delegate = (extra) => call('aha_delegate', input(extra));
  const status = (task) => call('aha_task_status', { taskId: task.taskId });
  const result = (task, offset) => call('aha_task_result', { taskId: task.taskId, ...(offset ? { offset } : {}) });
  const cancel = (task) => call('aha_task_cancel', { taskId: task.taskId });
  async function waitFor(task, state) {
    let current;
    for (let attempt = 0; attempt < 60; attempt++) {
      current = await call('aha_task_wait', { taskId: task.taskId, waitMs: 200 });
      if (current.status === state) return current;
      await sleep(30);
    }
    assert.equal(current?.status, state, JSON.stringify(await result(task)));
  }
  async function waitRun(run, predicate) {
    let state;
    for (let attempt = 0; attempt < 100; attempt++) {
      state = await call('aha_run_status', { runId: run.runId });
      if (predicate(state)) return state;
      await sleep(80);
    }
    assert.fail(JSON.stringify(state));
  }

  await start();
  await t.test('model-visible tools and dynamic custom agent registration', async () => {
    const { tools } = await mcp.listTools();
    const names = ['aha_list_agents', 'aha_delegate', 'aha_task_continue', 'aha_task_status',
      'aha_task_wait', 'aha_task_result', 'aha_task_cancel', 'aha_task_message', 'aha_task_withdraw', 'aha_task_observe'];
    for (const name of names) {
      const tool = tools.find((entry) => entry.name === name);
      assert.ok(tool, name);
      assert.ok(!tool._meta?.ui?.visibility?.includes('app'));
    }
    assert.ok(!tools.some(({ name }) => ['aha_api', 'aha_events', 'aha_bootstrap'].includes(name)));
    await assert.rejects(mcp.callTool({ name: 'aha_bootstrap' }), /requires an MCP App host/);
    const panel = await mcp.callTool({ name: 'open_task_panel' });
    assert.equal(panel.structuredContent.view, 'tasks');
    assert.equal((await api('/api/tasks', undefined, daemon.wsToken)).status, 401);
    assert.equal((await api('/api/tasks/aha_list_agents', {}, 'wrong-token')).status, 401);
    const registered = await api('/api/custom-agents', fixture);
    assert.equal(registered.status, 200, JSON.stringify(registered.data));
    const catalog = await call('aha_list_agents');
    assert.equal(catalog.maxConcurrent, 2);
    assert.equal(catalog.agents.find((agent) => agent.id === 'fixture-worker')?.isCustom, true);
    assert.ok(!JSON.stringify(catalog).includes('private fixture setting'));
    assert.match((await call('aha_delegate', input({ cwd: root }), true)).error, /outside/);
    const junction = path.join(workspace, 'outside-link');
    await fs.symlink(root, junction, process.platform === 'win32' ? 'junction' : 'dir');
    assert.match((await call('aha_delegate', input({ cwd: junction }), true)).error, /outside/);
    assert.match((await call('aha_delegate', input({ permissionMode: 'yolo' }), true)).error, /permissionMode/);
  });

  await t.test('public progress while running, priority interrupt, withdraw and idempotent same-session messages', async () => {
    const task = await delegate({ prompt: 'test:show-progress test:permission' });
    await waitFor(task, 'waiting_approval');
    const observe = async () => call('aha_task_observe', { taskId: task.taskId });
    const detail = async () => (await api('/api/tasks/activity', { taskId: task.taskId })).data;
    const observed = await observe();
    assert.equal(observed.events.find(({ type }) => type === 'task_progress').text, 'Fixtures collected.');
    assert.equal(observed.events.find(({ type }) => type === 'plan').entries[0].content, 'Collect fixtures');
    assert.ok(observed.events.some(({ type, status }) => type === 'tool_update' && status === 'completed'));
    assert.ok(!JSON.stringify(observed).includes('private'));
    assert.ok(!(await detail()).events.some(({ event }) => event.type === 'thought_delta'));
    assert.match((await detail()).preview, /Fixtures collected/);
    const send = (requestId, prompt, mode) => call('aha_task_message', { taskId: task.taskId, requestId, prompt, mode });
    const withdrawn = await send('withdraw', 'should not be delivered');
    const queued = await send('queue', 'test:normal');
    assert.equal((await send('queue', 'test:normal')).messageId, queued.messageId);
    assert.match((await call('aha_task_message', {
      taskId: task.taskId, requestId: 'queue', prompt: 'different payload',
    }, true)).error, /requestId/);
    assert.equal((await call('aha_task_withdraw', { taskId: task.taskId, messageId: withdrawn.messageId })).status, 'withdrawn');
    assert.equal((await observe()).pendingMessages, 1);
    assert.equal((await api('/api/tasks/model', { taskId: task.taskId, modelId: 'fixture-model-b' }, daemon.token, 'PATCH')).status, 200);
    const priority = await send('priority', 'test:priority', 'interrupt');
    assert.equal(priority.status, 'interrupting');
    await call('aha_task_withdraw', { taskId: task.taskId, messageId: priority.messageId }, true);
    const done = await waitFor(task, 'succeeded');
    assert.equal(done.sessionId, task.sessionId);
    assert.equal(done.pendingApprovals, 0);
    assert.equal(done.effectiveModel, 'fixture-model-b');
    const text = (await result(task)).result.text;
    const turns = /priority 2 in ([\w-]+)\s+fixture answer 3 in ([\w-]+)/.exec(text);
    assert.ok(turns, text);
    assert.equal(turns[1], turns[2]);
    assert.deepEqual((await detail()).messages.map(({ status }) => status), ['processed', 'withdrawn', 'processed']);
    assert.equal((await send('priority', 'test:priority', 'interrupt')).status, 'processed');
    await call('aha_task_message', { taskId: task.taskId, requestId: 'too-late', prompt: 'test:normal' }, true);
    assert.equal((await observe()).pendingMessages, 0);
  });

  await t.test('pipeline waits for accepted follow-ups and only advances after the last approval', async () => {
    const local = await api('/api/runs/start', {
      kind: 'pipeline', requestId: 'fixture-run-messages', sourceSessionId: 'fixture-run', cwd: workspace,
      prompt: 'test:permission', implement: { agentId: fixture.id, permissionMode: 'ask' },
      review: { agentId: fixture.id, permissionMode: 'auto-edit' }, verify: { agentId: fixture.id, permissionMode: 'auto-edit' },
    });
    assert.equal(local.status, 200, JSON.stringify(local.data));
    const { nodes: [initial] } = await waitRun(local.data, ({ nodes }) => nodes[0].pendingApprovals === 1);
    const response = await api('/api/tasks/message', { taskId: initial.taskId, requestId: 'second-approval', prompt: 'test:permission' });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    const approve = () => api(`/api/sessions/${initial.sessionId}/approve`, { approvalId: '1001', optionId: 'approve' });
    assert.equal((await approve()).status, 200);
    let activity;
    for (let attempt = 0; attempt < 100; attempt++) {
      activity = (await api('/api/tasks/activity', { taskId: initial.taskId })).data;
      if (activity.events.filter(({ event }) => event.type === 'approval_request').length === 2) break;
      await sleep(40);
    }
    assert.equal(activity.events.filter(({ event }) => event.type === 'approval_request').length, 2);
    assert.equal(activity.messages[0].status, 'sending');
    const running = await call('aha_run_status', { runId: local.data.runId });
    assert.equal(running.nodes[0].status, 'waiting_approval');
    assert.equal(running.nodes[1].taskId, undefined);
    assert.equal((await approve()).status, 200);
    const completed = await waitRun(local.data, ({ status }) => status === 'succeeded');
    assert.equal(completed.nodes[0].result, 'approved\n\napproved');
  });

  await t.test('manual permission, idempotency, result isolation and continuation', async () => {
    const request = input({ prompt: 'test:permission' });
    const [first, retried] = await Promise.all([call('aha_delegate', request), call('aha_delegate', request)]);
    assert.equal(retried.taskId, first.taskId);
    assert.equal(retried.sessionId, first.sessionId);
    assert.match((await call('aha_delegate', { ...request, prompt: 'changed' }, true)).error, /requestId/);
    const pending = await waitFor(first, 'waiting_approval');
    assert.equal(pending.permissionMode, 'ask');
    assert.equal(pending.pendingApprovals, 1);
    const activity = await call('aha_task_observe', { taskId: first.taskId, limit: 1 });
    assert.equal(activity.events.length, 1);
    assert.equal(activity.hasMore, true);
    const more = await call('aha_task_observe', { taskId: first.taskId, after: activity.nextCursor });
    assert.ok(more.events.some((event) => event.type === 'approval_request'));
    assert.ok(!JSON.stringify(more).includes('private tool input'));
    assert.equal((await result(first)).result, null);
    assert.equal((await api(`/api/sessions/${first.sessionId}/prompt`, { text: 'bypass' })).status, 409);
    assert.equal((await api(`/api/sessions/${first.sessionId}/approve`, { approvalId: '1001', optionId: 'approve' })).status, 200);
    await waitFor(first, 'succeeded');
    assert.equal((await result(first)).result.text, 'approved');
    const reported = await call('aha_task_status', { taskId: first.taskId, toolSummary: 'Check work status' });
    assert.equal(reported.status, 'succeeded');
    const modelUpdate = await api('/api/tasks/model', { taskId: first.taskId, modelId: 'fixture-model-b' }, daemon.token, 'PATCH');
    assert.equal(modelUpdate.status, 200);
    const followup = { taskId: first.taskId, requestId: 'followup-fixture', prompt: 'test:normal' };
    const next = await call('aha_task_continue', followup);
    assert.notEqual(next.taskId, first.taskId);
    assert.equal(next.sessionId, first.sessionId);
    assert.equal(next.continuedFromTaskId, first.taskId);
    const switched = await waitFor(next, 'succeeded');
    assert.equal(switched.modelId, 'fixture-model-b');
    assert.equal(switched.effectiveModel, 'fixture-model-b');
    assert.match((await result(next)).result.text, /^fixture answer 2 in /);
    assert.equal((await call('aha_task_continue', followup)).taskId, next.taskId);
    assert.equal((await result(first)).result.text, 'approved');
    const child = await delegate({ sourceSessionId: undefined, parentTaskId: first.taskId, cwd: childWorkspace });
    assert.equal(child.sourceSessionId, first.sourceSessionId);
    await waitFor(child, 'succeeded');
    await call('aha_delegate', input({ parentTaskId: first.taskId, cwd: otherWorkspace }), true);
  });

  await t.test('failure, missing completion, bounded final answer and timeout', async () => {
    for (const prompt of ['test:fail', 'test:exit', 'test:limit']) {
      const task = await delegate({ prompt });
      await waitFor(task, 'failed');
      assert.ok((await result(task)).result.error, prompt);
    }
    const large = await delegate({ prompt: 'test:large' });
    await waitFor(large, 'succeeded');
    const firstPage = (await result(large)).result;
    assert.equal(firstPage.text.length, 8192);
    assert.equal(firstPage.truncated, true);
    assert.equal((await result(large, firstPage.nextOffset)).result.text.length, 8192);
    const timeout = await delegate({ prompt: 'test:permission', timeoutMs: 1500 });
    await waitFor(timeout, 'waiting_approval');
    const expired = await waitFor(timeout, 'timed_out');
    assert.equal(expired.pendingApprovals, 0);
    assert.ok(expired.finishedAt >= expired.startedAt);
    assert.match((await result(timeout)).result.error, /timeout/);
    const cancelled = await delegate({ prompt: 'test:permission' });
    await waitFor(cancelled, 'waiting_approval');
    await call('aha_task_message', { taskId: cancelled.taskId, requestId: 'never-run', prompt: 'test:normal' });
    await waitFor(await cancel(cancelled), 'cancelled');
    const cancelledActivity = (await api('/api/tasks/activity', { taskId: cancelled.taskId })).data;
    assert.equal(cancelledActivity.messages[0].status, 'not_sent');
    assert.equal(cancelledActivity.events.filter(({ event }) => event.type === 'turn_start').length, 1);
  });

  await t.test('seven workers of one agent type, two distinct types and overlapping directory exclusion', async () => {
    const first = await delegate({ prompt: 'test:permission' });
    await waitFor(first, 'waiting_approval');
    const same = await delegate();
    const nested = await delegate({ cwd: childWorkspace });
    for (const id of ['fixture-b', 'fixture-c']) {
      assert.equal((await api('/api/custom-agents', { ...fixture, id, name: id })).status, 200);
    }
    const concurrent = [];
    for (let index = 0; index < 6; index++) {
      const cwd = path.join(root, `parallel-${index}`);
      await fs.mkdir(cwd);
      assert.equal((await api('/api/tasks/workspace', { cwd })).status, 200);
      concurrent.push(await delegate({ cwd, prompt: 'test:permission', timeoutMs: 30_000 }));
    }
    await Promise.all(concurrent.map((task) => waitFor(task, 'waiting_approval')));
    const other = await delegate({ agentId: 'fixture-b', cwd: otherWorkspace, prompt: 'test:permission' });
    await waitFor(other, 'waiting_approval');
    const third = await delegate({ agentId: 'fixture-c', cwd: thirdWorkspace });
    assert.equal((await status(same)).status, 'queued');
    assert.equal((await status(nested)).status, 'queued');
    assert.equal((await status(third)).status, 'queued');
    assert.equal((await cancel(nested)).status, 'cancelled');
    assert.equal((await cancel(first)).status, 'cancelling');
    await waitFor(first, 'cancelled');
    await waitFor(same, 'succeeded');
    assert.equal((await status(third)).status, 'queued');
    assert.equal((await status(other)).status, 'waiting_approval');
    assert.equal((await api(`/api/sessions/${other.sessionId}/cancel`, {})).status, 200);
    await waitFor(other, 'cancelled');
    await waitFor(third, 'succeeded');
    assert.equal((await cancel(other)).status, 'cancelled');
    await Promise.all(concurrent.map(async (task) => { await cancel(task); await waitFor(task, 'cancelled'); }));
  });

  await t.test('PowerShell calls the Windows AHA command with user-selected permissions', async () => {
    const cli = fileURLToPath(new URL(process.platform === 'win32' ? '../dist/aha.cmd' : '../dist/aha.mjs', import.meta.url));
    const run = async (args) => {
      const command = process.platform === 'win32' ? 'pwsh.exe' : process.execPath;
      const argv = process.platform === 'win32'
        ? ['-NoProfile', '-Command', '& $env:AHA_TEST_CLI ' + args.map((arg) => `'${arg.replaceAll("'", "''")}'`).join(' ')]
        : [cli, ...args];
      const { stdout } = await promisify(execFile)(command, argv, { env: { ...env, AHA_TEST_CLI: cli }, cwd: workspace, windowsHide: true });
      return JSON.parse(stdout);
    };
    const task = await run(['delegate', '--agent', fixture.id, '--permission', 'auto-edit', 'test:permission from PowerShell']);
    assert.equal(task.permissionMode, 'auto-edit');
    await waitFor(task, 'succeeded');
    assert.equal((await run(['result', task.taskId])).result.text, 'approved');
    assert.ok((await run(['tasks'])).tasks.some((item) => item.taskId === task.taskId));
    const running = await delegate({ prompt: 'test:permission' });
    await waitFor(running, 'waiting_approval');
    const queued = await run(['message', running.taskId, 'discard this intent']);
    assert.equal(queued.status, 'queued');
    assert.equal((await run(['withdraw', running.taskId, queued.messageId])).status, 'withdrawn');
    assert.equal((await run(['message', running.taskId, '--interrupt', 'test:priority'])).status, 'interrupting');
    await waitFor(running, 'succeeded');
    assert.match((await run(['result', running.taskId])).result.text, /^priority 2 in /);
  });

  await t.test('collaboration failures block dependants, retry preserves successful nodes and history can be managed', async () => {
    const spec = {
      kind: 'pipeline', requestId: 'fixture-run-pipeline', sourceSessionId: 'fixture-run', cwd: workspace,
      prompt: 'test:review-retry', implement: { agentId: fixture.id }, review: { agentId: fixture.id }, verify: { agentId: fixture.id },
    };
    const [run, retry] = await Promise.all([call('aha_run_start', spec), call('aha_run_start', spec)]);
    assert.equal(run.runId, retry.runId);
    const failed = await waitRun(run, (item) => item.status === 'failed');
    assert.deepEqual(failed.nodes.map(({ status }) => status), ['succeeded', 'failed', 'blocked']);
    await call('aha_run_retry', { runId: run.runId, nodeId: 'review', modelId: 'fixture-model-b' });
    const done = await waitRun(run, (item) => item.status === 'succeeded');
    assert.equal(done.nodes[0].taskId, failed.nodes[0].taskId);
    assert.equal(done.nodes[1].attempt, 2);
    assert.equal(done.nodes[2].result, 'verified dependencies');
    const sessionId = done.nodes[0].sessionId;
    assert.equal((await api('/api/tasks/session', { sessionId, action: 'archive' })).status, 200);
    assert.equal((await api('/api/tasks')).data.tasks.find((task) => task.sessionId === sessionId).archived, true);
    assert.equal((await api('/api/tasks/session', { sessionId, action: 'restore' })).status, 200);
    assert.equal((await api('/api/tasks/session', { sessionId, action: 'delete' })).status, 200);
    assert.ok(!(await api('/api/tasks')).data.tasks.some((task) => task.sessionId === sessionId));
    assert.equal((await call('aha_run_status', { runId: run.runId })).nodes[0].status, 'succeeded');
  });

  await t.test('parallel nodes run together, approvals are surfaced and group cancel suppresses downstream', async () => {
    const agents = [workspace, otherWorkspace, thirdWorkspace].map((cwd) => ({ agentId: fixture.id, cwd }));
    const spec = {
      kind: 'parallel', requestId: 'fixture-run-parallel', sourceSessionId: 'fixture-run', cwd: workspace,
      prompt: 'test:permission', analysts: agents, summary: { agentId: fixture.id },
    };
    const run = await call('aha_run_start', spec);
    const pending = await waitRun(run, ({ nodes }) => nodes.filter((node) => node.pendingApprovals === 1).length === 3);
    assert.equal(pending.nodes.at(-1).status, 'pending');
    await call('aha_run_cancel', { runId: run.runId });
    const cancelled = await waitRun(run, (item) => item.status === 'cancelled');
    assert.ok(cancelled.nodes.every((node) => node.status === 'cancelled'));
    assert.equal(cancelled.nodes.at(-1).taskId, undefined);
    const finished = await call('aha_run_start', { ...spec, requestId: 'fixture-run-parallel-complete', prompt: 'test:normal' });
    const complete = await waitRun(finished, (item) => item.status === 'succeeded');
    assert.equal(complete.nodes.at(-1).dependsOn.length, 3);
    assert.ok(complete.nodes.every((node) => node.result));
  });

  const builtin = (await api('/api/agents')).data.agents.find(({ id }) => id === 'claude');
  const builtinModel = builtin.models.find(({ id, efforts }) => id !== 'default' && efforts?.some(({ value }) => value === 'high'));
  const builtinDefaults = { modelId: builtinModel.id, effort: 'high', permissionMode: 'auto-edit', allowMcpPermissions: true };
  const customDefaults = {
    modelId: 'fixture-model-b', effort: 'high', permissionMode: 'auto-edit', allowMcpPermissions: true,
  };
  const defaultsPath = (agentId) => `/api/agents/${agentId}/launch-defaults`;
  const saveDefaults = (agentId, defaults) => api(defaultsPath(agentId), defaults, daemon.token, 'PUT');

  await t.test('per-Agent defaults honor local settings, explicit overrides and MCP authorization', async () => {
    assert.equal((await api(defaultsPath('claude'), builtinDefaults, daemon.wsToken, 'PUT')).status, 401);
    assert.equal((await saveDefaults('claude', builtinDefaults)).status, 200);
    assert.equal((await saveDefaults(fixture.id, { ...customDefaults, effort: 'invalid' })).status, 400);
    assert.equal((await saveDefaults(fixture.id, { ...customDefaults, allowMcpPermissions: false })).status, 200);
    const blocked = await delegate({ prompt: 'test:permission' });
    assert.equal(blocked.modelId, customDefaults.modelId);
    assert.equal(blocked.effort, 'high');
    await waitFor(blocked, 'waiting_approval');
    await waitFor(await cancel(blocked), 'cancelled');
    const local = await api('/api/tasks/delegate', input({ prompt: 'test:permission' }));
    assert.equal(local.status, 200);
    assert.equal(local.data.permissionMode, 'auto-edit');
    await waitFor(local.data, 'succeeded');
    assert.equal((await result(local.data)).result.text, 'approved');
    const ordinary = await api('/api/sessions', { cwd: workspace, agentId: fixture.id });
    assert.equal(ordinary.status, 200);
    assert.equal(ordinary.data.session.modelId, customDefaults.modelId);
    assert.equal(ordinary.data.session.effort, 'high');
    assert.equal(ordinary.data.session.permissionMode, 'auto-edit');
    assert.equal((await api(`/api/sessions/${ordinary.data.session.id}`, undefined, daemon.token, 'DELETE')).status, 200);

    assert.equal((await saveDefaults(fixture.id, customDefaults)).status, 200);
    const { agents } = await call('aha_list_agents');
    assert.deepEqual(agents.find(({ id }) => id === fixture.id).delegationDefaults, {
      modelId: customDefaults.modelId, effort: 'high', permissionMode: 'auto-edit',
    });
    const request = input({ prompt: 'test:permission' });
    const inherited = await call('aha_delegate', request);
    const completed = await waitFor(inherited, 'succeeded');
    assert.equal(completed.permissionMode, 'auto-edit');
    assert.equal(completed.effectiveModel, customDefaults.modelId);
    assert.equal(completed.effectiveEffort, 'high');
    assert.equal((await result(inherited)).result.text, 'approved');
    const resumed = await call('aha_task_continue', {
      taskId: inherited.taskId, requestId: 'authorized-continue', prompt: 'test:normal',
    });
    await waitFor(resumed, 'succeeded');
    const command = await delegate({ prompt: 'test:permission-command' });
    await waitFor(command, 'waiting_approval');
    await waitFor(await cancel(command), 'cancelled');
    const override = await delegate({ modelId: 'fixture-model-a', permissionMode: 'ask', prompt: 'test:permission' });
    assert.equal(override.effort, undefined);
    await waitFor(override, 'waiting_approval');
    const queued = await delegate();
    assert.equal((await status(queued)).status, 'queued');
    assert.match((await call('aha_delegate', input({ permissionMode: 'yolo' }), true)).error, /authorization/);
    assert.equal((await saveDefaults(fixture.id, { ...customDefaults, allowMcpPermissions: false })).status, 200);
    assert.equal((await call('aha_delegate', request)).taskId, inherited.taskId);
    assert.match((await call('aha_task_continue', {
      taskId: resumed.taskId, requestId: 'revoked-continue', prompt: 'test:normal',
    }, true)).error, /authorization/);
    await waitFor(await cancel(override), 'cancelled');
    await waitFor(queued, 'failed');
    assert.match((await result(queued)).result.error, /authorization/);
  });

  await t.test('collaboration snapshots each node’s launch defaults and honors saved YOLO authorization', async () => {
    assert.equal((await saveDefaults(fixture.id, { ...customDefaults, permissionMode: 'yolo' })).status, 200);
    const spec = {
      kind: 'pipeline', requestId: 'fixture-run-defaults', sourceSessionId: 'fixture-defaults', cwd: workspace,
      prompt: 'test:permission-command',
      implement: { agentId: fixture.id, permissionMode: 'ask' },
      review: { agentId: fixture.id },
      verify: { agentId: 'fixture-b' },
    };
    assert.match((await call('aha_run_start', {
      ...spec, verify: { agentId: 'fixture-b', permissionMode: 'yolo' },
    }, true)).error, /authorization/);
    const run = await call('aha_run_start', spec);
    assert.deepEqual(run.nodes.map(({ modelId, effort, permissionMode }) => [modelId, effort, permissionMode]), [
      ['fixture-model-b', 'high', 'ask'], ['fixture-model-b', 'high', 'yolo'], ['default', undefined, 'ask'],
    ]);
    const active = await waitRun(run, ({ nodes }) => nodes[0].pendingApprovals === 1);
    assert.equal((await saveDefaults(fixture.id, { ...customDefaults, modelId: 'fixture-model-a', effort: undefined,
      permissionMode: 'yolo' })).status, 200);
    const approveNode = async (node) => {
      const events = (await api(`/api/sessions/${node.sessionId}/events`)).data.events;
      const approval = events.find(({ event }) => event.type === 'approval_request').event;
      assert.equal((await api(`/api/sessions/${node.sessionId}/approve`, { approvalId: approval.id, optionId: 'approve' })).status, 200);
    };
    await approveNode(active.nodes[0]);
    const verifying = await waitRun(run, ({ nodes }) => nodes[2].pendingApprovals === 1);
    assert.equal(verifying.nodes[1].effectiveModel, 'fixture-model-b');
    assert.equal(verifying.nodes[1].effectiveEffort, 'high');
    assert.equal(verifying.nodes[1].result, 'approved');
    await approveNode(verifying.nodes[2]);
    await waitRun(run, ({ status }) => status === 'succeeded');
    assert.equal((await saveDefaults(fixture.id, { ...customDefaults, allowMcpPermissions: false })).status, 200);
  });

  await t.test('restart preserves queued tasks and never replays in-flight work', async () => {
    const completed = await delegate();
    await waitFor(completed, 'succeeded');
    const previousText = (await result(completed)).result.text;
    const request = input({ prompt: 'test:permission' });
    const active = await call('aha_delegate', request);
    await waitFor(active, 'waiting_approval');
    const pending = { taskId: active.taskId, requestId: 'not-replayed', prompt: 'test:normal' };
    await call('aha_task_message', pending);
    const queued = await delegate();
    assert.equal((await status(queued)).status, 'queued');
    await stop();
    await fs.writeFile(path.join(data, 'task-settings.json'), JSON.stringify({ workspaceRoots: [workspace], maxConcurrent: 1 }));
    await start();
    const { agents } = (await api('/api/agents')).data;
    assert.deepEqual(agents.find(({ id }) => id === 'claude').launchDefaults, builtinDefaults);
    assert.deepEqual(agents.find(({ id }) => id === fixture.id).launchDefaults, { ...customDefaults, allowMcpPermissions: false });
    assert.ok((await api('/api/runs')).data.runs.some((run) => run.status === 'succeeded'));
    assert.equal((await call('aha_list_agents')).maxConcurrent, 1);
    assert.equal((await status(active)).status, 'interrupted');
    assert.equal((await call('aha_task_message', pending)).status, 'not_sent');
    assert.equal((await call('aha_delegate', request)).taskId, active.taskId);
    await waitFor(queued, 'succeeded');
    assert.match((await result(queued)).result.text, /^fixture answer 1 in /);
    const resumed = await call('aha_task_continue', {
      taskId: completed.taskId, requestId: 'after-restart-followup', prompt: 'test:normal',
    });
    assert.equal(resumed.sessionId, completed.sessionId);
    await waitFor(resumed, 'succeeded');
    assert.equal((await result(resumed)).result.text, previousText, 'session/load restored the original ACP session ID');
    assert.equal((await api('/api/custom-agents', { ...fixture, enabled: false })).status, 200);
    assert.ok(!(await call('aha_list_agents')).agents.some((agent) => agent.id === fixture.id));
    assert.match((await call('aha_delegate', input(), true)).error, /disabled/);
  });
});
