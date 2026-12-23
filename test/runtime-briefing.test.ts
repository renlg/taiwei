import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRuntimeBriefing } from '../src/agent/environment.js';
import { PolicyEngine } from '../src/security/policy.js';
import { DEFAULT_CONFIG, type TaiweiConfig } from '../src/config/config.js';

const GUEST_TOOLS = ['bash', 'read_file', 'write_file', 'browser_navigate', 'web_search', 'rag_search', 'generate_image', 'delegate_task', 'task_start', 'memory_read', 'todo_write'];

function configWithImageModels(): TaiweiConfig {
  const blankKey = String();
  return {
    ...DEFAULT_CONFIG,
    providers: [
      { id: 'text', name: 'Text', type: 'openai-compatible', baseUrl: 'http://x', apiKey: blankKey, defaultModel: 'free', models: [{ id: 'free' }] },
      { id: 'img', name: 'Img', type: 'openai-compatible', modality: 'image', baseUrl: 'http://y', apiKey: blankKey, defaultModel: 'image-free', models: [{ id: 'image-free' }, { id: 'grok-imagine-image-2.0', adminOnly: true }] },
    ],
  } as TaiweiConfig;
}

test('runtime briefing for a guest names denied tools and the sandbox rules', () => {
  const briefing = buildRuntimeBriefing({
    role: 'guest', agentMode: 'build', agentId: 'build', identity: 'guest-demo',
    osUsername: 'guest1', workspaceRoot: '/home/guest1/projects',
    toolNames: GUEST_TOOLS, policy: new PolicyEngine({ rules: [] }),
    config: configWithImageModels(),
  });
  assert.match(briefing, /Role: guest \(sandboxed tenant\)/);
  assert.match(briefing, /Workspace \(default cwd, relative paths resolve here\): \/home\/guest1\/projects/);
  assert.match(briefing, /Tools you can call: .*\bbash\b/);
  assert.match(briefing, /Tools denied for your role.*browser_navigate/);
  assert.match(briefing, /denied for your role.*delegate_task/);
  assert.match(briefing, /generate_image models you may use: image-free/);
  assert.match(briefing, /adminOnly models that will fail for your role: grok-imagine-image-2\.0/);
  assert.match(briefing, /no \/tmp/);
  assert.match(briefing, /无法安全解析路径/);
  assert.match(briefing, /never retry it unchanged/);
});

test('runtime briefing grants adminOnly media models to admins and drops guest-only warnings', () => {
  const briefing = buildRuntimeBriefing({
    role: 'admin', agentMode: 'build', agentId: 'build', workspaceRoot: '/root/workspace',
    toolNames: ['bash', 'generate_image', 'browser_navigate'], policy: new PolicyEngine({ rules: [] }),
    config: configWithImageModels(),
  });
  assert.match(briefing, /Role: admin/);
  assert.doesNotMatch(briefing, /adminOnly models that will fail/);
  assert.match(briefing, /generate_image models you may use: image-free, grok-imagine-image-2\.0/);
  assert.doesNotMatch(briefing, /denied for your role/);
});

test('runtime briefing reflects configured policy rules rather than hardcoded lists', () => {
  const policy = new PolicyEngine({ rules: [{ match: { role: 'guest', tool: 'web_search' }, effect: 'deny' }] });
  const briefing = buildRuntimeBriefing({
    role: 'guest', agentMode: 'build', workspaceRoot: '/home/guest1/projects',
    toolNames: ['web_search', 'rag_search'], policy, config: DEFAULT_CONFIG,
  });
  assert.match(briefing, /denied for your role.*web_search/);
  assert.match(briefing, /Tools you can call: rag_search$/m);
});

test('runtime briefing keeps the admin plan-mode note and skips it for build mode', () => {
  const plan = buildRuntimeBriefing({
    role: 'admin', agentMode: 'plan', agentId: 'plan', workspaceRoot: '/root/workspace',
    toolNames: ['bash', 'read_file'], policy: new PolicyEngine({ rules: [] }), config: DEFAULT_CONFIG,
  });
  assert.match(plan, /Plan mode is read-only/);
  assert.match(plan, /denied for your role.*bash/);

  const build = buildRuntimeBriefing({
    role: 'admin', agentMode: 'build', agentId: 'build', workspaceRoot: '/root/workspace',
    toolNames: ['bash', 'read_file'], policy: new PolicyEngine({ rules: [] }), config: DEFAULT_CONFIG,
  });
  assert.doesNotMatch(build, /Plan mode is read-only/);
});
