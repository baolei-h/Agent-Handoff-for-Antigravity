import type { EffortOption, ModelOption } from '../shared/types.ts';

export const DEFAULT_MODEL_OPTION: ModelOption = {
  id: 'default',
  name: 'Follow agent / Magpie default',
};

const EFFORT_VALUES = ['disabled', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'enabled'] as const;
const EFFORT_RANK = new Map<string, number>(EFFORT_VALUES.map((v, i) => [v, i]));

const EFFORT_LABELS: Record<string, string> = {
  disabled: 'Off',
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  ultra: 'Ultra',
  enabled: 'Auto',
};

const BRACKET_EFFORT_RE = /^(.+?)\[(minimal|low|medium|high|xhigh|max|ultra|none)\]$/i;
const COLON_EFFORT_RE = /^(.+?):(minimal|low|medium|high|xhigh|max|ultra|none)$/i;
const NAME_EFFORT_SUFFIX_RE = /\s*\((minimal|low|medium|high|xhigh|max|ultra|none)\)\s*$/i;
export const EFFORT_CONFIG_RE = /effort|reasoning|thinking|thought/i;

export const CLAUDE_EFFORTS: EffortOption[] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'max', label: 'Max' },
];

export function effortLabel(value: string): string {
  const key = value.trim().toLowerCase();
  if (EFFORT_LABELS[key]) return EFFORT_LABELS[key];
  if (!key) return value;
  return key.charAt(0).toUpperCase() + key.slice(1);
}

export function sortEfforts(efforts: EffortOption[]): EffortOption[] {
  const seen = new Set<string>();
  const deduped: EffortOption[] = [];
  for (const e of efforts) {
    const val = e.value.trim();
    const key = val.toLowerCase();
    if (!val || seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      value: val,
      label: e.label?.trim() || effortLabel(val),
      ...(e.rawModelId ? { rawModelId: e.rawModelId } : {}),
    });
  }
  return deduped
    .map((item, idx) => ({ item, idx, rank: EFFORT_RANK.get(item.value.toLowerCase()) ?? 1000 + idx }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((x) => x.item);
}

export function pickDefaultEffort(efforts: EffortOption[], preferred?: string): string | undefined {
  if (!efforts.length) return undefined;
  if (preferred) {
    const found = efforts.find((e) => e.value.toLowerCase() === preferred.toLowerCase());
    if (found) return found.value;
  }
  const med = efforts.find((e) => e.value.toLowerCase() === 'medium');
  return med ? med.value : efforts[0].value;
}

export function parseRawModelAndEffort(rawModelId: string): { baseId: string; effort?: string } {
  const trimmed = rawModelId.trim();
  if (!trimmed) return { baseId: '' };
  const bm = trimmed.match(BRACKET_EFFORT_RE);
  if (bm) {
    return { baseId: bm[1].trim(), effort: bm[2].toLowerCase() };
  }
  const cm = trimmed.match(COLON_EFFORT_RE);
  if (cm) {
    return { baseId: cm[1].trim(), effort: cm[2].toLowerCase() };
  }
  return { baseId: trimmed };
}

export interface EffortConfigOptionInput {
  id?: string;
  category?: string;
  currentValue?: string;
  options?: unknown[];
}

export function parseEffortConfigOption(cfg?: EffortConfigOptionInput | null): {
  effortConfigId: string;
  efforts: EffortOption[];
  defaultEffort?: string;
  currentEffort?: string;
} | null {
  if (!cfg || !cfg.id || !Array.isArray(cfg.options) || !cfg.options.length) return null;
  const raw: EffortOption[] = [];
  for (const o of cfg.options) {
    if (typeof o === 'string') {
      const val = o.trim();
      if (val) raw.push({ value: val, label: effortLabel(val) });
    } else if (o && typeof o === 'object') {
      const obj = o as Record<string, unknown>;
      const val = String(obj.value ?? obj.id ?? obj.name ?? '').trim();
      if (!val) continue;
      const rawLbl = String(obj.name ?? obj.label ?? '').trim();
      const lbl = !rawLbl || rawLbl.toLowerCase() === val.toLowerCase() ? effortLabel(val) : rawLbl;
      raw.push({ value: val, label: lbl });
    }
  }
  const efforts = sortEfforts(raw);
  if (!efforts.length) return null;
  const cur = typeof cfg.currentValue === 'string' && cfg.currentValue.trim() ? cfg.currentValue.trim() : undefined;
  return {
    effortConfigId: String(cfg.id),
    efforts,
    defaultEffort: pickDefaultEffort(efforts, cur),
    currentEffort: cur,
  };
}

export function parseMetaEfforts(rawEfforts: unknown): EffortOption[] {
  if (!Array.isArray(rawEfforts)) return [];
  const out: EffortOption[] = [];
  for (const item of rawEfforts) {
    if (typeof item === 'string') {
      const val = item.trim();
      if (val) out.push({ value: val, label: effortLabel(val) });
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const val = String(obj.value ?? obj.id ?? obj.effort ?? obj.name ?? '').trim();
      if (!val) continue;
      const rawLbl = String(obj.label ?? obj.name ?? '').trim();
      const lbl = !rawLbl || rawLbl.toLowerCase() === val.toLowerCase() ? effortLabel(val) : rawLbl;
      const rawModelId = typeof obj.rawModelId === 'string' && obj.rawModelId.trim() ? obj.rawModelId.trim() : undefined;
      out.push({ value: val, label: lbl, ...(rawModelId ? { rawModelId } : {}) });
    }
  }
  return sortEfforts(out);
}

/**
 * Group thinking/reasoning effort variants under a single base model.
 * Keeps `{ id: 'default', name: 'Follow agent / Magpie default' }` always first.
 */
export function groupModels(rawModels: ModelOption[], effortConfigOption?: EffortConfigOptionInput | null): ModelOption[] {
  const parsedConfig = parseEffortConfigOption(effortConfigOption);
  const byBase = new Map<
    string,
    {
      model: ModelOption;
      efforts: EffortOption[];
      hasMediumDesc: boolean;
    }
  >();
  const order: string[] = [];

  for (const raw of rawModels) {
    const rawId = typeof raw?.id === 'string' ? raw.id.trim() : '';
    if (!rawId || rawId === 'default') continue;

    const parsed = parseRawModelAndEffort(rawId);
    const baseId = parsed.baseId || rawId;
    const rawName = (typeof raw.name === 'string' ? raw.name.trim() : '') || rawId;
    const cleanName = parsed.effort ? rawName.replace(NAME_EFFORT_SUFFIX_RE, '').trim() || baseId : rawName;
    const cleanDesc = typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : undefined;

    let bucket = byBase.get(baseId);
    if (!bucket) {
      bucket = {
        model: {
          id: baseId,
          name: cleanName,
          ...(cleanDesc ? { description: cleanDesc } : {}),
          ...(raw.defaultEffort ? { defaultEffort: raw.defaultEffort } : {}),
          ...(raw.effortConfigId ? { effortConfigId: raw.effortConfigId } : {}),
        },
        efforts: [],
        hasMediumDesc: parsed.effort === 'medium' && !!cleanDesc,
      };
      byBase.set(baseId, bucket);
      order.push(baseId);
    } else {
      if (parsed.effort === 'medium' && cleanDesc && !bucket.hasMediumDesc) {
        bucket.model.description = cleanDesc;
        bucket.hasMediumDesc = true;
      } else if (!bucket.model.description && cleanDesc) {
        bucket.model.description = cleanDesc;
      }
      if (!bucket.model.effortConfigId && raw.effortConfigId) {
        bucket.model.effortConfigId = raw.effortConfigId;
      }
      if (!bucket.model.defaultEffort && raw.defaultEffort) {
        bucket.model.defaultEffort = raw.defaultEffort;
      }
    }

    if (parsed.effort) {
      bucket.efforts.push({
        value: parsed.effort,
        label: effortLabel(parsed.effort),
        rawModelId: rawId,
      });
    } else if (Array.isArray(raw.efforts) && raw.efforts.length) {
      for (const e of raw.efforts) {
        bucket.efforts.push(e);
      }
    }
  }

  const grouped: ModelOption[] = [{ ...DEFAULT_MODEL_OPTION }];

  for (const baseId of order) {
    const bucket = byBase.get(baseId)!;
    const m: ModelOption = { ...bucket.model };

    if (bucket.efforts.length) {
      const sorted = sortEfforts(bucket.efforts);
      m.efforts = sorted;
      m.defaultEffort = pickDefaultEffort(sorted, m.defaultEffort);
      if (!m.effortConfigId && parsedConfig && !sorted.some((e) => e.rawModelId)) {
        m.effortConfigId = parsedConfig.effortConfigId;
      }
    } else if (parsedConfig) {
      m.efforts = parsedConfig.efforts.map((e) => ({ ...e }));
      m.defaultEffort = parsedConfig.defaultEffort;
      m.effortConfigId = parsedConfig.effortConfigId;
    }

    grouped.push(m);
  }

  return grouped;
}

export interface ResolvedModelSelection {
  rawModelId: string;
  effortConfigId?: string;
  effortValue?: string;
}

export function resolveModelSelectionFromList(
  models: ModelOption[],
  modelId: string,
  effort?: string,
): ResolvedModelSelection {
  const trimmedModel = (modelId || '').trim();
  const trimmedEffort = effort?.trim() || undefined;

  if (!trimmedModel || trimmedModel === 'default') {
    const firstWithConfig = models.find((m) => m.effortConfigId);
    return {
      rawModelId: 'default',
      ...(trimmedEffort ? { effortValue: trimmedEffort } : {}),
      ...(trimmedEffort && firstWithConfig?.effortConfigId ? { effortConfigId: firstWithConfig.effortConfigId } : {}),
    };
  }

  const parsed = parseRawModelAndEffort(trimmedModel);
  const baseId = parsed.baseId || trimmedModel;
  const desiredEffort = trimmedEffort || parsed.effort;
  const found = models.find((m) => m.id === baseId);

  if (found && found.efforts && found.efforts.length) {
    const match =
      (desiredEffort ? found.efforts.find((e) => e.value.toLowerCase() === desiredEffort.toLowerCase()) : undefined) ??
      (found.defaultEffort ? found.efforts.find((e) => e.value.toLowerCase() === found.defaultEffort!.toLowerCase()) : undefined) ??
      found.efforts[0];

    if (match?.rawModelId) {
      return {
        rawModelId: match.rawModelId,
        effortValue: match.value,
      };
    }

    return {
      rawModelId: found.id,
      ...(found.effortConfigId ? { effortConfigId: found.effortConfigId } : {}),
      ...(match?.value || desiredEffort ? { effortValue: match?.value ?? desiredEffort } : {}),
    };
  }

  return {
    rawModelId: trimmedModel,
    ...(found?.effortConfigId ? { effortConfigId: found.effortConfigId } : {}),
    ...(desiredEffort ? { effortValue: desiredEffort } : {}),
  };
}
