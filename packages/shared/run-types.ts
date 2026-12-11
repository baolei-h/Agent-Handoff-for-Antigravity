import { z } from 'zod';
import { permissionModeSchema } from './task-tools.ts';
import type { PermissionMode } from './types.ts';

const id = z.string().trim().min(1).max(160);
const cwd = z.string().trim().min(1).max(4096);
const step = z.object({
  agentId: id,
  modelId: id.optional(),
  effort: id.optional(),
  permissionMode: permissionModeSchema.optional(),
  cwd: cwd.optional(),
  focus: z.string().trim().max(2048).optional(),
}).strict();

export const runStartSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('parallel'), requestId: id, sourceSessionId: id, cwd,
    prompt: z.string().trim().min(1).max(12_000),
    analysts: z.array(step).min(2),
    summary: step,
  }).strict(),
  z.object({
    kind: z.literal('pipeline'), requestId: id, sourceSessionId: id, cwd,
    prompt: z.string().trim().min(1).max(12_000),
    implement: step, review: step, verify: step,
  }).strict(),
]);
export type RunInput = z.infer<typeof runStartSchema>;
export const runTools = {
  aha_run_start: { schema: runStartSchema, description: 'Start a persistent parallel-analysis and synthesis run, or an implement → review → verify run. Each node inherits its Agent’s user-configured model, thinking effort and authorized permission mode. Omit these fields to use the defaults. A permission override can only narrow authorization. For parallel analysis supply distinct approved analyst directories or omit them all to make independent Git project copies inside the approved workspace.' },
  aha_run_status: { schema: z.object({ runId: id }).strict(), description: 'Read run status, dependencies, approval counts and brief node result previews. Use each task ID to get the full result.' },
  aha_run_cancel: { schema: z.object({ runId: id }).strict(), description: 'Cancel a collaboration run and stop its active tasks.' },
  aha_run_retry: { schema: z.object({ runId: id, nodeId: id, modelId: id.optional(), effort: id.optional() }).strict(), description: 'Retry one failed node in a fresh worker session. Completed nodes are retained and eligible dependent nodes resume on success.' },
};
export type RunToolName = keyof typeof runTools;
export function isRunTool(name: string): name is RunToolName { return Object.hasOwn(runTools, name); }

export type RunState = 'running' | 'succeeded' | 'failed' | 'cancelling' | 'cancelled';
export type RunRole = 'analysis' | 'summary' | 'implement' | 'review' | 'verify';
export interface RunNode {
  id: string;
  role: RunRole;
  agentId: string;
  modelId?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  local?: boolean;
  focus?: string;
  cwd: string;
  dependsOn: string[];
  attempt: number;
  taskId?: string;
  error?: string;
}
export interface RunRecord {
  runId: string;
  requestId: string;
  signature: string;
  kind: RunInput['kind'];
  sourceSessionId: string;
  cwd: string;
  prompt: string;
  createdAt: number;
  status: RunState;
  nodes: RunNode[];
}
export interface RunView extends Omit<RunRecord, 'prompt' | 'signature' | 'requestId' | 'nodes'> {
  title: string;
  nodes: Array<RunNode & {
    status: string;
    pendingApprovals: number;
    result?: string;
    sessionId?: string;
    effectiveModel?: string;
    effectiveEffort?: string;
  }>;
}
