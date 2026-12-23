import type { TaiweiConfig } from '../config/config.js';
import type { PolicyEngine } from '../security/policy.js';

export interface RuntimeBriefingInput {
  role: 'admin' | 'guest';
  agentMode: 'plan' | 'build';
  agentId?: string;
  identity?: string;
  osUsername?: string;
  workspaceRoot: string;
  /** Tool names that will actually be advertised to the model this turn. */
  toolNames: readonly string[];
  policy: PolicyEngine;
  config: TaiweiConfig;
  grantedModels?: ReadonlySet<string>;
  sessionId?: string;
}

function mediaModelsFor(config: TaiweiConfig, modality: 'image' | 'video', role: 'admin' | 'guest', granted?: ReadonlySet<string>): { allowed: string[]; restricted: string[] } {
  const fallback = modality === 'image' ? 'image-free' : 'video-free';
  const allowed = new Set<string>([fallback]);
  const restricted: string[] = [];
  for (const provider of config.providers ?? []) {
    if (provider.modality !== modality) continue;
    for (const model of provider.models ?? []) {
      const id = model.id?.trim();
      if (!id) continue;
      if (model.adminOnly === true && role !== 'admin' && !granted?.has(id)) restricted.push(id);
      else allowed.add(id);
    }
  }
  return { allowed: [...allowed], restricted: [...new Set(restricted)] };
}

/**
 * Builds the per-turn "runtime environment" section that tells the model what it
 * is allowed to do right now. Every fact is derived from the live policy engine
 * and config so the briefing cannot drift away from what dispatch will enforce.
 */
export function buildRuntimeBriefing(input: RuntimeBriefingInput): string {
  const lines: string[] = [];
  const roleLabel = input.role === 'guest' ? 'guest (sandboxed tenant)' : 'admin';
  lines.push('Runtime environment (computed from the server policy for this turn; trust it over guesses):');
  lines.push(`- Role: ${roleLabel}; agent profile: ${input.agentId ?? 'build'} (${input.agentMode} mode); OS user: ${input.osUsername ?? input.identity ?? input.role}`);
  lines.push(`- Workspace (default cwd, relative paths resolve here): ${input.workspaceRoot}`);

  const allowed: string[] = [];
  const denied: string[] = [];
  for (const name of input.toolNames) {
    const decision = input.policy.decide({
      role: input.role, agentMode: input.agentMode, sessionId: input.sessionId ?? 'runtime-briefing',
      tool: name, args: {}, cwd: input.workspaceRoot, workspaceRoot: input.workspaceRoot, identity: input.identity ?? input.role,
    });
    (decision.effect === 'deny' ? denied : allowed).push(name);
  }
  if (allowed.length) lines.push(`- Tools you can call: ${allowed.join(', ')}`);
  if (denied.length) lines.push(`- Tools denied for your role — calling them always returns "denied by policy": ${denied.join(', ')}`);

  if (input.role === 'guest') {
    lines.push('- File tools (read_file/write_file/edit_file/apply_patch) only reach paths inside the workspace; "..", absolute paths elsewhere and symlink escapes are rejected.');
    lines.push('- Shell (bash) is jailed to the workspace: every path in a command must resolve inside it (no /tmp, no ~, no /home, no other project); reading gateway credential files is refused; system commands (sudo, systemctl, service, docker, chown, chmod, mount, apt, crontab, ...) are refused; "nohup ... &" is refused; file commands containing shell wildcards (* ? [ ]) or $variables in paths are refused as "无法安全解析路径"; the shell runs as your own OS account, not the gateway account.');
    lines.push('- The sandbox has no image/office converters (no PIL, no ffmpeg, no convert/dwebp) and no package install rights; do not spend turns probing for them.');
  } else if (input.agentMode === 'plan') {
    lines.push('- Plan mode is read-only: shell commands and file writes are denied.');
  }

  for (const modality of ['image', 'video'] as const) {
    const { allowed: ok, restricted } = mediaModelsFor(input.config, modality, input.role, input.grantedModels);
    if (!ok.length && !restricted.length) continue;
    const parts = [`- ${modality === 'image' ? 'generate_image' : 'generate_video'} models you may use: ${ok.join(', ')}`];
    if (restricted.length) parts.push(`; adminOnly models that will fail for your role: ${restricted.join(', ')}`);
    lines.push(parts.join(''));
  }

  lines.push([
    '- How to work here:',
    '  1. If a call already returned a policy/sandbox/permission error, never retry it unchanged — the server enforces the same rule every time. Pick a listed alternative, or tell the user plainly what your role cannot do.',
    '  2. Do not try to bypass a restriction (base64-encoding files, copying to /tmp, piping through a shell trick, downloading converters). Ask for what you need instead.',
    '  3. Reference images for image/video generation must be public http(s) URLs; local files cannot be uploaded.',
    '  4. Shell commands: keep every path relative to the workspace, avoid wildcards/globs and $variables in file paths, and batch downloads as separate plain "curl -sL -o name url" commands.',
    '  5. Use rag_search for local knowledge (sandbox rules, project conventions) before improvising.',
  ].join('\n'));

  return lines.join('\n');
}
