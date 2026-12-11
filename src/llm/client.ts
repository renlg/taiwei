import type { OpenAIToolSchema } from './tools.js';
import { parseRetryAfter, ProviderHttpError, retryableProviderError, withProviderRetry, type RetryOptions } from './retry.js';
import type { ProviderConfig, StructuredResponseFormat } from './providers/types.js';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export type UserContent = string | ContentBlock[];

export type ChatMessage =
  | { role: 'system' | 'user'; content: UserContent }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; content: string; tool_call_id: string; name?: string };

export function messageText(message: ChatMessage): string {
  if (typeof message.content === 'string') return message.content;
  if (!message.content) return '';
  return message.content.filter((block): block is { type: 'text'; text: string } => block.type === 'text').map((block) => block.text).join('');
}

export function hasVisionContent(message: ChatMessage): boolean {
  return Array.isArray(message.content) && message.content.some((block) => block.type === 'image_url');
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens?: number;
  uncachedPromptTokens?: number;
  cacheCreationPromptTokens?: number;
}

export interface ChatResult { content: string; toolCalls: ToolCall[]; usage?: TokenUsage; model?: string; attempts?: number; }

/** Conservatively repairs common serialization damage in tool arguments. */
export function repairToolCallArguments(raw: string): string | null {
  const parses = (value: string): boolean => {
    try { JSON.parse(value); return true; } catch { return false; }
  };
  let candidate = raw.trim();
  if (parses(candidate)) return candidate;

  const fenced = candidate.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) candidate = fenced[1].trim();
  // A simple identifier in object-key position has only one JSON spelling.
  candidate = candidate.replace(/([{,]\s*)([A-Za-z_$][\w$]*)(\s*:)/g, '$1"$2"$3');
  candidate = candidate.replace(/,\s*([}\]])/g, '$1');
  if (parses(candidate)) return candidate;

  let inString = false;
  let escaped = false;
  const stack: string[] = [];
  for (const character of candidate) {
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') { inString = true; continue; }
    if (character === '{') stack.push('}');
    else if (character === '[') stack.push(']');
    else if (character === '}' || character === ']') {
      if (stack.at(-1) !== character) return null;
      stack.pop();
    }
  }
  if (escaped) return null;
  if (inString) candidate += '"';
  candidate += stack.reverse().join('');
  candidate = candidate.replace(/,\s*([}\]])/g, '$1');
  return parses(candidate) ? candidate : null;
}

export interface ChatRequest {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens?: number;
  messages: ChatMessage[];
  tools: OpenAIToolSchema[];
  signal?: AbortSignal;
  timeoutMs?: number;
  onText?: (text: string) => void;
  onToolStart?: (tool: { index: number; name: string }) => void;
  fallbackModel?: string;
  retry?: Omit<RetryOptions, 'onRetry'>;
  onAttempt?: (event: { model: string; attempt: number; delayMs?: number; outcome: 'start' | 'retry' | 'success' | 'fallback' }) => void;
  provider?: ProviderConfig;
  promptCaching?: boolean;
  responseFormat?: StructuredResponseFormat;
}

interface ProviderUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export function normalizeUsage(usage?: ProviderUsage): TokenUsage | undefined {
  if (!usage) return undefined;
  const promptTokens = Number.isFinite(usage.prompt_tokens) ? Math.max(0, usage.prompt_tokens ?? 0) : 0;
  const completionTokens = Number.isFinite(usage.completion_tokens) ? Math.max(0, usage.completion_tokens ?? 0) : 0;
  const totalTokens = Number.isFinite(usage.total_tokens) ? Math.max(0, usage.total_tokens ?? 0) : promptTokens + completionTokens;
  const reportedCached = usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? usage.cache_read_input_tokens;
  const cachedPromptTokens = Number.isFinite(reportedCached) ? Math.max(0, reportedCached ?? 0) : undefined;
  const reportedCreation = usage.cache_creation_input_tokens;
  const cacheCreationPromptTokens = Number.isFinite(reportedCreation) ? Math.max(0, reportedCreation ?? 0) : undefined;
  return {
    promptTokens, completionTokens, totalTokens,
    ...(cachedPromptTokens === undefined ? {} : { cachedPromptTokens, uncachedPromptTokens: Math.max(0, promptTokens - cachedPromptTokens) }),
    ...(cacheCreationPromptTokens === undefined ? {} : { cacheCreationPromptTokens }),
  };
}

function friendlyProviderError(status: number, body: string, retryAfter?: string | null): ProviderHttpError {
  const detail = (() => { try { return JSON.parse(body).error?.message as string; } catch { return body.slice(0, 500); } })();
  const message = status === 429 ? `Provider rate limit reached (429): ${detail}`
    : status >= 500 ? `Provider is temporarily unavailable (${status}): ${detail}`
      : `Provider request failed (${status}): ${detail}`;
  return new ProviderHttpError(status, message, parseRetryAfter(retryAfter ?? null));
}

async function streamChatOnce(request: ChatRequest, model: string): Promise<ChatResult> {
  const timeout = AbortSignal.timeout(request.timeoutMs ?? 120_000);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  const response = await fetch(`${request.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json', ...(request.apiKey ? { authorization: `Bearer ${request.apiKey}` } : {}) },
    body: JSON.stringify({
      ...(request.provider?.extraRequestFields ?? {}),
      model,
      messages: request.messages,
      tools: request.tools,
      ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
      stream: true,
      stream_options: { include_usage: true },
      ...(request.responseFormat ? { response_format: {
        type: 'json_schema',
        json_schema: {
          name: request.responseFormat.name,
          schema: request.responseFormat.schema,
          ...(request.responseFormat.strict === undefined ? {} : { strict: request.responseFormat.strict }),
        },
      } } : {}),
    }),
  });
  if (!response.ok) {
    const error = friendlyProviderError(response.status, await response.text(), response.headers.get('retry-after'));
    if (request.responseFormat) {
      const providerName = request.provider?.name ?? request.provider?.id ?? request.baseUrl;
      throw new ProviderHttpError(response.status, `Structured outputs request rejected by provider "${providerName}": ${error.message}`, error.retryAfterMs);
    }
    throw error;
  }
  if (response.headers.get('content-type')?.includes('application/json')) {
    const payload = await response.json() as {
      choices?: Array<{ message?: { content?: string | null; tool_calls?: ToolCall[] } }>;
      usage?: ProviderUsage;
    };
    const message = payload.choices?.[0]?.message;
    if (!message) throw new Error('Provider returned a malformed completion');
    const content = message.content ?? '';
    if (content) request.onText?.(content);
    message.tool_calls?.forEach((call, index) => {
      if (call.function.name) request.onToolStart?.({ index, name: call.function.name });
    });
    return { content, toolCalls: message.tool_calls ?? [], usage: normalizeUsage(payload.usage), model };
  }
  if (!response.body) throw new Error('Provider returned an empty response body');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let usage: TokenUsage | undefined;
  const calls = new Map<number, ToolCall>();
  const announcedCalls = new Set<number>();
  for (;;) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const lines = buffer.split(/\r?\n/);
    buffer = done ? '' : (lines.pop() ?? '');
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let payload: {
        choices?: Array<{ delta?: { content?: string; tool_calls?: Array<{ index: number; id?: string; type?: 'function'; function?: { name?: string; arguments?: string } }> } }>;
        usage?: ProviderUsage;
      };
      try { payload = JSON.parse(data) as typeof payload; } catch { continue; }
      usage = normalizeUsage(payload.usage) ?? usage;
      const delta = payload.choices?.[0]?.delta;
      if (delta?.content) { content += delta.content; request.onText?.(delta.content); }
      for (const part of delta?.tool_calls ?? []) {
        const call = calls.get(part.index) ?? { id: part.id ?? '', type: 'function' as const, function: { name: '', arguments: '' } };
        if (part.id) call.id = part.id;
        if (part.function?.name) call.function.name += part.function.name;
        if (part.function?.arguments) call.function.arguments += part.function.arguments;
        calls.set(part.index, call);
        if (call.function.name && !announcedCalls.has(part.index)) {
          announcedCalls.add(part.index);
          request.onToolStart?.({ index: part.index, name: call.function.name });
        }
      }
    }
    if (done) break;
  }
  return { content, toolCalls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call), usage, model };
}

export async function openAICompatibleStream(request: ChatRequest): Promise<ChatResult> {
  const retry = request.retry ?? { maxAttempts: 1, baseDelayMs: 1_000, maxDelayMs: 30_000 };
  let emittedText = false;
  const announcedCalls = new Set<number>();
  const trackedRequest: ChatRequest = {
    ...request,
    onText: (text) => {
      if (text.length > 0) emittedText = true;
      request.onText?.(text);
    },
    onToolStart: (tool) => {
      if (announcedCalls.has(tool.index)) return;
      announcedCalls.add(tool.index);
      request.onToolStart?.(tool);
    },
  };
  const runModel = async (model: string) => withProviderRetry(async (attempt) => {
    request.onAttempt?.({ model, attempt, outcome: 'start' });
    const value = await streamChatOnce(trackedRequest, model);
    request.onAttempt?.({ model, attempt, outcome: 'success' });
    return value;
  }, {
    ...retry,
    shouldRetry: (error, attempt) => !emittedText && (retry.shouldRetry?.(error, attempt) ?? true),
    onRetry: (attempt, delayMs) => request.onAttempt?.({ model, attempt, delayMs, outcome: 'retry' }),
  });
  try {
    const result = await runModel(request.model);
    return { ...result.value, attempts: result.attempts };
  } catch (error) {
    if (emittedText || !request.fallbackModel || request.fallbackModel === request.model || !retryableProviderError(error)) throw error;
    request.onAttempt?.({ model: request.fallbackModel, attempt: 1, outcome: 'fallback' });
    const result = await streamChatOnce(trackedRequest, request.fallbackModel);
    return { ...result, attempts: retry.maxAttempts + 1 };
  }
}

export async function streamChat(request: ChatRequest): Promise<ChatResult> {
  if (!request.provider || request.provider.type === 'openai-compatible') {
    return openAICompatibleStream({ ...request, maxTokens: request.maxTokens ?? 8192 });
  }
  const { providerAdapter } = await import('./providers/index.js');
  return providerAdapter(request.provider.type).stream({
    provider: request.provider, model: request.model, messages: request.messages, tools: request.tools,
    signal: request.signal, timeoutMs: request.timeoutMs, onText: request.onText, onToolStart: request.onToolStart,
    fallbackModel: request.fallbackModel, retry: request.retry, onAttempt: request.onAttempt,
    promptCaching: request.promptCaching, responseFormat: request.responseFormat,
  });
}
