/** Grok requests use the shared chat completions contract. */

import { BaseProvider } from './base-provider';
import type {
  AIProviderType,
  AIMessage,
  AIRequestOptions,
  AIProviderResponse,
} from '../../domain/interfaces/llm-provider';
import { getGrokHeaders, buildGrokBody, parseGrokResponse } from 'obsidian-llm-shared';

export class GrokProvider extends BaseProvider {
  readonly id: AIProviderType = 'grok';
  readonly name = 'xAI Grok';

  async testApiKey(apiKey: string): Promise<boolean> {
    try {
      const json = await this.makeRequest<Record<string, unknown>>({
        url: `${this.config.endpoint}/models`,
        method: 'GET',
        headers: getGrokHeaders(apiKey),
      });
      return Array.isArray((json as { data?: unknown }).data);
    } catch {
      return false;
    }
  }

  async generateText(
    messages: AIMessage[],
    apiKey: string,
    options?: AIRequestOptions
  ): Promise<AIProviderResponse> {
    try {
      const model = options?.model || this.config.defaultModel;
      const body = buildGrokBody(messages, model, {
        reasoningEffort: options?.reasoningEffort,
        maxTokens: options?.maxTokens,
        temperature: options?.temperature,
      });

      const json = await this.makeRequest<Record<string, unknown>>({
        url: `${this.config.endpoint}/chat/completions`,
        method: 'POST',
        headers: getGrokHeaders(apiKey),
        body: JSON.stringify(body),
      });

      const result = parseGrokResponse(json);
      if (!result.success) {
        return { success: false, content: '', error: result.error, errorCode: 'API_ERROR', usage: result.usage, tokensUsed: result.usage.totalTokens };
      }

      return {
        success: true,
        content: result.text,
        tokensUsed: result.usage.totalTokens,
        usage: result.usage,
      };
    } catch (error) {
      return this.handleError(error);
    }
  }
}
