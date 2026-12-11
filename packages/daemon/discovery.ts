import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentDescriptor,
  AgentLaunchDefaults,
  CustomAgentConfig,
  CustomAgentTestResult,
  ModelOption,
  PermissionMode,
  SlashCommand,
} from '../shared/types.ts';
import { agentLaunchDefaultsSchema } from '../shared/task-tools.ts';
import type { Store } from './db.ts';
import {
  CLAUDE_EFFORTS,
  groupModels,
  parseRawModelAndEffort,
  resolveModelSelectionFromList,
  type ResolvedModelSelection,
} from './models.ts';
import { atomicWriteJson, modelCachePath, probeCwd, readJson } from './paths.ts';
import { AcpRunner } from './runners/acp-runner.ts';
import { ClaudeRunner } from './runners/claude-runner.ts';
import type { Runner, RunnerHooks } from './runners/base.ts';
import { launchFor, runOnce, type LaunchSpec } from './win-proc.ts';

export interface AgentDef {
  id: string;
  name: string;
  protocol: 'acp' | 'claude-stream';
  /** Executable that is launched for the protocol. */
  exec: string;
  args?: string[];
  /** Executable used just to read a version string. */
  versionExec?: string;
  installHint?: string;
  isCustom?: boolean;
  env?: Record<string, string>;
  defaultPermissionMode?: PermissionMode;
}

const DEFS: AgentDef[] = [
  { id: 'claude', name: 'Claude Code', protocol: 'claude-stream', exec: 'claude', versionExec: 'claude' },
  { id: 'codex', name: 'Codex', protocol: 'acp', exec: 'codex-acp', versionExec: 'codex', installHint: 'npm i -g @agentclientprotocol/codex-acp' },
  { id: 'codebuddy', name: 'CodeBuddy', protocol: 'acp', exec: 'codebuddy', args: ['--acp'], versionExec: 'codebuddy' },
  { id: 'hermes', name: 'Hermes Agent', protocol: 'acp', exec: 'hermes', args: ['acp'], versionExec: 'hermes' },
  { id: 'pi', name: 'Pi', protocol: 'acp', exec: 'pi-acp', versionExec: 'pi', installHint: 'npm i -g pi-acp' },
];

export const BUILTIN_AGENT_IDS = new Set(DEFS.map((d) => d.id));
const VALID_PERMISSIONS = new Set<PermissionMode>(['ask', 'auto-edit', 'yolo']);
const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

const MODEL_CACHE_SCHEMA_VERSION = 4;

interface CacheEntry {
  schemaVersion?: number;
  models: ModelOption[];
  defaultModelId?: string;
  commands: SlashCommand[];
  probedAt: number;
  error?: string;
  supportsImages?: boolean;
}

const CACHE_TTL_MS = 6 * 3600 * 1000;

function badRequest(message: string): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = 400;
  return err;
}

function isExistingDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Read-only: model picker entries from Claude Code's settings (never exposes env / tokens). */
function claudeModels(): { models: ModelOption[]; def?: string } {
  const out: ModelOption[] = [];
  let def: string | undefined;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8'));
    def = typeof s.model === 'string' ? s.model : undefined;
    const opts = s?.modelPicker?.options;
    if (Array.isArray(opts)) {
      for (const o of opts) {
        if (typeof o === 'string') out.push({ id: o, name: o });
        else if (o && typeof o === 'object') {
          const id = String(o.value ?? o.id ?? o.model ?? o.name ?? '');
          if (id) out.push({ id, name: String(o.label ?? o.name ?? id), description: o.description ? String(o.description) : undefined });
        }
      }
    }
  } catch {
    /* ignore */
  }
  if (!out.length) for (const id of ['sonnet', 'opus', 'haiku']) out.push({ id, name: id });
  const seen = new Set<string>();
  const deduped = out
    .filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)))
    .map((m) => ({
      ...m,
      efforts: CLAUDE_EFFORTS.map((e) => ({ ...e })),
      defaultEffort: 'medium',
    }));
  return { models: groupModels(deduped), def: def ? parseRawModelAndEffort(def).baseId : undefined };
}

function dedupeModels(list: ModelOption[]): ModelOption[] {
  const seen = new Set<string>();
  const out: ModelOption[] = [];
  for (const m of list) {
    const id = m.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: m.name.trim() || id, ...(m.description ? { description: m.description } : {}) });
  }
  return out;
}

/** Read-only fallback: models from ~/.codebuddy/models.json (strips apiKey, url, and all secrets). */
function codebuddyFallbackModels(): ModelOption[] {
  const out: ModelOption[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.codebuddy', 'models.json'), 'utf8'));
    const list = Array.isArray(raw?.models) ? raw.models : [];
    for (const m of list) {
      if (!m || typeof m !== 'object') continue;
      const id = typeof m.id === 'string' ? m.id.trim() : '';
      if (!id) continue;
      const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim() : id;
      out.push({ id, name });
    }
  } catch {
    /* ignore */
  }
  return dedupeModels(out);
}

/** Read-only fallback: models from ~/.pi/agent/models.json (providers.*.models; strips apiKey, baseUrl, and all secrets). */
function piFallbackModels(): ModelOption[] {
  const out: ModelOption[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.pi', 'agent', 'models.json'), 'utf8'));
    const providers = raw?.providers;
    if (providers && typeof providers === 'object') {
      for (const provider of Object.values(providers) as any[]) {
        const list = Array.isArray(provider?.models) ? provider.models : [];
        for (const m of list) {
          if (!m || typeof m !== 'object') continue;
          const id = typeof m.id === 'string' ? m.id.trim() : '';
          if (!id) continue;
          const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim() : id;
          out.push({ id, name });
        }
      }
    }
  } catch {
    /* ignore */
  }
  return dedupeModels(out);
}

function fallbackModelsFor(id: string): ModelOption[] {
  if (id === 'codebuddy') return codebuddyFallbackModels();
  if (id === 'pi') return piFallbackModels();
  return [];
}

function sanitizeEnv(env: unknown): Record<string, string> | undefined {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    if (typeof v === 'string') out[key] = v;
    else if (v !== undefined && v !== null) out[key] = String(v);
  }
  return Object.keys(out).length ? out : undefined;
}

function sanitizeCustomAgent(c: CustomAgentConfig): CustomAgentConfig {
  return {
    id: c.id,
    name: c.name,
    command: c.command,
    args: Array.isArray(c.args) ? [...c.args] : [],
    ...(c.defaultPermissionMode ? { defaultPermissionMode: c.defaultPermissionMode } : {}),
    enabled: c.enabled !== false,
  };
}

function slugifyId(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48);
}

export class Discovery {
  private cache: Record<string, CacheEntry> = readJson(modelCachePath(), {});
  private versions: Record<string, string | undefined> = {};
  private probing = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  private memCustomAgents: CustomAgentConfig[] = [];

  constructor(private readonly store?: Store) {}

  // ---- custom ACP agents ----

  private loadCustomAgents(): CustomAgentConfig[] {
    const raw = this.store ? this.store.getKv<CustomAgentConfig[]>('custom_agents', []) : this.memCustomAgents;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (c): c is CustomAgentConfig =>
        !!c &&
        typeof c === 'object' &&
        typeof c.id === 'string' &&
        !!c.id.trim() &&
        !BUILTIN_AGENT_IDS.has(c.id.trim().toLowerCase()) &&
        typeof c.name === 'string' &&
        typeof c.command === 'string',
    );
  }

  private persistCustomAgents(list: CustomAgentConfig[]): void {
    if (this.store) this.store.setKv('custom_agents', list);
    else this.memCustomAgents = list;
  }

  /** Returns sanitized custom agent configs (NEVER exposes env secret values). */
  listCustomAgentsSanitized(): CustomAgentConfig[] {
    return this.loadCustomAgents().map(sanitizeCustomAgent);
  }

  saveCustomAgent(input: Partial<CustomAgentConfig>): CustomAgentConfig {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) throw badRequest('Custom agent name is required.');

    const rawId = typeof input.id === 'string' && input.id.trim() ? input.id.trim().toLowerCase() : slugifyId(name);
    if (!rawId || !CUSTOM_ID_RE.test(rawId)) {
      throw badRequest('Custom agent ID must start with a letter/number and contain only a-z, 0-9, -, _.');
    }
    if (BUILTIN_AGENT_IDS.has(rawId)) {
      throw badRequest(`Cannot overwrite built-in agent "${rawId}".`);
    }

    const command = typeof input.command === 'string' ? input.command.trim() : '';
    if (!command) throw badRequest('Custom agent command is required.');

    const args = Array.isArray(input.args)
      ? input.args.map((a) => String(a ?? '').trim()).filter(Boolean)
      : [];

    const defaultPermissionMode =
      input.defaultPermissionMode && VALID_PERMISSIONS.has(input.defaultPermissionMode)
        ? input.defaultPermissionMode
        : undefined;
    const enabled = input.enabled !== false;

    const existingList = this.loadCustomAgents();
    const prev = existingList.find((c) => c.id === rawId);

    // If caller omits env when editing an existing custom agent, preserve stored env;
    // if caller explicitly provides env (including {}), replace it.
    const nextEnv = input.env !== undefined ? sanitizeEnv(input.env) : prev?.env;

    const next: CustomAgentConfig = {
      id: rawId,
      name,
      command,
      args,
      ...(nextEnv ? { env: nextEnv } : {}),
      ...(defaultPermissionMode ? { defaultPermissionMode } : {}),
      enabled,
    };

    const idx = existingList.findIndex((c) => c.id === rawId);
    const updated = idx >= 0 ? existingList.map((c, i) => (i === idx ? next : c)) : [...existingList, next];
    const commandChanged = prev && (prev.command !== next.command || JSON.stringify(prev.args) !== JSON.stringify(next.args));
    if (prev && (commandChanged || JSON.stringify(prev.env) !== JSON.stringify(next.env))) {
      this.store?.setKv(`agent-launch-defaults:${rawId}`, null);
    }
    this.persistCustomAgents(updated);

    // Reset cached models if command/args changed so next probe refreshes cleanly.
    if (commandChanged) {
      delete this.cache[rawId];
      atomicWriteJson(modelCachePath(), this.cache);
    }

    return sanitizeCustomAgent(next);
  }

  deleteCustomAgent(id: string): void {
    const cleanId = id.trim().toLowerCase();
    if (BUILTIN_AGENT_IDS.has(cleanId)) {
      throw badRequest(`Cannot delete built-in agent "${cleanId}".`);
    }
    const existingList = this.loadCustomAgents();
    const next = existingList.filter((c) => c.id !== cleanId);
    this.store?.setKv(`agent-launch-defaults:${cleanId}`, null);
    this.persistCustomAgents(next);
    if (this.cache[cleanId]) {
      delete this.cache[cleanId];
      atomicWriteJson(modelCachePath(), this.cache);
    }
  }

  async testCustomAgent(input: {
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
  }): Promise<CustomAgentTestResult> {
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    if (!command) {
      return { ok: false, modelCount: 0, commandCount: 0, error: 'Command is required.' };
    }
    const args = Array.isArray(input.args) ? input.args.map((a) => String(a ?? '').trim()).filter(Boolean) : [];
    const env = sanitizeEnv(input.env);
    const spec = launchFor(command, args, env);
    if (!spec) {
      return { ok: false, modelCount: 0, commandCount: 0, error: `Executable not found: ${command}` };
    }
    const cwd = typeof input.cwd === 'string' && input.cwd.trim() && isExistingDir(input.cwd.trim())
      ? path.resolve(input.cwd.trim())
      : probeCwd();

    let cmds: SlashCommand[] = [];
    const runner = new AcpRunner(spec, {
      emit: (ev) => {
        if (ev.type === 'commands') cmds = ev.commands;
      },
    });

    try {
      const info = await Promise.race([
        runner.start({ cwd, modelId: 'default', permissionMode: 'ask' }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('ACP handshake timed out (25s)')), 25_000)),
      ]);
      await new Promise((r) => setTimeout(r, 500));
      const finalCmds = cmds.length ? cmds : info.commands;
      return {
        ok: true,
        ...(info.agentInfo ? { agentInfo: info.agentInfo } : {}),
        modelCount: info.models.filter((m) => m.id !== 'default').length,
        commandCount: finalCmds.length,
      };
    } catch (e) {
      const stderrTail = runner.stderrTail.slice(-1000) || undefined;
      return {
        ok: false,
        modelCount: 0,
        commandCount: 0,
        error: (e as Error).message || String(e),
        ...(stderrTail ? { stderrTail } : {}),
      };
    } finally {
      runner.dispose();
    }
  }

  // ---- unified agent definitions ----

  private allDefs(): AgentDef[] {
    const customDefs: AgentDef[] = this.loadCustomAgents()
      .filter((c) => c.enabled !== false)
      .map((c) => ({
        id: c.id,
        name: c.name,
        protocol: 'acp',
        exec: c.command,
        args: c.args,
        isCustom: true,
        env: c.env,
        defaultPermissionMode: c.defaultPermissionMode,
      }));
    return [...DEFS, ...customDefs];
  }

  def(id: string): AgentDef | undefined {
    return this.allDefs().find((d) => d.id === id);
  }

  spec(id: string): LaunchSpec | null {
    const d = this.def(id);
    if (!d) return null;
    return launchFor(d.exec, d.args ?? [], d.env);
  }

  createRunner(id: string, hooks: RunnerHooks): Runner {
    const d = this.def(id);
    const spec = this.spec(id);
    if (!d || !spec) throw new Error(`Agent "${id}" is not installed or not on PATH.`);
    if (d.protocol === 'claude-stream') return new ClaudeRunner(spec, hooks, () => claudeModels().models);
    return new AcpRunner(spec, hooks);
  }

  modelsFor(id: string): ModelOption[] {
    if (id === 'claude') return claudeModels().models;
    const c = this.cache[id];
    const raw = c?.models?.length ? c.models : fallbackModelsFor(id);
    return groupModels(raw);
  }

  launchDefaults(id: string): AgentLaunchDefaults | undefined {
    const parsed = agentLaunchDefaultsSchema.safeParse(this.store?.getKv(`agent-launch-defaults:${id}`, null));
    return parsed.success ? parsed.data : undefined;
  }

  saveLaunchDefaults(id: string, input: unknown): void {
    if (!this.def(id)) throw badRequest(`Unknown or disabled Agent "${id}".`);
    const parsed = agentLaunchDefaultsSchema.safeParse(input);
    if (!parsed.success) throw badRequest(parsed.error.message);
    const defaults = parsed.data;
    const model = this.modelsFor(id).find(({ id: modelId }) => modelId === defaults.modelId);
    if (defaults.modelId !== 'default' && !model) {
      throw badRequest('The selected model is unavailable. Refresh the Agent and choose a model from its catalog.');
    }
    if (defaults.effort && !model?.efforts?.some(({ value }) => value === defaults.effort)) {
      throw badRequest('The selected thinking effort is unavailable for this model.');
    }
    this.store?.setKv(`agent-launch-defaults:${id}`, defaults);
  }

  resolveModelSelection(agentId: string, modelId: string, effort?: string): ResolvedModelSelection {
    return resolveModelSelectionFromList(this.modelsFor(agentId), modelId, effort);
  }

  async list(): Promise<AgentDescriptor[]> {
    const res: AgentDescriptor[] = [];
    for (const d of this.allDefs()) {
      const spec = launchFor(d.exec, d.args ?? [], d.env);
      const installed = !!spec;
      if (installed && this.versions[d.id] === undefined) this.versions[d.id] = '';
      res.push(this.describe(d, installed, spec));
    }
    return res;
  }

  private describe(d: AgentDef, installed: boolean, spec: LaunchSpec | null): AgentDescriptor {
    let models: ModelOption[] = [];
    let defaultModelId: string | undefined;
    let commands: SlashCommand[] = [];
    let probedAt: number | undefined;
    let probeError: string | undefined;

    if (d.id === 'claude') {
      const cm = claudeModels();
      models = cm.models;
      defaultModelId = cm.def;
      probedAt = Date.now();
    } else {
      const c = this.cache[d.id];
      if (c) {
        models = c.models;
        defaultModelId = c.defaultModelId ? parseRawModelAndEffort(c.defaultModelId).baseId : undefined;
        commands = c.commands;
        probedAt = c.probedAt;
        probeError = c.error;
      }
      if (!models.length) {
        models = fallbackModelsFor(d.id);
      }
      models = groupModels(models);
    }

    return {
      id: d.id,
      name: d.name,
      installed,
      launch: spec?.label,
      protocol: d.protocol,
      version: this.versions[d.id] || undefined,
      models,
      defaultModelId,
      launchDefaults: this.launchDefaults(d.id),
      commands,
      modelsProbedAt: probedAt,
      probing: this.probing.has(d.id),
      supportsImages: d.protocol === 'claude-stream' ? true : this.cache[d.id]?.supportsImages,
      probeError: probeError ?? (installed ? undefined : d.installHint ? `Not found on PATH. Try: ${d.installHint}` : `Not found: ${d.exec}`),
      ...(d.isCustom ? { isCustom: true, command: d.exec, args: d.args ?? [] } : {}),
    };
  }

  async loadVersions(): Promise<void> {
    for (const d of DEFS) {
      if (!d.versionExec) continue;
      const spec = launchFor(d.versionExec, ['--version']);
      if (!spec) continue;
      const r = await runOnce(spec, os.homedir(), 8000);
      const line = r.out.split(/\r?\n/).map((l) => l.trim()).find((l) => /\d+\.\d+/.test(l));
      this.versions[d.id] = line ? line.slice(0, 80) : undefined;
    }
  }

  /** Probe an ACP agent for models / commands in a throw-away session. Serialised to keep CPU low. */
  probe(id: string, force = false, onDone?: () => void): void {
    const d = this.def(id);
    if (!d || d.protocol !== 'acp') return;
    const c = this.cache[id];
    if (
      !force &&
      c &&
      c.schemaVersion === MODEL_CACHE_SCHEMA_VERSION &&
      !c.error &&
      Date.now() - c.probedAt < CACHE_TTL_MS
    ) {
      return;
    }
    if (this.probing.has(id)) return;
    this.probing.add(id);
    this.queue = this.queue.then(async () => {
      let entry: CacheEntry = {
        schemaVersion: MODEL_CACHE_SCHEMA_VERSION,
        models: [],
        commands: [],
        probedAt: Date.now(),
      };
      let runner: Runner | undefined;
      try {
        let cmds: SlashCommand[] = [];
        runner = this.createRunner(id, { emit: (ev) => ev.type === 'commands' && (cmds = ev.commands) });
        const info = await Promise.race([
          runner.start({ cwd: probeCwd(), modelId: 'default', permissionMode: 'ask' }),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('probe timed out (120s)')), 120_000)),
        ]);
        await new Promise((r) => setTimeout(r, 800)); // let available_commands_update arrive
        entry = {
          schemaVersion: MODEL_CACHE_SCHEMA_VERSION,
          models: info.models,
          supportsImages: info.supportsImages,
          defaultModelId: info.currentModelId,
          commands: cmds.length ? cmds : info.commands,
          probedAt: Date.now(),
        };
      } catch (e) {
        entry = {
          schemaVersion: c?.schemaVersion,
          models: c?.models ?? [],
          supportsImages: c?.supportsImages,
          commands: c?.commands ?? [],
          defaultModelId: c?.defaultModelId,
          probedAt: Date.now(),
          error: (e as Error).message.slice(0, 300),
        };
      } finally {
        runner?.dispose();
        this.cache[id] = entry;
        atomicWriteJson(modelCachePath(), this.cache);
        this.probing.delete(id);
        onDone?.();
      }
    });
  }

  probeAll(force = false, onDone?: () => void): void {
    for (const d of this.allDefs()) {
      if (d.protocol === 'acp' && launchFor(d.exec, d.args ?? [], d.env)) {
        this.probe(d.id, force, onDone);
      }
    }
  }
}
