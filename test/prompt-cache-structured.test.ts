import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgentContext } from '../src/agent/context.js';
import { MemoryStore } from '../src/memory/store.js';
import { SkillLoader } from '../src/skills/loader.js';
import { normalizeUsage, streamChat } from '../src/llm/client.js';
import { AnthropicAdapter, fromAnthropicResponse, toAnthropicMessages } from '../src/llm/providers/anthropic.js';

test('system prompt keeps a stable prefix and hour-granular volatile tail', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'taiwei-prompt-cache-'));
  const previous = process.env.TAIWEI_HOME;
  process.env.TAIWEI_HOME = directory;
  try {
    const context = new AgentContext(new MemoryStore(), new SkillLoader());
    context.setRetrievedContext('Retrieved RAG context');
    const first = await context.systemPrompt('/workspace', 'Keep answers short.');
    const second = await context.systemPrompt('/workspace', 'Keep answers short.');
    const marker = '\n\nCurrent date and time:';
    assert.equal(first.slice(0, first.indexOf(marker)), second.slice(0, second.indexOf(marker)));
    assert.match(first, /Current date and time: \d{4}-\d{2}-\d{2}T\d{2}:00 UTC/);
    assert.doesNotMatch(first, /Current date and time:.*:\d{2}:\d{2}/);
    assert.ok(first.indexOf('Custom instructions') < first.indexOf(marker));
    assert.ok(first.indexOf('Current workspace') > first.indexOf(marker));
    assert.ok(first.indexOf('Retrieved RAG context') > first.indexOf('Current workspace'));
  } finally {
    if (previous === undefined) delete process.env.TAIWEI_HOME; else process.env.TAIWEI_HOME = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test('Anthropic prompt caching marks the stable system prefix only', async () => {
  const mapped = await toAnthropicMessages([
    { role: 'system', content: 'stable rules\n\nCurrent date and time: 2026-12-07T15:00 UTC\n\nCurrent workspace: /tmp' },
    { role: 'user', content: 'hello' },
  ], true);
  assert.deepEqual(mapped.system, [
    { type: 'text', text: 'stable rules', cache_control: { type: 'ephemeral' } },
    { type: 'text', text: 'Current date and time: 2026-12-07T15:00 UTC\n\nCurrent workspace: /tmp' },
  ]);
});

test('OpenAI-compatible structured output maps to response_format', async () => {
  let body: Record<string, unknown> = {};
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content: '{"answer":"ok"}' } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert(address && typeof address === 'object');
    const provider = { id: 'mock', name: 'Mock JSON Provider', type: 'openai-compatible' as const, baseUrl: `http://127.0.0.1:${address.port}` };
    await streamChat({
      baseUrl: provider.baseUrl, apiKey: '', model: 'mock', provider, messages: [{ role: 'user', content: 'json' }], tools: [],
      responseFormat: { type: 'json_schema', name: 'answer', schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }, strict: true },
    });
    assert.deepEqual(body.response_format, {
      type: 'json_schema',
      json_schema: { name: 'answer', schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }, strict: true },
    });
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('structured output rejection names the provider and Anthropic is explicitly unsupported', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'response_format is unavailable' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert(address && typeof address === 'object');
    const provider = { id: 'strict', name: 'Strict Relay', type: 'openai-compatible' as const, baseUrl: `http://127.0.0.1:${address.port}` };
    await assert.rejects(streamChat({
      baseUrl: provider.baseUrl, apiKey: '', model: 'mock', provider, messages: [], tools: [],
      responseFormat: { type: 'json_schema', name: 'x', schema: { type: 'object' } },
    }), /Structured outputs request rejected by provider "Strict Relay"/);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }

  await assert.rejects(new AnthropicAdapter().stream({
    provider: { id: 'claude', name: 'Claude Relay', type: 'anthropic', baseUrl: 'http://unused.invalid' },
    model: 'claude', messages: [], tools: [], responseFormat: { type: 'json_schema', name: 'x', schema: { type: 'object' } },
  }), /Structured outputs not supported by provider "Claude Relay"/);
});

test('usage normalization adds cache accounting only when reported', () => {
  assert.deepEqual(normalizeUsage({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 }), {
    promptTokens: 100, completionTokens: 5, totalTokens: 105,
  });
  assert.deepEqual(normalizeUsage({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, prompt_tokens_details: { cached_tokens: 80 } }), {
    promptTokens: 100, completionTokens: 5, totalTokens: 105, cachedPromptTokens: 80, uncachedPromptTokens: 20,
  });
  assert.deepEqual(fromAnthropicResponse({ content: [], usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 40, cache_creation_input_tokens: 6 } }).usage, {
    promptTokens: 12, completionTokens: 3, totalTokens: 15, cachedPromptTokens: 40, cacheCreationPromptTokens: 6, uncachedPromptTokens: 12,
  });
});
