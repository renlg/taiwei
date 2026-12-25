import { loadConfig, type TaiweiConfig } from '../../config/config.js';
import type { ToolSpec, ToolContext } from '../registry.js';

interface MediaItem {
  url?: unknown;
  video_url?: unknown;
  b64_json?: unknown;
}

interface MediaResponse {
  data?: MediaItem[];
  error?: { message?: unknown } | string;
  message?: unknown;
}

class MediaHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'MediaHttpError';
  }
}

function errorMessage(body: MediaResponse, status: number): string {
  if (typeof body.error === 'string' && body.error.trim()) return body.error;
  if (body.error && typeof body.error === 'object' && typeof body.error.message === 'string' && body.error.message.trim()) return body.error.message;
  if (typeof body.message === 'string' && body.message.trim()) return body.message;
  return `上游服务返回 HTTP ${status}`;
}

async function postMedia(path: string, payload: Record<string, unknown>, context: ToolContext): Promise<MediaResponse> {
  const config = await loadConfig();
  const signal = context.signal;
  const response = await fetch(`${config.baseUrl.replace(/\/$/, '')}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: JSON.stringify(payload),
    signal,
  });
  const raw = await response.text();
  let body: MediaResponse;
  try { body = raw ? JSON.parse(raw) as MediaResponse : {}; }
  catch { body = { message: raw }; }
  if (!response.ok) throw new MediaHttpError(errorMessage(body, response.status), response.status);
  return body;
}

function argumentString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function imageCount(value: unknown): number {
  const count = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 1;
  return Math.min(4, Math.max(1, count));
}

export function findModelAdminOnly(config: TaiweiConfig, providerId: string | undefined, modelId: string): boolean {
  const preferred = providerId ? config.providers.find((provider) => provider.id === providerId) : undefined;
  const preferredModel = preferred?.models?.find((model) => model.id === modelId);
  if (preferredModel) return preferredModel.adminOnly === true;
  return config.providers.some((provider) => provider.models?.some((model) => model.id === modelId && model.adminOnly === true));
}

function mediaProviderId(config: TaiweiConfig, modality: 'image' | 'video', modelId: string): string | undefined {
  return config.providers.find((provider) => provider.modality === modality
    && provider.models?.some((model) => model.id === modelId))?.id;
}

async function configuredImageModels(): Promise<string[]> {
  try {
    const config = await loadConfig();
    const models = config.providers
      .filter((provider) => provider.modality === 'image')
      .flatMap((provider) => provider.models ?? [])
      .map((model) => model.id.trim())
      .filter(Boolean);
    return models.length ? [...new Set(['image-free', ...models])] : ['image-free'];
  } catch {
    return ['image-free'];
  }
}

async function configuredVideoModels(): Promise<string[]> {
  try {
    const config = await loadConfig();
    const models = config.providers
      .filter((provider) => provider.modality === 'video')
      .flatMap((provider) => provider.models ?? [])
      .map((model) => model.id.trim())
      .filter(Boolean);
    return models.length ? [...new Set(['video-free', ...models])] : ['video-free'];
  } catch {
    return ['video-free'];
  }
}

function isUpstream4xx(error: unknown): boolean {
  if (error instanceof MediaHttpError) return error.status >= 400 && error.status < 500;
  const message = error instanceof Error ? error.message : String(error);
  return /上游服务返回 HTTP 4\d\d|(?:^|\D)(?:400|401|402|403|404|405|406|407|408|409|410|411|412|413|414|415|416|417|418|421|422|423|424|425|426|428|429|431|451)(?:\D|$)/.test(message);
}

interface ModelParamDef { default?: string; example: string; description: string }

interface ModelSpec {
  name: string;
  match: (model: string) => boolean;
  params: Record<string, ModelParamDef>;
}

const MODEL_SPECS: ModelSpec[] = [
  {
    name: 'grok-imagine',
    match: (model) => model.startsWith('grok-imagine'),
    params: {
      aspect_ratio: { default: '1:1', example: '16:9', description: '宽高比，可选 2:1 / 20:9 / 19.5:9 / 16:9 / 4:3 / 3:2 / 1:1 / 2:3 / 3:4 / 9:16 / 9:19.5 / 9:20 / 1:2' },
      resolution: { default: '1k', example: '1k', description: '分辨率，1k 标准 / 2k 高清' },
      quality: { example: 'low', description: '仅支持 low / medium，不要传 high' },
      n: { example: '1', description: '一次生成数量，最多 4' },
      image: { example: 'https://example.com/ref.png', description: '参考图 URL（可选）' },
    },
  },
  {
    name: 'agnes-image / nano-banana / image-free',
    match: (model) => model.startsWith('agnes-image') || model === 'image-free' || model.startsWith('nano-banana'),
    params: {
      size: { default: '1024x1024', example: '1024x1024', description: '宽xH，宽高须为 32 的整数倍、长边不超过 2048、总像素约 400 万内' },
      quality: { example: 'high', description: 'low / medium / high' },
      n: { example: '1', description: '一次最多 4 张' },
      image: { example: 'https://example.com/ref.png', description: '参考图 URL（可选）' },
    },
  },
];

const FALLBACK_IMAGE_SPEC: ModelSpec = {
  name: 'OpenAI 兼容图片模型',
  match: () => true,
  params: {
    size: { default: '1024x1024', example: '1024x1024', description: '宽xH，宽高须为 32 的整数倍、长边不超过 2048' },
    quality: { example: 'high', description: 'low / medium / high' },
    n: { example: '1', description: '一次最多 4 张' },
    image: { example: 'https://example.com/ref.png', description: '参考图 URL（可选）' },
  },
};

function imageModelSpec(model: string): ModelSpec {
  return MODEL_SPECS.find((spec) => spec.match(model)) ?? FALLBACK_IMAGE_SPEC;
}

function buildParamExample(spec: ModelSpec): string {
  const example: Record<string, unknown> = { prompt: '描述内容', model: '模型名' };
  for (const [key, def] of Object.entries(spec.params)) {
    example[key] = def.default ?? def.example;
  }
  return JSON.stringify(example, null, 2);
}

const VIDEO_HINT = '视频模型参数：prompt（必填）、model、duration（1-15 秒）、size（480p / 720p / 1080p / 4k 或 WxH）、quality（low / medium / high，别名 480p/720p/1080p）、image（参考图 URL，可选）。';

async function mediaFailure(prefix: string, model: string, error: unknown, context: ToolContext, spec?: ModelSpec): Promise<string> {
  const message = error instanceof Error ? error.message : String(error);
  if (!isUpstream4xx(error)) return `${prefix}: ${message}`;
  if (spec) {
    return `${prefix}: ${message}\n\n${spec.name} 支持的参数示例：\n\`\`\`json\n${buildParamExample(spec)}\n\`\`\`\n请根据以上参数示例重新调用，不要传入未列出的字段。`;
  }
  return `${prefix}: ${message}\n\n${VIDEO_HINT}`;
}

function extraPayload(args: Record<string, unknown>, standardFields: ReadonlySet<string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([key]) => !standardFields.has(key)));
}

const IMAGE_STANDARD_FIELDS = new Set(['prompt', 'model', 'n', 'size', 'quality', 'aspect_ratio', 'resolution', 'image']);
const VIDEO_STANDARD_FIELDS = new Set(['prompt', 'model', 'duration', 'size', 'quality', 'image', 'aspect_ratio']);

function imageMarkdown(item: MediaItem | undefined, index?: number): string | null {
  const label = index === undefined ? '生成的图片' : `生成的图片 ${index}`;
  if (typeof item?.url === 'string' && item.url.trim()) return `![${label}](${item.url})`;
  if (typeof item?.b64_json === 'string' && item.b64_json.trim()) return `![${label}](data:image/png;base64,${item.b64_json})`;
  return null;
}

const IMAGE_URL_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg']);

function validateReferenceImage(url: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '参考图 URL 必须是 http/https 协议';
    const ext = (parsed.pathname.match(/\.[a-zA-Z0-9]+$/) || [''])[0].toLowerCase();
    if (ext && IMAGE_URL_EXTENSIONS.has(ext)) return null;
    return `参考图 URL 不是图片类型（${url}）。只有图片文件（png/jpg/jpeg/webp/gif/bmp）才能用作参考图`;
  } catch {
    return `参考图 URL 无效（${url}）`;
  }
}

export const imageGenTool: ToolSpec = {
  name: 'generate_image',
  description: '生成图片。当用户要求画图/生成图片/设计图/示意图/海报/头像/logo等视觉内容时调用。不同模型参数不同：grok-imagine 系列用 aspect_ratio+resolution（不用 size）；agnes-image / nano-banana / image-free 用 size（不用 aspect_ratio/resolution）。只传目标模型支持的参数，不要传不支持的字段。生成结果会自动在聊天中显示。',
  parameters: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: '要生成的图片内容描述。' },
      model: { type: 'string', enum: await configuredImageModels(), default: 'image-free' },
      size: { type: 'string', description: '图片尺寸如 1024x1024（仅 agnes-image / nano-banana / image-free 使用，grok-imagine 忽略此字段）。' },
      aspect_ratio: {
        type: 'string',
        enum: ['2:1', '20:9', '19.5:9', '16:9', '4:3', '3:2', '1:1', '2:3', '3:4', '9:16', '9:19.5', '9:20', '1:2'],
        description: '图片宽高比，仅 grok-imagine 模型使用，其他模型忽略。',
      },
      resolution: {
        type: 'string',
        enum: ['1k', '2k'],
        description: '图片分辨率，仅 grok-imagine 模型使用，1k 标准、2k 高清。',
      },
      n: { type: 'integer', description: '生成图片数量（最多 4 张），多张会依次生成。', default: 1, minimum: 1, maximum: 4 },
      quality: { type: 'string', enum: ['low', 'medium', 'high'], description: '图片质量。不是所有模型都支持：grok-imagine 仅支持 low/medium；不传则使用模型默认值。' },
      image: { type: 'string', description: '参考图 URL（可选）；上游暂不保证支持参考图。' },
    },
    required: ['prompt'],
    additionalProperties: true,
  },
  async execute(args, context) {
    const prompt = argumentString(args.prompt, '');
    if (!prompt) return '图片生成失败: prompt 不能为空';
    try {
      const model = argumentString(args.model, 'image-free');
      const config = await loadConfig();
      if (context.role !== 'admin' && findModelAdminOnly(config, mediaProviderId(config, 'image', model), model) && !context.grantedModels?.has(model)) {
        return '图片生成失败: 你没有权限使用该模型，仅管理员可用';
      }
      const spec = imageModelSpec(model);
      const count = imageCount(args.n);
      const referenceImage = argumentString(args.image, '');
      const imageError = validateReferenceImage(referenceImage);
      if (imageError) return `图片生成失败: ${imageError}`;
      const images: string[] = [];
      for (let index = 0; index < count; index += 1) {
        const requestPrompt = count > 1 && !referenceImage ? `${prompt}, variation ${index + 1}` : prompt;
        const payload: Record<string, unknown> = {
          ...extraPayload(args, IMAGE_STANDARD_FIELDS),
          model,
          prompt: requestPrompt,
        };
        if (spec.params.aspect_ratio) payload.aspect_ratio = argumentString(args.aspect_ratio, spec.params.aspect_ratio.default ?? '1:1');
        if (spec.params.resolution) payload.resolution = argumentString(args.resolution, spec.params.resolution.default ?? '1k');
        if (spec.params.size) payload.size = argumentString(args.size, spec.params.size.default ?? '1024x1024');
        if (spec.params.quality && args.quality !== undefined) payload.quality = argumentString(args.quality, '');
        if (spec.params.n) payload.n = 1;
        if (spec.params.image && referenceImage) payload.image = referenceImage;
        const body = await postMedia('/images/generations', payload, context);
        const markdown = imageMarkdown(body.data?.[0], count > 1 ? index + 1 : undefined);
        if (!markdown) return '图片生成失败: 上游响应中没有图片 URL 或 b64_json';
        images.push(markdown);
      }
      return count > 1
        ? `图片生成成功（${count} 张）：\n${images.join('\n')}`
        : `图片生成成功：\n${images[0]}`;
    } catch (error) {
      if (context.signal?.aborted) throw error;
      return mediaFailure('图片生成失败', argumentString(args.model, 'image-free'), error, context, imageModelSpec(argumentString(args.model, 'image-free')));
    }
  },
};

function clampDuration(value: unknown): number {
  const duration = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 5;
  return Math.min(15, Math.max(1, duration));
}

type VideoTaskResponse = MediaResponse & Record<string, unknown>;

const VIDEO_POLL_INTERVAL_MS = 5_000;
const VIDEO_POLL_TIMEOUT_MS = Number.POSITIVE_INFINITY;

async function getMedia(path: string, context: ToolContext, timeoutMs = 60_000): Promise<VideoTaskResponse> {
  const config = await loadConfig();
  const signal = context.signal;
  const response = await fetch(`${config.baseUrl.replace(/\/$/, '')}${path}`, {
    method: 'GET',
    headers: {
      ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
    },
    signal,
  });
  const raw = await response.text();
  let body: VideoTaskResponse;
  try { body = raw ? JSON.parse(raw) as VideoTaskResponse : {}; }
  catch { body = { message: raw }; }
  if (!response.ok) throw new MediaHttpError(errorMessage(body, response.status), response.status);
  return body;
}

function compactJson(value: unknown, maxLength = 500): string {
  let text: string;
  try { text = JSON.stringify(value); }
  catch { text = String(value); }
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function taskIdFrom(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const candidate = value.trim();
  const videoId = candidate.match(/video_[A-Za-z0-9_-]+/)?.[0];
  if (videoId) return videoId;
  const pathId = candidate.match(/\/videos\/([^/?#]+)/)?.[1];
  if (pathId) return pathId;
  if (/^[A-Za-z0-9._-]+$/.test(candidate)) return candidate;
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    return taskIdFrom(parsed.video_id) ?? taskIdFrom(parsed.id) ?? taskIdFrom(parsed.task_id);
  } catch {
    return null;
  }
}

function findMp4Url(value: unknown, seen = new Set<object>()): string | null {
  if (typeof value === 'string') {
    const candidate = value.trim();
    return /^https?:\/\/.*\.mp4$/i.test(candidate) ? candidate : null;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findMp4Url(item, seen);
      if (found) return found;
    }
    return null;
  }
  for (const item of Object.values(value as Record<string, unknown>)) {
    const found = findMp4Url(item, seen);
    if (found) return found;
  }
  return null;
}

function videoTaskError(value: unknown): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    const message = (value as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  return compactJson(value);
}

function waitForVideoPoll(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, VIDEO_POLL_INTERVAL_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export const videoGenTool: ToolSpec = {
  name: 'generate_video',
  description: '生成视频。当用户要求生成/制作视频时调用。时长限制 1-15 秒，超过 15 秒会自动截断为 15 秒。生成结果会自动在聊天中显示。',
  parameters: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: '要生成的视频内容描述。' },
      model: { type: 'string', enum: await configuredVideoModels(), default: 'video-free' },
      duration: { type: 'number', description: '视频时长（秒），会限制在 1 到 15 秒。', default: 10, minimum: 1, maximum: 15 },
      size: { type: 'string', description: '480p、720p、1080p、4k 或 WxH。', default: '720p' },
      quality: { type: 'string', enum: ['low', 'medium', 'high'], description: '视频质量别名：low→480p、medium→720p、high→1080p；同时提供 size 时以 size 为准。', default: 'medium' },
      aspect_ratio: {
        type: 'string',
        enum: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
        description: '画面比例（横竖屏方向）。不传默认 16:9 横版；要竖版传 9:16。像素尺寸由 size 档位 + 本比例推导，不能直接指定像素。',
        default: '16:9',
      },
      image: { type: 'string', description: '参考图/首帧图片 URL（可选）；上游支持可能有限。' },
    },
    required: ['prompt'],
    additionalProperties: true,
  },
  async execute(args, context) {
    const prompt = argumentString(args.prompt, '');
    if (!prompt) return '视频生成失败: prompt 不能为空';
    try {
      const model = argumentString(args.model, 'video-free');
      const config = await loadConfig();
      if (context.role !== 'admin' && findModelAdminOnly(config, mediaProviderId(config, 'video', model), model) && !context.grantedModels?.has(model)) {
        return '视频生成失败: 你没有权限使用该模型，仅管理员可用';
      }
      const qualitySizes: Record<string, string> = { low: '480p', medium: '720p', high: '1080p' };
      const requestedSize = argumentString(args.size, '');
      const quality = argumentString(args.quality, 'medium');
      const aspectRatio = argumentString(args.aspect_ratio, '16:9');
      const referenceImage = argumentString(args.image, '');
      const imageError = validateReferenceImage(referenceImage);
      if (imageError) return `视频生成失败: ${imageError}`;
      const body = await postMedia('/videos', {
        ...extraPayload(args, VIDEO_STANDARD_FIELDS),
        model,
        prompt,
        duration: clampDuration(args.duration === undefined ? 10 : args.duration),
        size: requestedSize || qualitySizes[quality] || '720p',
        aspect_ratio: aspectRatio,
        ...(referenceImage ? { image: referenceImage } : {}),
      }, context);
      const task = body as VideoTaskResponse;
      const videoId = taskIdFrom(task.video_id) ?? taskIdFrom(task.id) ?? taskIdFrom(task.task_id);
      if (!videoId) return `视频生成失败: 创建响应中没有可用的视频任务 ID: ${compactJson(body)}`;

      const deadline = Date.now() + VIDEO_POLL_TIMEOUT_MS;
      let lastStatus = 'unknown';
      let lastError: unknown = null;
      while (Date.now() < deadline) {
        const poll = await getMedia(`/videos/${encodeURIComponent(videoId)}`, context, deadline - Date.now());
        lastStatus = typeof poll.internal_status === 'string' ? poll.internal_status : 'unknown';
        lastError = poll.error;
        if (poll.error != null || ['failed', 'error'].includes(lastStatus.toLowerCase())) {
          return `视频生成失败: ${poll.error != null ? videoTaskError(poll.error) : lastStatus}`;
        }
        if (lastStatus.toLowerCase() === 'completed') {
          const url = findMp4Url(poll);
          if (url) return `视频生成成功：\n[▶️ 查看视频](${url})\n${url}`;
          return `视频生成失败: 任务已完成但响应中没有 mp4 URL: ${compactJson(poll)}`;
        }
        await waitForVideoPoll(context.signal);
      }
      return `视频生成失败: 等待视频生成超时（internal_status=${lastStatus}, error=${compactJson(lastError)}）`;
    } catch (error) {
      if (context.signal?.aborted) throw error;
      return mediaFailure('视频生成失败', argumentString(args.model, 'video-free'), error, context);
    }
  },
};
