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

      const assistantMsg: ChatMessage = {
        role: 'assistant',
        content: res.content ?? '',
        ...(res.toolCalls.length ? { tool_calls: res.toolCalls } : {}),
      };
      this.messages.push(assistantMsg);
      this.trace?.assistant(res.content ?? '', res.toolCalls);

      if (res.toolCalls.length === 0) {
        return { answer: res.content.trim(), steps: step + 1, timedOut: false };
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

    return this.finish(lastContent, timedOut, step);
  }

  /**
   * 收尾：如果循环是因为轮数/时间用完而结束，且最后一条是工具结果，
   * 就再发一次「不带工具」的请求，逼模型把结论说出来，
   * 避免出现「检索了一堆但没答案」的情况。
   */
  private async finish(lastContent: string, timedOut: boolean, step: number): Promise<AgentRunResult> {
    const lastRole = this.messages[this.messages.length - 1]?.role;
    const hasSlack = this.deadline == null || this.deadline - Date.now() > 15_000;

    if (lastRole === 'tool' && hasSlack && !this.signal?.aborted) {
      try {
        const res = await this.llm.chat(
          [
            ...this.messages,
            { role: 'user', content: '（系统提示）资料已经够了，请直接输出最终答案，不要再调用任何工具。' },
          ],
          { stream: Boolean(this.hooks.onDelta), onDelta: this.hooks.onDelta, signal: this.signal },
        );

        if (res.content.trim()) {
          this.messages.push({ role: 'assistant', content: res.content });
          this.trace?.assistant(res.content);
          return { answer: res.content.trim(), steps: step + 1, timedOut: false };
        }
      } catch {
        // 收尾请求失败就用已有内容兜底
      }
    }

    return {
      answer:
        lastContent.trim() ||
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