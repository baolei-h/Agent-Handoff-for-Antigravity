import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { runTools, type RunToolName, type RunInput, type RunNode, type RunRecord, type RunView } from '../shared/run-types.ts';
import type { Store } from './db.ts';
import type { TaskScheduler } from './task-scheduler.ts';
import { HttpError } from './sessions.ts';

type RunStep = Extract<RunInput, { kind: 'pipeline' }>['implement'];

const git = promisify(execFile);
const inside = (root: string, item: string) => {
  const relative = path.relative(root, item);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const roles = {
  analysis: 'Analyze the requested focus independently. Return concrete findings and relative file references. Keep changes out of the primary workspace.',
  summary: 'Synthesize the independent analysis reports into one answer. Identify agreement, conflicts and open questions.',
  implement: 'Implement the requested change in this workspace. Report exactly what changed and what to verify.',
  review: 'Review the implementation and report findings and evidence. Preserve the implementation.',
  verify: 'Verify the implementation using the review and implementation reports. Report which checks passed or failed.',
};

async function analysisCopies(tasks: TaskScheduler, cwd: string, count: number): Promise<string[]> {
  const files = await git('git', ['ls-files', '-z'], { cwd, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
    .then(({ stdout }) => [...new Set(stdout.split('\0').filter(Boolean))])
    .catch(() => { throw new HttpError(400, 'Use a Git workspace or specify an approved independent directory for each analyst'); });
  if (!files.length) throw new HttpError(400, 'The Git workspace has no tracked files to copy');
  const root = tasks.checkWorkspace(await fs.mkdtemp(path.join(cwd, '.aha-analysis-')));
  if (!inside(cwd, root) || root === cwd) throw new HttpError(403, 'Analysis copy must stay inside the approved workspace');
  const first = tasks.checkWorkspace(await fs.mkdir(path.join(root, 'analyst-1')).then(() => path.join(root, 'analyst-1')));
  for (const file of files) {
    const source = path.resolve(cwd, file);
    if (!inside(cwd, source)) continue;
    const real = await fs.realpath(source).catch(() => null);
    if (!real || !inside(cwd, real)) continue;
    const metadata = await fs.lstat(source).catch(() => null);
    if (!metadata?.isFile()) continue;
    const target = path.resolve(first, file);
    if (!inside(first, target)) continue;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(source, target);
  }
  const results = [first];
  for (let i = 1; i < count; i++) {
    const target = path.join(root, `analyst-${i + 1}`);
    await fs.mkdir(target);
    const verified = tasks.checkWorkspace(target);
    if (!inside(root, verified)) throw new HttpError(403, 'Analysis copy path changed');
    await fs.cp(first, verified, { recursive: true });
    results.push(verified);
  }
  return results;
}

export class Collaboration {
  private closed = false;
  private scheduled = false;
  private readonly starts = new Map<string, { signature: string; promise: Promise<RunView> }>();

  constructor(private readonly store: Store, private readonly tasks: TaskScheduler) {
    tasks.watchChanges(() => this.schedule());
  }

  close(): void { this.closed = true; }

  schedule(): void {
    if (this.closed || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (!this.closed) this.pump();
    });
  }

  list(): RunView[] { return this.store.listRuns().map((run) => this.view(run)); }

  async call(name: RunToolName, input: unknown, local = false): Promise<RunView> {
    if (this.closed) throw new HttpError(503, 'Collaboration scheduler is stopping');
    if (name === 'aha_run_start') {
      const parsed = runTools.aha_run_start.schema.safeParse(input);
      if (!parsed.success) throw new HttpError(400, parsed.error.message);
      return this.start(parsed.data, local);
    }
    if (name === 'aha_run_retry') {
      const parsed = runTools.aha_run_retry.schema.safeParse(input);
      if (!parsed.success) throw new HttpError(400, parsed.error.message);
      const run = this.get(parsed.data.runId);
      const node = run.nodes.find(({ id }) => id === parsed.data.nodeId);
      if (!node || ['cancelled','cancelling'].includes(run.status) ||
        !['failed', 'timed_out', 'interrupted'].includes(this.state(node))) {
        throw new HttpError(409, 'Only a failed node in a non-cancelled collaboration run can be retried');
      }
      if (!local || node.local === false) this.tasks.checkMcpPermission(node.agentId, node.permissionMode ?? 'ask');
      if (!local) node.local = false;
      node.attempt++;
      node.taskId = undefined;
      node.error = undefined;
      if (parsed.data.modelId) node.modelId = parsed.data.modelId;
      if (parsed.data.modelId || parsed.data.effort) node.effort = parsed.data.effort;
      run.status = 'running';
      this.store.saveRun(run);
      this.schedule();
      return this.view(run);
    }
    const parsed = runTools[name].schema.safeParse(input);
    if (!parsed.success) throw new HttpError(400, parsed.error.message);
    const run = this.get(parsed.data.runId);
    if (name === 'aha_run_cancel' && run.status === 'running') {
      run.status = 'cancelling';
      this.store.saveRun(run);
      this.schedule();
    }
    return this.view(run);
  }

  private get(id: string): RunRecord {
    const run = this.store.findRun(id);
    if (!run) throw new HttpError(404, 'Collaboration run not found');
    return run;
  }

  private async start(input: RunInput, local: boolean): Promise<RunView> {
    const signature = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const previous = this.store.findRun(input.requestId, true);
    const inFlight = this.starts.get(input.requestId);
    if ((previous && previous.signature !== signature) || (inFlight && inFlight.signature !== signature)) {
      throw new HttpError(409, 'requestId already used for another run');
    }
    if (previous) return this.view(previous);
    if (inFlight) return inFlight.promise;
    const promise = this.create(input, signature, local);
    this.starts.set(input.requestId, { signature, promise });
    try { return await promise; } finally { this.starts.delete(input.requestId); }
  }

  private async create(input: RunInput, signature: string, local: boolean): Promise<RunView> {
    const cwd = this.tasks.checkWorkspace(input.cwd);
    const run: RunRecord = {
      runId: randomUUID(), requestId: input.requestId, signature, kind: input.kind, cwd,
      sourceSessionId: input.sourceSessionId, prompt: input.prompt, createdAt: Date.now(), status: 'running', nodes: [],
    };
    const node = (id: string, role: RunNode['role'], spec: RunStep,
      dependsOn: string[], workingDir = cwd): RunNode => ({
      id, role, ...spec, local,
      cwd: this.tasks.checkWorkspace(spec.cwd ?? workingDir), dependsOn, attempt: 1,
    });
    if (input.kind === 'parallel') {
      const explicit = input.analysts.every((item) => item.cwd);
      if (!explicit && input.analysts.some((item) => item.cwd)) throw new HttpError(400, 'Specify directories for all analysts or omit all');
      const analysts = input.analysts.map((spec) => ({ ...spec, ...this.tasks.resolveLaunch(spec, local) }));
      const summary = { ...input.summary, ...this.tasks.resolveLaunch(input.summary, local) };
      const dirs = explicit ? analysts.map((item) => this.tasks.checkWorkspace(item.cwd!)) :
        await analysisCopies(this.tasks, cwd, input.analysts.length);
      if (dirs.some((dir, i) => dirs.slice(0, i).some((other) => inside(dir, other) || inside(other, dir)))) {
        throw new HttpError(400, 'Parallel analysis requires independent approved directories');
      }
      run.nodes = analysts.map((spec, i) => node(`analyst-${i + 1}`, 'analysis', spec, [], dirs[i]));
      run.nodes.push(node('summary', 'summary', summary, run.nodes.map(({ id }) => id)));
    } else {
      const steps = [input.implement, input.review, input.verify];
      if (steps.some((step) => step.cwd && path.relative(cwd, this.tasks.checkWorkspace(step.cwd)))) {
        throw new HttpError(400, 'Implement, review and verify must share the run workspace');
      }
      run.nodes = [
        node('implement', 'implement', { ...input.implement, ...this.tasks.resolveLaunch(input.implement, local) }, []),
        node('review', 'review', { ...input.review, ...this.tasks.resolveLaunch(input.review, local) }, ['implement']),
        node('verify', 'verify', { ...input.verify, ...this.tasks.resolveLaunch(input.verify, local) }, ['implement', 'review']),
      ];
    }
    if (this.closed) throw new HttpError(503, 'Collaboration scheduler is stopping');
    this.store.saveRun(run);
    this.schedule();
    return this.view(run);
  }

  private state(node: RunNode): string {
    return node.error ? 'failed' : node.taskId ? this.store.getTask(node.taskId)?.status ?? 'failed' : 'pending';
  }

  private view(run: RunRecord): RunView {
    const { prompt, signature: _signature, requestId: _requestId, ...info } = run;
    return {
      ...info, title: prompt.replace(/\s+/g, ' ').slice(0, 100),
      nodes: run.nodes.map((node) => {
        const stored = node.taskId ? this.store.getTask(node.taskId) : undefined;
        const status = this.state(node);
        return {
          ...node, status: status === 'pending' && run.status === 'failed' ? 'blocked'
            : status === 'pending' && ['cancelling', 'cancelled'].includes(run.status) ? 'cancelled' : status,
          pendingApprovals: stored?.summary.pendingApprovals ?? 0,
          effectiveModel: stored?.summary.effectiveModel,
          effectiveEffort: stored?.summary.effectiveEffort,
          sessionId: stored?.sessionId, result: stored?.result?.text.slice(0, 700),
          error: node.error ?? stored?.result?.error,
        };
      }),
    };
  }

  private pump(): void {
    for (const run of this.store.listRuns(true)) {
      const busy = () => run.nodes.some((node) => ['queued', 'running', 'waiting_approval', 'cancelling'].includes(this.state(node)));
      if (run.status === 'cancelling') {
        for (const node of run.nodes) if (node.taskId) this.tasks.cancelTask(node.taskId);
        if (!busy()) run.status = 'cancelled';
        this.store.saveRun(run);
        continue;
      }
      for (const node of run.nodes) {
        if (this.state(node) !== 'pending') continue;
        const predecessors = node.dependsOn.map((key) => run.nodes.find(({ id }) => id === key)!);
        if (!predecessors.every((item) => this.state(item) === 'succeeded')) continue;
        const reports = predecessors.map((item) => `${item.id}: ${this.store.getTask(item.taskId!)?.result?.text.slice(0, node.role === 'summary' ? 500 : 4500) ?? ''}`);
        try {
          const task = this.tasks.delegateRunNode({
            requestId: `run-${run.runId}-${node.id}-${node.attempt}`, agentId: node.agentId, cwd: node.cwd,
            sourceSessionId: run.sourceSessionId,
            modelId: node.modelId, effort: node.effort, permissionMode: node.permissionMode,
            prompt: `${roles[node.role]}\n\n${run.prompt}${node.focus ? `\nFocus: ${node.focus}` : ''}`,
            context: reports.length ? reports.join('\n\n').slice(0, 16_000) : undefined,
          }, node.local === true);
          node.taskId = task.taskId;
        } catch (error) {
          node.error = (error as Error).message.slice(0, 1500);
        }
        this.store.saveRun(run);
      }
      if (!busy()) {
        run.status = run.nodes.every((node) => this.state(node) === 'succeeded') ? 'succeeded' : 'failed';
        this.store.saveRun(run);
      }
    }
  }
}
