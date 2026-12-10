import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AgentDescriptor, ModelPrefs, NativeSessionInfo, PermissionMode, SessionRecord, StoredEvent } from '../../../shared/types.ts';
import type { ManagedTask, TaskResult, TaskStatus, TaskSummary } from '../../../daemon/task-types.ts';
import { ahaClient } from '../lib/client.ts';
import { ModelPicker } from './ModelPicker.tsx';

interface Props {
  agents: AgentDescriptor[];
  sessions: SessionRecord[];
  modelPrefs: ModelPrefs;
  nativeSessions: NativeSessionInfo[];
  cwd: string;
  source?: string;
  native?: boolean;
  compose?: boolean;
  taskHint?: string;
  listHost?: HTMLElement | null;
  onFavorite: (agentId: string, modelId: string, favorite: boolean) => Promise<void>;
  onProbe: (agentId: string) => Promise<void>;
  onToast: (message: string) => void;
}

type TaskPage = {
  tasks: ManagedTask[];
  nextCursor: number | null;
  settings: { workspaceRoots: string[]; maxConcurrent: number; settingsError?: string };
};

const labels: Record<TaskStatus, string> = {
  queued: '排队', running: '运行中', waiting_approval: '待审批', cancelling: '正在取消',
  succeeded: '成功', failed: '失败', cancelled: '已取消', timed_out: '超时', interrupted: '已中断',
};

function inWorkspace(root: string, cwd: string): boolean {
  const normalize = (value: string) => {
    const clean = value.replaceAll('\\', '/').replace(/\/+$/, '');
    return /^[a-z]:|^\/\//i.test(clean) ? clean.toLowerCase() : clean;
  };
  const parent = normalize(root);
  const child = normalize(cwd);
  return child === parent || child.startsWith(parent + '/');
}

async function taskCall<T>(name: string, body: unknown): Promise<T> {
  return ahaClient.api('POST', `/api/tasks/${name}`, body);
}

export function TaskPanel({ agents, sessions, modelPrefs, nativeSessions, cwd, source, native, compose,
  taskHint, listHost, onFavorite, onProbe, onToast }: Props) {
  const [page, setPage] = useState<TaskPage>();
  const [history, setHistory] = useState<ManagedTask[]>([]);
  const [cursor, setCursor] = useState<number | null>();
  const [selected, setSelected] = useState(taskHint ?? '');
  const [creating, setCreating] = useState(compose ?? !taskHint);
  const [all, setAll] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [workspace, setWorkspace] = useState(cwd);
  const [nativeId, setNativeId] = useState(source ?? '');
  const [agentId, setAgentId] = useState('');
  const [modelId, setModelId] = useState('default');
  const [effort, setEffort] = useState<string>();
  const [permission, setPermission] = useState<PermissionMode>('ask');
  const [parent, setParent] = useState<string>();
  const [prompt, setPrompt] = useState('');
  const [follow, setFollow] = useState('');
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [followId, setFollowId] = useState(() => crypto.randomUUID());
  const catalog = agents.filter((agent) => agent.installed);
  const agent = catalog.find((item) => item.id === agentId) ?? catalog[0];
  const rows = [...page?.tasks ?? [], ...history.filter((item) => !page?.tasks.some((task) => task.taskId === item.taskId))];
  const task = rows.find((item) => item.taskId === selected);
  const session = sessions.find((item) => item.id === task?.sessionId);
  const done = Boolean(task?.finishedAt);
  const allowed = page?.settings.workspaceRoots.some((root) => inWorkspace(root, workspace));
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [result, setResult] = useState<TaskResult | null>(null);

  const refresh = async () => {
    setPage(await ahaClient.api<TaskPage>('GET', '/api/tasks'));
    setError('');
  };
  useEffect(() => {
    let live = true;
    let timer: number;
    const poll = async () => {
      try {
        const data = await ahaClient.api<TaskPage>('GET', '/api/tasks');
        if (live) { setPage(data); setError(''); }
      } catch (e) { if (live) setError((e as Error).message); }
      if (live) timer = window.setTimeout(poll, 1500);
    };
    void poll();
    return () => { live = false; clearTimeout(timer); };
  }, []);

  useEffect(() => { if (taskHint) { setSelected(taskHint); setCreating(false); } }, [taskHint]);
  useEffect(() => { if (compose) setCreating(true); }, [compose, source]);
  useEffect(() => { setWorkspace(cwd); }, [cwd]);
  useEffect(() => { if (source) setNativeId(source); }, [source]);
  useEffect(() => {
    setEvents([]);
    setResult(null);
    setFollow('');
    setFollowId(crypto.randomUUID());
    if (!task) return;
    let live = true;
    let timer: number;
    const load = async () => {
      try {
        if (task.finishedAt) {
          let offset: number | null = 0;
          let combined: TaskResult | null = null;
          while (offset !== null && live) {
            const data: { result: (TaskResult & { nextOffset: number | null }) | null } =
              await taskCall('aha_task_result', { taskId: task.taskId, offset });
            if (!data.result) break;
            const previous = combined as TaskResult | null;
            combined = { ...data.result, text: (previous?.text ?? '') + data.result.text };
            offset = data.result.nextOffset;
          }
          if (live) setResult(combined);
        } else if (task.status !== 'queued') {
          const data = await ahaClient.api<{ events: StoredEvent[] }>('GET', `/api/sessions/${task.sessionId}/events`);
          if (live) setEvents(data.events);
        }
      } catch (e) { if (live) onToast((e as Error).message); }
      if (live && !task.finishedAt && task.status !== 'queued') timer = window.setTimeout(load, 1500);
    };
    void load();
    return () => { live = false; clearTimeout(timer); };
  }, [task?.taskId, task?.status, onToast]);

  const action = async (run: () => Promise<unknown>) => {
    setBusy(true);
    try { await run(); await refresh(); } catch (e) { onToast((e as Error).message); }
    finally { setBusy(false); }
  };

  const turnStart = events.findLastIndex(({ event }) => event.type === 'turn_start');
  const currentEvents = events.slice(Math.max(turnStart, 0));
  const approvals = currentEvents.flatMap(({ event }) => event.type === 'approval_request' &&
    !currentEvents.some(({ event: later }) => later.type === 'approval_resolved' && later.id === event.id) ? [event] : []);
  const list = (
    <div className="aha-task-list">
      <div className="aha-sidebar-actions">
        {!listHost && <button className="aha-btn aha-btn-primary aha-btn-sm" onClick={() => { setParent(undefined); setCreating(true); }}>+ 委派任务</button>}
        <button className="aha-btn aha-btn-sm" onClick={() => setAll(!all)}>{all ? '全部任务' : '当前范围'}</button>
      </div>
      {rows.filter((item) => all || ((!cwd || inWorkspace(cwd, item.cwd)) &&
        (!native || !nativeId || item.sourceSessionId === nativeId))).map((item) => (
        <button key={item.taskId} title={`${item.cwd}\n来源 ${item.sourceSessionId}`} type="button"
          className={`aha-task-row ${selected === item.taskId && !creating ? 'active' : ''}`}
          onClick={() => { setSelected(item.taskId); setCreating(false); }}>
          <span>{labels[item.status]} · {agents.find((a) => a.id === item.agentId)?.name ?? item.agentId}</span>
          <small>{item.effectiveModel ?? item.modelId} · {item.taskId.slice(0, 8)}{item.pendingApprovals ? ` · ${item.pendingApprovals} 项待审` : ''}</small>
        </button>
      ))}
      {(cursor ?? (cursor === undefined ? page?.nextCursor : null)) && <button className="aha-btn aha-btn-sm" onClick={() => void action(async () => {
        const data = await ahaClient.api<TaskPage>('GET', `/api/tasks?before=${cursor ?? page?.nextCursor}`);
        setHistory((old) => [...old, ...data.tasks]);
        setCursor(data.nextCursor);
      })}>更多任务</button>}
      {page && !rows.length && <small>暂无任务</small>}
    </div>
  );

  return (
    <section className="aha-task-panel">
      {listHost ? createPortal(list, listHost) : list}
      {error && <div className="aha-notice error" role="alert">{error}</div>}
      {creating ? (
        <form className="aha-task-form" onSubmit={(e) => {
          e.preventDefault();
          if (!agent || !allowed) return;
          void action(async () => {
            const next = await taskCall<TaskSummary>('delegate', {
              requestId, agentId: agent.id, cwd: workspace, modelId, effort, permissionMode: permission,
              parentTaskId: parent,
              sourceSessionId: parent ? undefined : native ? nativeId || 'native:unlinked' : source || 'workbench', prompt,
            });
            setPrompt(''); setRequestId(crypto.randomUUID()); setSelected(next.taskId); setCreating(false);
          });
        }}>
          <h2>委派任务</h2>
          {parent && <small>从任务 {parent.slice(0, 8)} 在新会话续跑</small>}
          {native && <label>来源会话<select className="aha-input" value={nativeId}
            onChange={(e) => setNativeId(e.target.value)}>
            <option value="">未指定</option>
            {nativeId && !nativeSessions.some((item) => item.conversationId === nativeId) && <option value={nativeId}>{nativeId}</option>}
            {nativeSessions.map((item) => <option key={item.conversationId} value={item.conversationId}>{item.title || item.conversationId}</option>)}
          </select></label>}
          <label>工作目录<input className="aha-input" required value={workspace} onChange={(e) => setWorkspace(e.target.value)} /></label>
          {page && !allowed && <div className="aha-notice">
            {page.settings.settingsError ?? '此目录尚未加入调度白名单。'}
            <button className="aha-btn aha-btn-sm" type="button" disabled={busy || !workspace.trim()}
              onClick={() => void action(async () => {
                await taskCall('workspace', { cwd: workspace });
              })}>允许此目录</button>
          </div>}
          <label>Agent<select className="aha-input" value={agent?.id ?? ''} onChange={(e) => {
            setAgentId(e.target.value); setModelId('default'); setEffort(undefined);
          }}>{catalog.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          <ModelPicker agent={agent} modelId={modelId} effort={effort} modelPrefs={modelPrefs} onToggleFavorite={onFavorite}
            onProbeAgent={onProbe} onChange={(model, level) => { setModelId(model); setEffort(level); }} />
          <label>权限模式<select className="aha-input" value={permission} onChange={(e) => setPermission(e.target.value as PermissionMode)}>
            <option value="ask">Ask · 需要审批时询问</option>
            <option value="auto-edit">Auto Edit · 自动批准编辑</option>
            <option value="yolo">YOLO · 自动批准子 Agent 工具请求</option>
          </select></label>
          <label>任务与必要上下文<textarea className="aha-input" rows={6} required value={prompt}
            onChange={(e) => { setPrompt(e.target.value); setRequestId(crypto.randomUUID()); }} /></label>
          <button className="aha-btn aha-btn-primary" disabled={busy || !agent || !allowed || !prompt.trim()}>派发任务</button>
        </form>
      ) : task ? (
        <div className="aha-task-form">
          <h2>{agents.find((a) => a.id === task.agentId)?.name ?? task.agentId} · {labels[task.status]}</h2>
          <small>{task.taskId} · {task.permissionMode}</small>
          <small>{task.cwd} · 来源 {task.sourceSessionId}</small>
          <small>所选模型 {task.modelId}{task.effort ? ` · ${task.effort}` : ''} · 实际模型 {
            task.effectiveModel ?? (!done ? session?.effectiveModel : undefined) ?? '等待 Agent 上报'
          }{task.effectiveEffort ? ` · ${task.effectiveEffort}` : ''}{task.startedAt ? ` · ${Math.round(((task.finishedAt ?? Date.now()) - task.startedAt) / 1000)} 秒` : ''}</small>
          {task.latestForSession && <label>{task.status === 'queued' ? '本轮模型' : '下一轮模型'}
            <ModelPicker agent={agents.find((a) => a.id === task.agentId)} modelPrefs={modelPrefs}
              modelId={task.nextModel?.modelId ?? task.modelId} effort={task.nextModel ? task.nextModel.effort : task.effort}
              onToggleFavorite={onFavorite} onProbeAgent={onProbe} disabled={busy}
              onChange={(model, level) => action(async () => { await ahaClient.api('PATCH', '/api/tasks/model', { taskId: task.taskId, modelId: model, effort: level }); })} />
          </label>}
          {approvals.map((approval) => (
            <div className="aha-notice" key={approval.id}>
              <strong>{approval.title}</strong>
              {approval.input !== undefined && <pre>{JSON.stringify(approval.input, null, 2)}</pre>}
              {approval.options.map((option) => <button key={option.id} className="aha-btn aha-btn-sm" disabled={busy}
                onClick={() => void action(() => ahaClient.approveAction(task.sessionId, approval.id, option.id))}>{option.name}</button>)}
              <button className="aha-btn aha-btn-sm" disabled={busy} onClick={() => void action(() => ahaClient.approveAction(task.sessionId, approval.id, null))}>拒绝</button>
            </div>
          ))}
          {!done && <button className="aha-btn" disabled={busy || task.status === 'cancelling'}
            onClick={() => void action(async () => { await taskCall('aha_task_cancel', { taskId: task.taskId }); })}>取消任务</button>}
          {result?.error && <div className="aha-notice error">{result.error}</div>}
          {done && result?.error && <button className="aha-btn aha-btn-sm" onClick={() => {
            setParent(task.taskId);
            setWorkspace(task.cwd);
            setAgentId(task.agentId);
            setModelId(task.nextModel?.modelId ?? task.modelId);
            setEffort(task.nextModel ? task.nextModel.effort : task.effort);
            setPrompt('');
            setRequestId(crypto.randomUUID());
            setCreating(true);
          }}>在新会话续跑</button>}
          {(result?.text || currentEvents.some(({ event }) => event.type === 'text_delta')) && <pre className="aha-task-output">{
            result?.text ?? currentEvents.map(({ event }) => event.type === 'text_delta' ? event.text : '').join('')
          }</pre>}
          {!done && currentEvents.some(({ event }) => event.type === 'tool_start') &&
            <details><summary>本轮活动</summary>{currentEvents.flatMap(({ seq, event }) => event.type === 'tool_start' ? [<p key={seq}>{event.title}</p>] : [])}</details>}
          {result?.truncated && <small>结果已达到显示上限</small>}
          {native && result?.text && ahaClient.canUpdateContext && <button className="aha-btn aha-btn-sm"
            onClick={() => void action(async () => {
              const sent = await ahaClient.sendContextToAntigravity(result.text);
              if (!sent.ok) throw new Error(sent.reason);
            })}>发送结论到原生对话</button>}
          {done && task.latestForSession && session && <form className="aha-task-form" onSubmit={(e) => {
            e.preventDefault();
            void action(async () => {
              const next = await taskCall<TaskSummary>('continue', { taskId: task.taskId, requestId: followId, prompt: follow });
              setSelected(next.taskId);
            });
          }}>
            <label>续接消息<textarea className="aha-input" rows={3} required value={follow}
              onChange={(e) => { setFollow(e.target.value); setFollowId(crypto.randomUUID()); }} /></label>
            <button className="aha-btn aha-btn-primary" disabled={busy || !follow.trim()}>继续会话</button>
          </form>}
        </div>
      ) : <p>选择一个子任务，或委派新任务。</p>}
    </section>
  );
}
