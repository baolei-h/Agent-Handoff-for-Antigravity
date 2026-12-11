import { z } from 'zod';

const id = z.string().trim().min(1).max(160);
const target = z.object({ taskId: id }).strict();
const prompt = z.string().trim().min(1).max(32_768);
const timeout = z.int().min(100).max(3_600_000).optional();
const context = z.string().trim().max(16_384).optional();
export const taskModelSchema = z.object({ taskId: id, modelId: id, effort: id.optional() }).strict();
export const permissionModeSchema = z.enum(['ask', 'auto-edit', 'yolo']);
export const agentLaunchDefaultsSchema = z.object({
  modelId: id,
  effort: id.optional(),
  permissionMode: permissionModeSchema,
  allowMcpPermissions: z.boolean(),
}).strict();
const requestId = id.describe('Unique request key. Reuse the exact key and arguments only when retrying this request.');
const stop = 'Terminal states are succeeded, failed, cancelled, timed_out and interrupted.';

export const taskTools = {
  aha_list_agents: {
    description: 'List installed agents, launch defaults for MCP delegation, supported model IDs, and allowed roots. The cap concerns distinct Agent IDs. Any number of CodeBuddy jobs may run on independent directories. Overlapping directories serialize. Use aha_run_start for one coordinated run.',
    schema: z.object({}).strict(),
  },
  aha_delegate: {
    description: 'Queue a focused subtask asynchronously. Supply only needed context, an allowed absolute workspace directory, and a source session ID or parent task ID. Omit modelId, effort and permissionMode to use user-configured defaults. Only override the model if requested by the user. A permission override can only narrow authorization. Returns taskId and sessionId immediately.',
    schema: z.object({
      requestId,
      agentId: id,
      cwd: z.string().trim().min(1).max(4096),
      prompt,
      context,
      sourceSessionId: id.optional(),
      parentTaskId: id.optional(),
      modelId: id.optional(),
      effort: id.optional(),
      permissionMode: permissionModeSchema.optional(),
      timeoutMs: timeout,
    }).strict(),
  },
  aha_task_status: {
    description: `Get a task's lifecycle state and pending approval count. ${stop}`,
    schema: target,
  },
  aha_task_wait: {
    description: `Wait briefly for completion or a pending user approval. If still active, call again as needed. ${stop}`,
    schema: target.extend({ waitMs: z.int().min(0).max(20_000).optional() }),
  },
  aha_task_result: {
    description: 'Fetch the bounded final answer or failure details for a terminal task. Follow nextOffset to fetch additional answer text.',
    schema: target.extend({ offset: z.int().min(0).max(65_536).optional() }),
  },
  aha_task_cancel: {
    description: 'Cancel a queued or active task. Cancellation can take a moment while the child process stops. Repeated requests are safe.',
    schema: target,
  },
  aha_task_continue: {
    description: 'Queue a follow-up turn in a terminal task’s worker session using a new task ID and request key. Send only the follow-up and necessary new context.',
    schema: target.extend({ requestId, prompt, context, timeoutMs: timeout }),
  },
  aha_task_message: {
    description: 'Add an instruction to a queued or running task in the same session and under the same task ID. Queue waits for the current turn. Interrupt requests cancellation of the current turn before sending the priority instruction. The task and its collaboration node stay active until the accepted instructions are handled.',
    schema: target.extend({ requestId, prompt, mode: z.enum(['queue', 'interrupt']).default('queue') }),
  },
  aha_task_withdraw: {
    description: 'Withdraw an instruction that is still queued. An instruction already being sent or interrupting a turn cannot be withdrawn.',
    schema: target.extend({ messageId: id }),
  },
  aha_task_observe: {
    description: 'Read a bounded page of task progress, including public stage reports, plan and tool status, and counts of pending instructions. Pass nextCursor as after to advance. Use aha_task_result for final text and AHA Workbench for approval details.',
    schema: target.extend({ after: z.int().min(0).optional(), limit: z.int().min(1).max(24).optional() }),
  },
};

export type TaskToolName = keyof typeof taskTools;
export function isTaskTool(name: string): name is TaskToolName {
  return Object.hasOwn(taskTools, name);
}
