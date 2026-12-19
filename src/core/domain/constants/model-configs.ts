/**
 * Model Configurations
 *
 * Bridge module: re-exports shared configs from obsidian-llm-shared,
 * plus plugin-specific types, constants, and helper functions.
 */

import type { AIProviderType, AIProviderConfig, FeatureType } from '../interfaces/llm-provider';
import {
  AI_PROVIDERS as SHARED_PROVIDERS,
  MODEL_CONFIGS as SHARED_MODELS,
  getModelsByProvider as sharedGetModelsByProvider,
  calculateCost as sharedCalculateCost,
  getModelConfig,
  migrateModelId,
  type ModelConfig as SharedModelConfig,
} from 'obsidian-llm-shared';

// ─── Re-export shared helpers (types come from local interfaces) ────────

export {
  isReasoningModel,
  getEffectiveMaxTokens,
  getThinkingConfig,
  getProviderConfig,
} from 'obsidian-llm-shared';

// ─── Plugin-specific types ──────────────────────────────────────────────

export type ModelTier = 'economy' | 'standard' | 'premium';

/**
 * Extended ModelConfig that adds plugin-specific fields on top of shared config.
 */
export interface ModelConfig extends SharedModelConfig {
  tier: ModelTier;
  maxInputTokens: number;
  supportsVision: boolean;
  supportsStreaming: boolean;
}

// ─── Tier assignment map (shared models → plugin tiers) ─────────────────

const TIER_MAP: Record<string, ModelTier> = {
  'claude-opus-5-5': 'premium',
  'claude-sonnet-5-5': 'standard',
  'claude-haiku-5-5': 'economy',
  'gpt-6.3-astra': 'premium',
  'gpt-6.2-sol': 'premium',
  'gpt-6.1-terra': 'standard',
  'gpt-6-luna': 'economy',
  'gemini-4-carbon': 'premium',
  'gemini-4-neon': 'premium',
  'gemini-helium': 'premium',
  'gemini-3.5-flash-lite': 'economy',
  'grok-4.7': 'premium',
  'grok-4.3': 'standard',
};

function inferTier(model: SharedModelConfig): ModelTier {
  if (TIER_MAP[model.id]) return TIER_MAP[model.id];
  // Fallback heuristic based on cost
  if (model.inputCostPer1M >= 2.0) return 'premium';
  if (model.inputCostPer1M >= 0.2) return 'standard';
  return 'economy';
}

/**
 * Build extended MODEL_CONFIGS from shared models.
 * Keep shared hard limits distinct from the reasoning budget floor.
 */
function buildExtendedConfigs(): Record<string, ModelConfig> {
  const result: Record<string, ModelConfig> = {};
  for (const [key, shared] of Object.entries(SHARED_MODELS)) {
    result[key] = {
      ...shared,
      tier: inferTier(shared),
      maxInputTokens: shared.maxInputTokens ?? shared.contextWindow,
      supportsVision: true,   // all current models support vision
      supportsStreaming: true, // all current models support streaming
    };
  }
  return result;
}

export const MODEL_CONFIGS: Record<string, ModelConfig> = buildExtendedConfigs();

// ─── Re-export AI_PROVIDERS (cast to match local AIProviderType) ────────

export const AI_PROVIDERS: Record<AIProviderType, AIProviderConfig> =
  SHARED_PROVIDERS as Record<AIProviderType, AIProviderConfig>;

// ─── Plugin-specific constants ──────────────────────────────────────────

/**
 * Default models per feature
 */
const defaults = {
  claude: AI_PROVIDERS.claude.defaultModel,
  gemini: AI_PROVIDERS.gemini.defaultModel,
  openai: AI_PROVIDERS.openai.defaultModel,
  grok: AI_PROVIDERS.grok.defaultModel,
};

export const FEATURE_DEFAULT_MODELS: Record<FeatureType, Record<AIProviderType, string>> = {
  'content-analysis': { ...defaults },
  'permanent-note': { ...defaults },
};

export function hasPrice(provider: string, model: string): boolean {
  return getModelConfig(migrateModelId(provider, model))?.provider === provider;
}

// ─── Functions ──────────────────────────────────────────────────────────

/**
 * Calculate estimated cost for token usage.
 * Delegates to shared calculateCost (which looks up model by id).
 */
export function calculateCost(
  modelKey: string,
  inputTokens: number,
  outputTokens: number,
): number {
  return sharedCalculateCost(modelKey, inputTokens, outputTokens);
}

/**
 * Get models for a specific provider (returns extended ModelConfig[]).
 */
export function getModelsByProvider(provider: AIProviderType): ModelConfig[] {
  return sharedGetModelsByProvider(provider)
    .filter((model) => !model.deprecated)
    .map((model) => MODEL_CONFIGS[model.id]);
}

/**
 * Get model configuration by model ID (searches by .id field).
 */
export function getModelConfigById(modelId: string): ModelConfig | undefined {
  return getModelConfig(modelId) ? MODEL_CONFIGS[modelId] : undefined;
}

/**
 * Estimate token count from text.
 * Rough approximation: ~4 chars = 1 token for English, ~2 chars = 1 token for Korean.
 */
export function estimateTokens(text: string): number {
  const koreanChars = (text.match(/[\uAC00-\uD7AF]/g) || []).length;
  const otherChars = text.length - koreanChars;
  return Math.ceil(koreanChars / 2 + otherChars / 4);
}

/**
 * Get default model for a specific feature and provider.
 */
export function getDefaultModelForFeature(
  feature: FeatureType,
  provider: AIProviderType,
): string {
  return FEATURE_DEFAULT_MODELS[feature][provider];
}

/**
 * Get models by tier.
 */
export function getModelsByTier(tier: ModelTier): ModelConfig[] {
  return Object.values(MODEL_CONFIGS).filter((m) => m.tier === tier);
}
