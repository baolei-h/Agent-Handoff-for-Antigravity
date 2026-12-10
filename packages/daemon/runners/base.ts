import type { ApprovalOption, ModelOption, PermissionMode, SlashCommand, StreamEvent } from '../../shared/types.ts';

export interface StartOptions {
  cwd: string;
  /** 'default' = do not override the agent's own (Magpie-managed) model. */
  modelId: string;
  effort?: string;
  rawModelId?: string;
  effortConfigId?: string;
  permissionMode: PermissionMode;
  scheduled?: boolean;
  /** External session id to resume (ACP session/load, claude --resume). */
  resumeId?: string;
}

export interface StartInfo {
  externalSessionId?: string;
  models: ModelOption[];
  currentModelId?: string;
  currentEffort?: string;
  agentInfo?: { name?: string; title?: string; version?: string };
  commands: SlashCommand[];
  resumed?: boolean;
  supportsImages?: boolean;
}

export interface PromptImage {
  type: 'image';
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  data: string;
}

export interface SetModelOptions {
  modelId: string;
  rawModelId: string;
  effort?: string;
  effortConfigId?: string;
}

export interface SetModelResult {
  effectiveModel?: string;
  effectiveEffort?: string;
}

export interface RunnerHooks {
  emit(ev: StreamEvent): void;
  onExternalSessionId?(id: string): void;
  onEffectiveModel?(model: string, effort?: string): void;
  onExit?(code: number | null, stderrTail: string): void;
}

export interface Runner {
  start(opts: StartOptions): Promise<StartInfo>;
  /** Resolves when the turn has finished (events were emitted along the way). */
  prompt(text: string, images?: PromptImage[]): Promise<void>;
  setModel(opts: SetModelOptions): Promise<SetModelResult>;
  cancel(): Promise<void>;
  resolveApproval(id: string, optionId: string | null): void;
  dispose(): Promise<void>;
  readonly alive: boolean;
}

/**
 * Decide whether a permission request is auto-approved under the session's permission mode.
 * Returns the option id to pick, or undefined if the user must decide.
 */
export function autoApprove(mode: PermissionMode, kind: string | undefined, options: ApprovalOption[]): string | undefined {
  const allow =
    options.find((o) => o.kind === 'allow_once') ||
    options.find((o) => o.kind === 'allow_always') ||
    options.find((o) => /allow|yes|approve|accept/i.test(o.name));
  if (!allow) return undefined;
  if (mode === 'yolo') return allow.id;
  if (mode === 'auto-edit' && kind && ['read', 'edit', 'search', 'think', 'move'].includes(kind)) return allow.id;
  return undefined;
}

export class RingBuffer {
  private s = '';
  constructor(private max = 4000) {}
  push(chunk: string) {
    this.s = (this.s + chunk).slice(-this.max);
  }
  get text() {
    return this.s.trim();
  }
}

export function truncate(s: string, n = 6000): string {
  return s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more chars)` : s;
}
