import type { ChatMessage, LlmClient, ToolSpec } from './llm.js';
import type { TraceRecorder } from './trace.js';

export interface AgentTool {
  spec: ToolSpec;
  run(args: Record<string, unknown>): Promise<string>;
}

export interface AgentHooks {
  onDelta?: (text: string) => void;
  onToolStart?: (name: string, args: Record<string, unknown>) => void;
  onToolEnd?: (name: string, result: string, ms: number) => void;
}

export interface AgentOptions {
  llm: LlmClient;
  systemPrompt: string;
  tools?: AgentTool[];
  /** 最多几轮「模型 → 工具」循环，默认 4 */
  maxSteps?: number;
  /** 绝对截止时间（epoch ms），到点就收尾，避免 bench 超时 */
  deadline?: number;
  trace?: TraceRecorder;
  hooks?: AgentHooks;
  signal?: AbortSignal;
}

export interface AgentRunResult {
  answer: string;
  steps: number;
  timedOut: boolean;
}

/**
 * 最小 Agent 闭环：模型自己决定调不调工具，调完把结果回灌，再决定下一步。
 * 没有任何硬编码的「先搜后答」流程，全部由模型驱动。
 */
export class Agent {
  readonly messages: ChatMessage[];

  private llm: LlmClient;
  private tools: AgentTool[];
  private specs: ToolSpec[];
  private maxSteps: number;
  private deadline?: number;
  private trace?: TraceRecorder;
  private hooks: AgentHooks;
  private signal?: AbortSignal;

  constructor(opts: AgentOptions) {
    this.llm = opts.llm;
    this.tools = opts.tools ?? [];
    this.specs = this.tools.map(t => t.spec);
    this.maxSteps = opts.maxSteps ?? 4;
    this.deadline = opts.deadline;
    this.trace = opts.trace;
    this.hooks = opts.hooks ?? {};
    this.signal = opts.signal;
    this.messages = [{ role: 'system', content: opts.systemPrompt }];
  }

  reset(systemPrompt?: string): void {
    this.messages.length = 0;
    this.messages.push({ role: 'system', content: systemPrompt ?? this.messages[0]?.content ?? '' });
  }

  /** 多轮复用同一个 Agent 时，每轮换掉 UI 回调即可 */
  setHooks(hooks: AgentHooks): void {
    this.hooks = hooks;
  }

  async run(userInput: string): Promise<AgentRunResult> {
    this.messages.push({ role: 'user', content: userInput });
    this.trace?.user(userInput);

    let lastContent = '';
    let lastReasoning = '';
    let timedOut = false;
    let step = 0;

    for (; step < this.maxSteps; step++) {
      if (this.isExpired()) {
        timedOut = true;
        break;
      }

      const res = await this.llm.chat(this.messages, {
        tools: this.specs.length ? this.specs : undefined,
        stream: Boolean(this.hooks.onDelta),
        onDelta: this.hooks.onDelta,
        signal: this.signal,
      });

      lastContent = res.content || lastContent;
      lastReasoning = res.reasoning || lastReasoning;

      const assistantMsg: ChatMessage = {
        role: 'assistant',
        content: res.content ?? '',
        ...(res.toolCalls.length ? { tool_calls: res.toolCalls } : {}),
      };
      this.messages.push(assistantMsg);
      this.trace?.assistant(res.content ?? '', res.toolCalls);

      if (res.toolCalls.length === 0) {
        const answer = pickAnswer(res.content, res.reasoning);
        if (answer) return { answer, steps: step + 1, timedOut: false };
      }

      for (const call of res.toolCalls) {
        const name = call.function.name;
        const args = safeParseArgs(call.function.arguments);
        this.hooks.onToolStart?.(name, args);

        const startedAt = Date.now();
        let result: string;
        try {
          result = await this.execute(name, args);
        } catch (e) {
          result = `工具执行失败: ${(e as Error).message}`;
        }
        const ms = Date.now() - startedAt;

        this.trace?.tool(name, args, result, startedAt, Date.now());
        this.hooks.onToolEnd?.(name, result, ms);

        this.messages.push({
          role: 'tool',
          tool_call_id: call.id,
          name,
          content: result,
        });
      }
    }

    return this.finish(lastContent, lastReasoning, timedOut, step);
  }

  /**
   * 收尾：循环因为轮数/时间用完而结束时，再发「不带工具」的请求逼模型给结论。
   *
   * 实测失败模式（bench 轨迹复盘）：模型把 5 轮全用在检索上，每轮 content 都是空的，
   * 只用 reasoning_content 思考，最后交出的答案是「（达到最大工具调用轮数）」这种废话。
   * 所以这里做三件事：多试一次更短的要求、content 空时接受思维链里的结论、再不行才兜底。
   */
  private async finish(
    lastContent: string,
    lastReasoning: string,
    timedOut: boolean,
    step: number,
  ): Promise<AgentRunResult> {
    const lastRole = this.messages[this.messages.length - 1]?.role;
    const hasSlack = this.deadline == null || this.deadline - Date.now() > 10_000;

    if (lastRole === 'tool' && hasSlack && !this.signal?.aborted) {
      const nudges = [
        '（系统提示）资料已经够了，请直接输出最终答案，不要再调用任何工具。',
        '（系统提示）只输出最终答案本身：一句话，给出最具体的数值或名词，不要解释检索过程。',
      ];

      for (const nudge of nudges) {
        try {
          const res = await this.llm.chat([...this.messages, { role: 'user', content: nudge }], {
            stream: Boolean(this.hooks.onDelta),
            onDelta: this.hooks.onDelta,
            signal: this.signal,
            temperature: 0,
          });

          const answer = pickAnswer(res.content, res.reasoning);
          if (answer) {
            this.messages.push({ role: 'assistant', content: answer });
            this.trace?.assistant(answer);
            return { answer, steps: step + 1, timedOut: false };
          }
        } catch {
          // 收尾请求失败就换下一条话术，最后用已有内容兜底
        }
        if (!hasSlack) break;
      }
    }

    const salvaged = pickAnswer(lastContent, lastReasoning);
    return {
      answer:
        salvaged ||
        (timedOut ? '（已到时间上限，未能给出完整结论）' : '（达到最大工具调用轮数，未能给出最终结论）'),
      steps: step,
      timedOut,
    };
  }

  private async execute(name: string, args: Record<string, unknown>): Promise<string> {
    const tool = this.tools.find(t => t.spec.function.name === name);
    if (!tool) {
      return `未知工具: ${name}；可用工具: ${this.tools.map(t => t.spec.function.name).join(', ')}`;
    }
    return tool.run(args);
  }

  private isExpired(): boolean {
    return this.deadline != null && Date.now() >= this.deadline;
  }
}

function safeParseArgs(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return { __raw: raw };
  }
}

/**
 * 从一次响应里取答案。
 *
 * 思考型模型常见「content 空、结论只写在 reasoning_content 里」，直接判空会让整题交白卷；
 * 所以 content 为空时退一步从思维链末尾捞一段，至少把模型推出来的结论交出去。
 */
export function pickAnswer(content: string, reasoning?: string): string {
  const text = (content ?? '').trim();
  if (text) return text;
  if (!reasoning) return '';

  const tail = reasoning
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !/^[#*\-`>]+$/.test(line))
    .slice(-4)
    .join(' ')
    .trim();

  return tail.slice(0, 600);
}