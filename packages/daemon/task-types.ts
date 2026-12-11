import type { PermissionMode, StoredEvent } from '../shared/types.ts';

export type TaskStatus =
  | 'queued' | 'running' | 'waiting_approval' | 'cancelling'
  | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted';

export interface TaskSummary {
  taskId: string;
  sessionId: string;
  parentTaskId?: string;
  continuedFromTaskId?: string;
  sourceSessionId: string;
  agentId: string;
  cwd: string;
  modelId: string;
  effort?: string;
  permissionMode: PermissionMode;
  mcpPermission?: boolean;
  effectiveModel?: string;
  effectiveEffort?: string;
  status: TaskStatus;
  timeoutMs: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  pendingApprovals: number;
}

export interface TaskModel {
  modelId: string;
  effort?: string;
}

export interface ManagedTask extends TaskSummary {
  nextModel?: TaskModel;
  latestForSession: boolean;
  archived?: boolean;
}

export interface TaskResult {
  text: string;
  truncated: boolean;
  stopReason?: string;
  error?: string;
}

export interface TaskMessage {
  messageId: string;
  requestId: string;
  fingerprint: string;
  text: string;
  createdAt: number;
  mcpPermission?: boolean;
  status: 'queued' | 'interrupting' | 'sending' | 'processed' | 'withdrawn' | 'not_sent' | 'incomplete';
}

export interface TaskActivity {
  task: TaskSummary;
  events: StoredEvent[];
  nextCursor: number;
  hasMore: boolean;
  messages: Omit<TaskMessage, 'requestId' | 'fingerprint' | 'mcpPermission'>[];
  preview: string;
}

export interface TaskRecord {
  taskId: string;
  requestId: string;
  fingerprint: string;
  sessionId: string;
  status: TaskStatus;
  summary: TaskSummary;
  prompt?: string;
  fromSeq?: number;
  throughSeq?: number;
  result?: TaskResult;
  messages?: TaskMessage[];
}
