import type { ApprovalOption, SlashCommand, StoredEvent } from '../../../shared/types.ts';

export type TimelineItem =
  | { kind: 'user'; key: string; text: string; ts: number }
  | { kind: 'assistant'; key: string; text: string; ts: number }
  | { kind: 'thought'; key: string; text: string; ts: number }
  | {
      kind: 'tool';
      key: string;
      id: string;
      title: string;
      toolKind?: string;
      status: string;
      input?: unknown;
      output?: string;
      ts: number;
    }
  | {
      kind: 'approval';
      key: string;
      id: string;
      title: string;
      approvalKind?: string;
      input?: unknown;
      options: ApprovalOption[];
      resolved?: { optionId: string | null; auto?: boolean };
      ts: number;
    }
  | {
      kind: 'plan';
      key: string;
      entries: { content: string; status?: string; priority?: string }[];
      ts: number;
    }
  | { kind: 'notice'; key: string; level: 'info' | 'error'; message: string; ts: number };

export interface DerivedChatState {
  items: TimelineItem[];
  commands: SlashCommand[];
  pendingApprovals: number;
  lastAssistantText: string;
}

export function deriveChatState(events: StoredEvent[]): DerivedChatState {
  const items: TimelineItem[] = [];
  const toolIndex = new Map<string, number>();
  const approvalIndex = new Map<string, number>();
  let commands: SlashCommand[] = [];
  let lastAssistantText = '';

  for (const stored of events) {
    const ev = stored.event;
    const key = `ev-${stored.seq}`;

    switch (ev.type) {
      case 'turn_start': {
        items.push({ kind: 'user', key, text: ev.text, ts: stored.ts });
        break;
      }

      case 'text_delta': {
        const last = items[items.length - 1];
        if (last && last.kind === 'assistant') {
          last.text += ev.text;
          lastAssistantText = last.text;
        } else {
          items.push({ kind: 'assistant', key, text: ev.text, ts: stored.ts });
          lastAssistantText = ev.text;
        }
        break;
      }

      case 'thought_delta': {
        const last = items[items.length - 1];
        if (last && last.kind === 'thought') {
          last.text += ev.text;
        } else {
          items.push({ kind: 'thought', key, text: ev.text, ts: stored.ts });
        }
        break;
      }

      case 'tool_start': {
        const idx = toolIndex.get(ev.id);
        if (idx !== undefined) {
          const existing = items[idx];
          if (existing && existing.kind === 'tool') {
            existing.title = ev.title || existing.title;
            if (ev.input !== undefined) existing.input = ev.input;
            if (ev.kind) existing.toolKind = ev.kind;
            break;
          }
        }
        toolIndex.set(ev.id, items.length);
        items.push({
          kind: 'tool',
          key,
          id: ev.id,
          title: ev.title || ev.id,
          toolKind: ev.kind,
          status: 'running',
          input: ev.input,
          ts: stored.ts,
        });
        break;
      }

      case 'tool_update': {
        const idx = toolIndex.get(ev.id);
        if (idx !== undefined) {
          const existing = items[idx];
          if (existing && existing.kind === 'tool') {
            if (ev.status) existing.status = ev.status;
            if (ev.title) existing.title = ev.title;
            if (ev.output !== undefined) {
              existing.output = existing.output ? `${existing.output}\n${ev.output}` : ev.output;
            }
            break;
          }
        }
        toolIndex.set(ev.id, items.length);
        items.push({
          kind: 'tool',
          key,
          id: ev.id,
          title: ev.title || ev.id,
          status: ev.status || 'completed',
          output: ev.output,
          ts: stored.ts,
        });
        break;
      }

      case 'approval_request': {
        const idx = approvalIndex.get(ev.id);
        if (idx !== undefined) {
          const existing = items[idx];
          if (existing && existing.kind === 'approval') {
            existing.title = ev.title || existing.title;
            existing.options = ev.options;
            break;
          }
        }
        approvalIndex.set(ev.id, items.length);
        items.push({
          kind: 'approval',
          key,
          id: ev.id,
          title: ev.title,
          approvalKind: ev.kind,
          input: ev.input,
          options: ev.options,
          ts: stored.ts,
        });
        break;
      }

      case 'approval_resolved': {
        const idx = approvalIndex.get(ev.id);
        if (idx !== undefined) {
          const existing = items[idx];
          if (existing && existing.kind === 'approval') {
            existing.resolved = { optionId: ev.optionId, auto: ev.auto };
          }
        }
        break;
      }

      case 'plan': {
        items.push({ kind: 'plan', key, entries: ev.entries, ts: stored.ts });
        break;
      }

      case 'commands': {
        commands = ev.commands;
        break;
      }

      case 'error': {
        items.push({ kind: 'notice', key, level: 'error', message: ev.message, ts: stored.ts });
        break;
      }

      case 'info': {
        items.push({ kind: 'notice', key, level: 'info', message: ev.message, ts: stored.ts });
        break;
      }

      case 'status':
      case 'turn_done':
        break;
    }
  }

  let pendingApprovals = 0;
  for (const item of items) {
    if (item.kind === 'approval' && !item.resolved) pendingApprovals += 1;
  }

  return { items, commands, pendingApprovals, lastAssistantText };
}
