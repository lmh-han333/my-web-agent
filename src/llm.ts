import fs from 'node:fs';
import { Agent, ProxyAgent, fetch, type Dispatcher } from 'undici';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatOptions {
  tools?: ToolSpec[];
  temperature?: number;
  maxTokens?: number;
  /** 是否走 SSE 流式（TUI 用 true，bench 用 false） */
  stream?: boolean;
  onDelta?: (text: string) => void;
  signal?: AbortSignal;
}

export interface ChatResponse {
  content: string;
  toolCalls: ToolCall[];
  model: string;
  /** 思考型模型的思维链。content 为空时用它兜底，避免「明明想了却交白卷」 */
  reasoning?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

export interface LlmClientOptions {
  baseUrl: string;
  apiKey: string;
  /** 候选模型名，按顺序尝试；遇到 400/404 这类「模型不存在」错误会自动换下一个 */
  models: string[];
  timeoutMs?: number;
  maxRetries?: number;
}

/**
 * OpenAI 兼容的对话客户端。
 *
 * - 走 undici 而不是全局 fetch：需要按请求指定 dispatcher，把「模型调用」和「网页抓取」
 *   分开走代理（bench 环境里模型调用必须经过 HTTP_PROXY，网页抓取走直连）。
 * - 支持 SSE 流式与非流式两种解析，tool_calls 的分片拼接逻辑两种模式共用。
 */
export class LlmClient {
  private baseUrl: string;
  private apiKey: string;
  private candidates: string[];
  private timeoutMs: number;
  private maxRetries: number;
  private dispatcher?: Dispatcher;

  /** 实际生效的模型名，首次成功调用后确定 */
  model: string;

  constructor(opts: LlmClientOptions, dispatcher?: Dispatcher) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.apiKey = opts.apiKey;
    this.candidates = [...new Set(opts.models.filter(Boolean))];
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.maxRetries = opts.maxRetries ?? 1;
    this.dispatcher = dispatcher;
    this.model = this.candidates[0] ?? 'deepseek-chat';
  }

  async chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<ChatResponse> {
    const errors: string[] = [];

    for (const model of this.candidates) {
      try {
        const res = await this.request(model, messages, opts);
        this.model = model;
        return res;
      } catch (e) {
        const msg = (e as Error).message;
        errors.push(`${model}: ${msg}`);
        if (!isModelMissingError(msg)) throw e;
      }
    }

    throw new Error(`所有候选模型都不可用:\n${errors.join('\n')}`);
  }

  private async request(model: string, messages: ChatMessage[], opts: ChatOptions): Promise<ChatResponse> {
    const body = {
      model,
      messages: messages.map(m => ({
        role: m.role,
        content: m.content ?? '',
        ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
        ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
        ...(m.name ? { name: m.name } : {}),
      })),
      stream: Boolean(opts.stream),
      ...(opts.tools?.length ? { tools: opts.tools, tool_choice: 'auto' } : {}),
      ...(opts.temperature != null ? { temperature: opts.temperature } : {}),
      ...(opts.maxTokens != null ? { max_tokens: opts.maxTokens } : {}),
    };

    const url = `${this.baseUrl}/chat/completions`;
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
            Accept: opts.stream ? 'text/event-stream' : 'application/json',
          },
          body: JSON.stringify(body),
          signal: withTimeout(this.timeoutMs, opts.signal),
          dispatcher: this.dispatcher,
        });

        if (!res.ok) {
          const text = (await res.text()).slice(0, 500);
          const err = new Error(`模型服务返回 HTTP ${res.status}: ${text}`);
          // 4xx 里只有 429 值得重试，其它（含模型不存在）交给上层换模型/放弃
          if (res.status !== 429 && res.status < 500) throw err;
          lastError = err;
          continue;
        }

        return opts.stream ? await parseSse(res, opts.onDelta) : await parseJson(res);
      } catch (e) {
        lastError = e;
        if (opts.signal?.aborted) throw e;
        if (attempt < this.maxRetries) await sleep(400 * (attempt + 1));
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
}

/** 组装 dispatcher：有代理就走代理，并把平台下发的临时 CA 装上 */
export function buildDispatcher(): Dispatcher | undefined {
  const rawProxy =
    process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;

  // 平台可能只给 host:port，undici 要求带协议
  const proxyUrl =
    rawProxy && !/^[a-z][a-z0-9+.-]*:\/\//i.test(rawProxy) ? `http://${rawProxy}` : rawProxy;

  // 不同工具链给的 CA 环境变量不一样：node 认 NODE_EXTRA_CA_CERTS，curl/openssl 系认 SSL_CERT_FILE
  const ca = [process.env.NODE_EXTRA_CA_CERTS, process.env.SSL_CERT_FILE]
    .filter((p): p is string => Boolean(p) && fs.existsSync(p as string))
    .map(p => fs.readFileSync(p))
    .reduce<Buffer | undefined>((acc, buf) => (acc ? Buffer.concat([acc, buf]) : buf), undefined);

  if (proxyUrl) {
    // 代理做 TLS 中间人时必须信任临时 CA，否则握手直接失败。
    // 没有 CA 时只能显式放开校验——这属于降级，会打一条 stderr 提示，别让它悄悄发生。
    if (!ca) {
      process.stderr.write('[warn] 走代理但没找到临时 CA，已放开 TLS 校验（仅影响模型请求）\n');
    }
    return new ProxyAgent({
      uri: proxyUrl,
      requestTls: { ca, rejectUnauthorized: Boolean(ca) },
      proxyTls: { ca },
    });
  }
  if (ca) return new Agent({ connect: { ca } });
  return undefined;
}

async function parseJson(res: Awaited<ReturnType<typeof fetch>>): Promise<ChatResponse> {
  const data = (await res.json()) as {
    model?: string;
    choices?: Array<{ message?: { content?: string | null; tool_calls?: ToolCall[] } }>;
    usage?: ChatResponse['usage'];
  };
  const message = data.choices?.[0]?.message as
    | { content?: string | null; reasoning_content?: string | null; tool_calls?: ToolCall[] }
    | undefined;
  // 有的模型（实测 DeepSeek 走平台网关时）会把工具调用写成正文里的专用标记，
  // 而不是标准的 tool_calls 字段；不还原就等于「模型想干活、我们当它没干活」。
  const extracted = extractDsmlToolCalls(message?.content ?? '');
  const native = normalizeToolCalls(message?.tool_calls ?? []);
  return {
    content: extracted.content,
    toolCalls: native.length ? native : extracted.toolCalls,
    model: data.model ?? '',
    reasoning: message?.reasoning_content ?? undefined,
    usage: data.usage,
  };
}

/**
 * 把正文里内嵌的「伪 tool_calls 标记」还原成真正的工具调用，并把这段标记从正文里摘掉。
 *
 * 实测形态（DeepSeek 的 DSML 标记，分隔符是全角竖线）：
 *   <｜｜DSML｜｜tool_calls>
 *     <｜｜DSML｜｜invoke name="web_fetch">
 *       <｜｜DSML｜｜parameter name="url" string="true">https://…</｜｜DSML｜｜parameter>
 * 只做「结构化标记 → 调用」的翻译，不猜模型意图：解析不出 invoke 就原样返回，交给上层兜底。
 */
export function extractDsmlToolCalls(raw: string): { content: string; toolCalls: ToolCall[] } {
  if (!raw || !raw.includes('｜｜') || !/invoke\s+name=/.test(raw)) return { content: raw, toolCalls: [] };

  // 先按 invoke 切开，再在每个 invoke 里按 parameter 切开：
  // 值一律取到下一个 opening tag 或收尾标签之前，避免把 </…parameter> 一起吞进来。
  const invokes = [...raw.matchAll(/invoke\s+name="([^"]+)"[^>]*>/g)];
  const calls: ToolCall[] = [];

  for (let i = 0; i < invokes.length; i++) {
    const inv = invokes[i];
    const name = (inv[1] ?? '').trim();
    if (!name) continue;
    const bodyStart = (inv.index ?? 0) + inv[0].length;
    const bodyEnd = i + 1 < invokes.length ? invokes[i + 1].index ?? raw.length : raw.length;
    const body = raw.slice(bodyStart, bodyEnd);

    const args: Record<string, unknown> = {};
    const params = [...body.matchAll(/parameter\s+name="([^"]+)"([^>]*)>/g)];
    for (let j = 0; j < params.length; j++) {
      const p = params[j];
      const key = (p[1] ?? '').trim();
      if (!key) continue;
      const start = (p.index ?? 0) + p[0].length;
      const end = j + 1 < params.length ? params[j + 1].index ?? body.length : body.length;
      let value = body.slice(start, end);
      const closeAt = value.indexOf('</');
      if (closeAt >= 0) value = value.slice(0, closeAt);
      value = value.trim();
      if (/string="false"/i.test(p[2] ?? '')) {
        if (/^(true|false)$/i.test(value)) args[key] = value.toLowerCase() === 'true';
        else {
          const n = Number(value);
          args[key] = value !== '' && Number.isFinite(n) ? n : value;
        }
      } else {
        args[key] = value;
      }
    }

    calls.push({
      id: `dsml_${calls.length + 1}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    });
  }

  if (!calls.length) return { content: raw, toolCalls: [] };

  // 标记本身要从正文里删掉：它是调用语法，不是答案，留着会被当结论提交。
  // 从 tool_calls 块的开头整段截断（实测标记总是写在调用之后），再清掉残留符号。
  let content = raw;
  const blockAt = content.search(/<[^>]*tool_calls[^>]*>/);
  const invokeAt = content.search(/<[^>]*invoke[^>]*>/);
  const cutAt = blockAt >= 0 ? blockAt : invokeAt;
  if (cutAt > 0) content = content.slice(0, cutAt);
  content = content
    .replace(/<[^>]*｜｜[^>]*>/g, '')
    .replace(/｜｜[^｜\n]*｜｜?/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { content, toolCalls: calls };
}

/** 解析 SSE：content 增量回调，tool_calls 按 index 拼接分片 */
async function parseSse(res: Awaited<ReturnType<typeof fetch>>, onDelta?: (t: string) => void): Promise<ChatResponse> {
  if (!res.body) throw new Error('流式响应缺少 body');

  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
  let reasoning = '';
  let usage: ChatResponse['usage'];
  const toolCalls: ToolCall[] = [];

  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;

      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;

      let data: any;
      try {
        data = JSON.parse(payload);
      } catch {
        continue;
      }

      if (data.usage) usage = data.usage;
      const delta = data.choices?.[0]?.delta;
      if (!delta) continue;

      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        onDelta?.(delta.content);
      }
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
        reasoning += delta.reasoning_content;
      }

      for (const tc of delta.tool_calls ?? []) {
        const idx: number = tc.index ?? toolCalls.length;
        if (!toolCalls[idx]) {
          toolCalls[idx] = { id: tc.id ?? `call_${idx}`, type: 'function', function: { name: '', arguments: '' } };
        }
        if (tc.id) toolCalls[idx]!.id = tc.id;
        if (tc.function?.name) toolCalls[idx]!.function.name += tc.function.name;
        if (tc.function?.arguments) toolCalls[idx]!.function.arguments += tc.function.arguments;
      }
    }
  }

  const extracted = extractDsmlToolCalls(content);
  const native = normalizeToolCalls(toolCalls.filter(Boolean));
  return {
    content: extracted.content,
    toolCalls: native.length ? native : extracted.toolCalls,
    model: '',
    reasoning: reasoning || undefined,
    usage,
  };
}

function normalizeToolCalls(calls: ToolCall[]): ToolCall[] {
  return calls
    .filter(c => c && c.function?.name)
    .map(c => ({
      id: c.id || `call_${Math.random().toString(36).slice(2, 9)}`,
      type: 'function' as const,
      function: { name: c.function.name, arguments: c.function.arguments || '{}' },
    }));
}

function isModelMissingError(msg: string): boolean {
  return /HTTP 400|HTTP 404/.test(msg) && /model/i.test(msg);
}

function withTimeout(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}