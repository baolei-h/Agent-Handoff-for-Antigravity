import type { ModelOption } from './types.ts';
const effortSuffix = /(?:[\s:[_-])(disabled|none|minimal|low|medium|high|xhigh|max|ultra|enabled)\]?$/i;

export function modelKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

export function modelMatches(model: ModelOption, query: string): boolean {
  const key = modelKey(query.replace(effortSuffix, ''));
  return !key || [model.id, model.name, ...(model.efforts ?? []).map((item) => item.rawModelId ?? '')]
    .some((value) => modelKey(value).includes(key));
}

export function canonicalModel(models: ModelOption[], request: string, effort?: string): { modelId: string; effort?: string } {
  if (request.toLowerCase() === 'default' || models.some((model) => model.id === request)) {
    return { modelId: request.toLowerCase() === 'default' ? 'default' : request, effort };
  }
  const suffix = request.match(effortSuffix);
  const input = suffix ? request.slice(0, suffix.index).trim() : request;
  const key = modelKey(input);
  const exact = models.filter((model) => [model.id, model.name].some((value) => modelKey(value) === key));
  const candidates = exact.length ? exact : models.filter((model) => modelMatches(model, input));
  return candidates.length === 1
    ? { modelId: candidates[0].id, effort: effort ?? suffix?.[1].toLowerCase() }
    : { modelId: request, effort };
}
