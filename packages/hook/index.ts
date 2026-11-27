import { looksLikeQuotaError } from '../daemon/handoff.ts';
import { atomicWriteJson, nativeSessionsPath, readJson } from '../daemon/paths.ts';

interface NativeEntry {
  conversationId: string;
  cwd?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  lastUserInput?: string;
  updatedAt: number;
  quotaExhausted?: boolean;
  lastError?: string;
}

const MAX_ENTRIES = 30;

function readStdin(timeoutMs = 1500): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.on('data', (d) => chunks.push(typeof d === 'string' ? Buffer.from(d, 'utf8') : (d as Buffer)));
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
  });
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function strArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim());
  return out.length ? out : undefined;
}

async function main(): Promise<void> {
  try {
    const raw = (await readStdin()).trim();
    if (raw) {
      let payload: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
      } catch {
        payload = null;
      }

      if (payload) {
        const conversationId = str(payload.conversationId ?? payload.conversation_id);
        if (conversationId) {
          const workspacePaths = strArray(payload.workspacePaths ?? payload.workspace_paths);
          const cwd = str(payload.cwd) ?? workspacePaths?.[0];
          const transcriptPath = str(payload.transcriptPath ?? payload.transcript_path);
          const lastUserInput = str(payload.lastUserInput ?? payload.last_user_input);
          const terminationReason = str(payload.terminationReason ?? payload.termination_reason);
          const errorVal = payload.error;
          const errorText =
            typeof errorVal === 'string'
              ? str(errorVal)
              : errorVal && typeof errorVal === 'object'
                ? str((errorVal as Record<string, unknown>).message ?? JSON.stringify(errorVal))
                : undefined;

          const quotaExhausted = looksLikeQuotaError(errorText) || looksLikeQuotaError(terminationReason);

          const file = nativeSessionsPath();
          const current = readJson<Record<string, NativeEntry>>(file, {});
          const prev = current[conversationId];

          current[conversationId] = {
            conversationId,
            cwd: cwd ?? prev?.cwd,
            workspacePaths: workspacePaths ?? prev?.workspacePaths,
            transcriptPath: transcriptPath ?? prev?.transcriptPath,
            lastUserInput: lastUserInput ? lastUserInput.slice(0, 500) : prev?.lastUserInput,
            updatedAt: Date.now(),
            quotaExhausted,
            lastError: errorText ? errorText.slice(0, 500) : terminationReason && quotaExhausted ? terminationReason.slice(0, 500) : undefined,
          };

          const trimmedEntries = Object.values(current)
            .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
            .slice(0, MAX_ENTRIES);

          const next: Record<string, NativeEntry> = {};
          for (const e of trimmedEntries) {
            next[e.conversationId] = e;
          }

          atomicWriteJson(file, next);
        }
      }
    }
  } catch {
    /* Stop hook must never block or fail Antigravity */
  } finally {
    process.stdout.write('{}\n');
    process.exit(0);
  }
}

void main();
