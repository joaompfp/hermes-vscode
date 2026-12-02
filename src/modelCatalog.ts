import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface ModelMenuItem {
  id: string;
  label: string;
  command: string;
  /** Shown in the dropdown's default (unsearched) view. */
  pinned?: boolean;
}

export interface ModelMenuGroup {
  group: string;
  items: ModelMenuItem[];
}

interface HermesModelRecord {
  id?: string;
  name?: string;
}

interface HermesModelCache {
  anthropic?: {
    models?: Record<string, HermesModelRecord>;
  };
  openai?: {
    models?: Record<string, HermesModelRecord>;
  };
  openrouter?: {
    models?: Record<string, HermesModelRecord>;
  };
}

const ANTHROPIC_MODEL_IDS = [
  'claude-opus-4-1-20250805',
  'claude-opus-4-20250514',
  'claude-opus-4-5-20251101',
  'claude-opus-4-6',
  'claude-sonnet-4-20250514',
  'claude-sonnet-4-5-20250929',
  'claude-sonnet-4-6',
  'claude-3-haiku-20240307',
  'claude-haiku-4-5-20251001',
];

const OPENAI_CODEX_MODEL_IDS = [
  'gpt-5.4-mini',
  'gpt-5.4',
  'gpt-5.3-codex',
  'gpt-5.2-codex',
  'gpt-5.2',
  'gpt-5.1-codex-max',
  'gpt-5.1-codex-mini',
  'gpt-5.3-codex-spark',
];

// Models routed through OpenRouter (provider/model-id format from cache)
const OPENROUTER_MODEL_IDS = [
  'anthropic/claude-opus-4.8',
  'anthropic/claude-opus-4.8-fast',
  'anthropic/claude-opus-4.7',
  'anthropic/claude-sonnet-5',
  'anthropic/claude-sonnet-4.6',
  'anthropic/claude-haiku-4.5',
  'anthropic/claude-opus-4.6',
  'anthropic/claude-opus-4.5',
  'openai/gpt-5.6-sol',
  'openai/gpt-5.6-sol-pro',
  'openai/gpt-5.5',
  'openai/gpt-5.5-pro',
  'openai/gpt-5.4-mini',
  'google/gemini-3-pro-preview',
  'google/gemini-3.1-pro-preview',
  'google/gemini-2.5-pro',
  'deepseek/deepseek-chat-v3.1',
  'deepseek/deepseek-r1-0528',
  'qwen/qwen3.8-max-0902',
  'z-ai/glm-5.3-flash',
  'minimax/abab7.5-flash',
];

const FALLBACK_LABELS: Record<string, string> = {
  'claude-opus-4-1-20250805': 'Claude Opus 4.1',
  'claude-opus-4-20250514': 'Claude Opus 4',
  'claude-opus-4-5-20251101': 'Claude Opus 4.5',
  'claude-opus-4-6': 'Claude Opus 4.6',
  'claude-sonnet-4-20250514': 'Claude Sonnet 4',
  'claude-sonnet-4-5-20250929': 'Claude Sonnet 4.5',
  'claude-sonnet-4-6': 'Claude Sonnet 4.6',
  'claude-3-haiku-20240307': 'Claude 3 Haiku',
  'claude-haiku-4-5-20251001': 'Claude Haiku 4.5',
  'gpt-5.4-mini': 'GPT-5.4 mini',
  'gpt-5.4': 'GPT-5.4',
  'gpt-5.3-codex': 'GPT-5.3 Codex',
  'gpt-5.2-codex': 'GPT-5.2 Codex',
  'gpt-5.2': 'GPT-5.2',
  'gpt-5.1-codex-max': 'GPT-5.1 Codex Max',
  'gpt-5.1-codex-mini': 'GPT-5.1 Codex mini',
  'gpt-5.3-codex-spark': 'GPT-5.3 Codex Spark',
  // OpenRouter model display labels
  'anthropic/claude-opus-4.8': 'Claude Opus 4.8',
  'anthropic/claude-opus-4.8-fast': 'Claude Opus 4.8 Fast',
  'anthropic/claude-opus-4.7': 'Claude Opus 4.7',
  'anthropic/claude-sonnet-5': 'Claude Sonnet 5',
  'anthropic/claude-sonnet-4.6': 'Claude Sonnet 4.6',
  'anthropic/claude-haiku-4.5': 'Claude Haiku 4.5',
  'anthropic/claude-opus-4.6': 'Claude Opus 4.6',
  'anthropic/claude-opus-4.5': 'Claude Opus 4.5',
  'openai/gpt-5.6-sol': 'GPT-5.6 Sol',
  'openai/gpt-5.6-sol-pro': 'GPT-5.6 Sol Pro',
  'openai/gpt-5.5': 'GPT-5.5',
  'openai/gpt-5.5-pro': 'GPT-5.5 Pro',
  'openai/gpt-5.4-mini': 'GPT-5.4 Mini',
  'google/gemini-3-pro-preview': 'Gemini 3 Pro',
  'google/gemini-3.1-pro-preview': 'Gemini 3.1 Pro',
  'google/gemini-2.5-pro': 'Gemini 2.5 Pro',
  'deepseek/deepseek-chat-v3.1': 'DeepSeek V3.1',
  'deepseek/deepseek-r1-0528': 'DeepSeek R1',
  'qwen/qwen3.8-max-0902': 'Qwen 3.8 Max',
  'z-ai/glm-5.3-flash': 'GLM 5.3 Flash',
  'minimax/abab7.5-flash': 'MiniMax ABAB7.5 Flash',
};

function readCache(): HermesModelCache | null {
  const cachePath = path.join(os.homedir(), '.hermes', 'models_dev_cache.json');
  try {
    const raw = fs.readFileSync(cachePath, 'utf8');
    return JSON.parse(raw) as HermesModelCache;
  } catch {
    return null;
  }
}

function itemLabel(modelId: string, record?: HermesModelRecord): string {
  const label = record?.name?.trim();
  return label || FALLBACK_LABELS[modelId] || modelId;
}

function buildGroup(
  group: string,
  commandPrefix: string,
  ids: readonly string[],
  models?: Record<string, HermesModelRecord>,
): ModelMenuGroup {
  const hasCache = !!models && Object.keys(models).length > 0;
  const selectedIds = hasCache ? ids.filter((id) => models[id]) : [...ids];
  return {
    group,
    items: (selectedIds.length > 0 ? selectedIds : [...ids]).map((id) => ({
      id,
      label: itemLabel(id, models?.[id]),
      command: `${commandPrefix}:${id}`,
      pinned: true,
    })),
  };
}

/**
 * Full searchable catalog: every OpenRouter model in the models.dev cache
 * (curated ids first, flagged `pinned`), plus the native Anthropic / OpenAI
 * Codex groups. Powers the searchable model dropdown in the webview.
 * Switching validates through Hermes's own switch_model, so any cached
 * OpenRouter id is selectable.
 */
export function loadSearchableModelGroups(): ModelMenuGroup[] {
  const cache = readCache();
  const openrouter = cache?.openrouter?.models;
  const hasCache = !!openrouter && Object.keys(openrouter).length > 0;

  const curatedIds = hasCache
    ? OPENROUTER_MODEL_IDS.filter((id) => openrouter[id])
    : [...OPENROUTER_MODEL_IDS];
  const extraIds = hasCache
    ? Object.keys(openrouter).filter((id) => !OPENROUTER_MODEL_IDS.includes(id))
    : [];

  const openRouterItems: ModelMenuItem[] = [...curatedIds, ...extraIds].map((id) => ({
    id,
    label: itemLabel(id, openrouter?.[id]),
    command: `openrouter:${id}`,
    pinned: curatedIds.includes(id) || undefined,
  }));

  return [
    { group: 'OpenRouter', items: openRouterItems },
    buildGroup('Anthropic', 'anthropic', ANTHROPIC_MODEL_IDS, cache?.anthropic?.models),
    buildGroup('OpenAI Codex', 'openai-codex', OPENAI_CODEX_MODEL_IDS, cache?.openai?.models),
  ];
}

export function loadHermesModelGroups(): ModelMenuGroup[] {
  const cache = readCache();
  const anthropic = cache?.anthropic?.models;
  const openai = cache?.openai?.models;
  const openrouter = cache?.openrouter?.models;

  return [
    buildGroup('OpenRouter', 'openrouter', OPENROUTER_MODEL_IDS, openrouter),
    buildGroup('Anthropic', 'anthropic', ANTHROPIC_MODEL_IDS, anthropic),
    buildGroup('OpenAI Codex', 'openai-codex', OPENAI_CODEX_MODEL_IDS, openai),
  ];
}
