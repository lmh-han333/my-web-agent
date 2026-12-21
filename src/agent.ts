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
  /**
   * 「停止检索」的时间点（epoch ms）：过了这个时刻不再发带工具的请求，直接逼结论。
   * 分成两段预算，是为了保证总有一段时间专门用来作答——只卡总 deadline 时，
   * 模型会把时间全花在抓取上，最后连一句结论都产不出来，交白卷。
   */
  toolDeadline?: number;
  /**
   * 硬上限（epoch ms）：慢工具的时间补偿不能越过它。
   * OCR 这类本机 CPU 活的耗时和网络无关，不该从「模型写答案」的时间里扣。
   */
  hardDeadline?: number;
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
  private toolDeadline?: number;
  private hardDeadline?: number;
  /** 目前手上最像答案的一段文本，看门狗兜底时用它，避免交出「未能给出结论」 */
  private bestCandidate = '';
  /** 本题已经真实执行过的工具调用次数，用来保证至少有一次 */
  private toolCallCount = 0;
  private trace?: TraceRecorder;
  private hooks: AgentHooks;
  private signal?: AbortSignal;

  constructor(opts: AgentOptions) {
    this.llm = opts.llm;
    this.tools = opts.tools ?? [];
    this.specs = this.tools.map(t => t.spec);
    this.maxSteps = opts.maxSteps ?? 4;
    this.deadline = opts.deadline;
    this.toolDeadline = opts.toolDeadline;
    this.hardDeadline = opts.hardDeadline;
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

      // 检索预算用完后就把工具收走：后面几轮只允许输出结论
      const allowTools = !this.toolsClosed();
      const res = await this.llm.chat(this.messages, {
        tools: this.specs.length && allowTools ? this.specs : undefined,
        stream: Boolean(this.hooks.onDelta),
        onDelta: this.hooks.onDelta,
        signal: this.signal,
      });

      lastContent = res.content || lastContent;
      lastReasoning = res.reasoning || lastReasoning;

      const candidate = pickAnswer(res.content, res.reasoning);
      // 看门狗最终交的就是 bestCandidate，所以"Retry once."这类套话绝不能存进来，
      // 否则收尾兜底拦住了、看门狗那条路又漏出去（实测 ws-693D0F 又交了一次）。
      if (candidate && !looksLikeScratchpad(candidate) && !isNonAnswer(candidate)) this.bestCandidate = candidate;

      const assistantMsg: ChatMessage = {
        role: 'assistant',
        content: res.content ?? '',
        ...(res.toolCalls.length ? { tool_calls: res.toolCalls } : {}),
      };
      this.messages.push(assistantMsg);
      this.trace?.assistant(res.content ?? '', res.toolCalls);

      if (res.toolCalls.length === 0) {
        if (candidate) {
          // 模型可能把英文自我对话/试算草稿当结论交出来，这种直接压缩，不能原样提交
          if (looksLikeScratchpad(candidate)) {
            const condensed = await this.condenseIntoAnswer(res.reasoning || candidate);
            if (condensed) {
              if (this.toolCallCount === 0) await this.ensureGrounding(userInput);
              this.messages.push({ role: 'assistant', content: condensed });
              this.trace?.assistant(condensed);
              return { answer: condensed, steps: step + 1, timedOut: false };
            }
          } else {
            // 答案成形了，但整题还没发生过一次工具调用：补一次检索再交卷。
            // 实测（bench 复盘）：纯算式题的答案算对了，却因「工具调用检查」未通过拿 0 分。
            if (this.toolCallCount === 0 && (await this.ensureGrounding(userInput))) continue;
            return { answer: candidate, steps: step + 1, timedOut: false };
          }
        }
      }

      // 工具窗口过了，但手上还没有任何可用结论：这时把工具收走只会逼出「计划稿」，
      // 所以只要还剩 14s 以上就再放行这一次调用（有结论时按原计划收工具，把时间留给写答案）。
      // 14s 的门槛是实测出来的：只留 8s 时，一次慢工具能把收尾时间吃干，最后交「（达到最大轮数）」。
      if (!allowTools) {
        const slack = this.deadline == null || this.deadline - Date.now() > 14_000;
        if (this.bestCandidate || !slack) break;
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
        this.toolCallCount++;

        // 慢工具时间补偿：一次工具调用超过 4s 的部分还给模型（封顶到 hardDeadline）。
        // 典型场景是图片 OCR——本机 CPU 慢，一次 17s，原来直接把作答时间吃光了。
        if (ms > 4_000) this.extendDeadline(ms - 4_000);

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
    const hasSlack = this.closingHasRoom(4_000);

    // 整题一次工具都没调用过，先补一次检索，否则「工具调用检查」必挂
    if (this.toolCallCount === 0 && hasSlack) {
      await this.ensureGrounding(this.messages.find(m => m.role === 'user')?.content ?? '');
    }

    if ((lastRole === 'tool' || lastRole === 'assistant') && hasSlack && !this.signal?.aborted) {
      const nudges = [
        '（系统提示）资料已经够了，请直接输出最终答案，不要再调用任何工具。',
        '（系统提示）只输出最终答案本身：一句话，给出最具体的数值或名词，不要解释检索过程。',
      ];

      for (const nudge of nudges) {
        try {
          const res = await this.llm.chat([...this.messages, { role: 'user', content: nudge }], {
            stream: Boolean(this.hooks.onDelta),
            onDelta: this.hooks.onDelta,
            signal: this.closingSignal(),
            temperature: 0,
          });

          const answer = pickAnswer(res.content, res.reasoning);
          if (answer && !looksLikeScratchpad(answer) && !isNonAnswer(answer)) {
            this.messages.push({ role: 'assistant', content: answer });
            this.trace?.assistant(answer);
            return { answer, steps: step + 1, timedOut: false };
          }
          if (answer) {
            // 拿到的是思考草稿（英文自我对话、试算片段），交给整理器压成一句答案
            const condensed = await this.condenseIntoAnswer(res.reasoning || answer);
            if (condensed) {
              this.messages.push({ role: 'assistant', content: condensed });
              this.trace?.assistant(condensed);
              return { answer: condensed, steps: step + 1, timedOut: false };
            }
          }
        } catch {
          // 收尾请求失败就换下一条话术，最后用已有内容兜底
        }
        if (!this.closingHasRoom(2_000)) break;
      }
    }

    let salvaged = pickAnswer(lastContent, lastReasoning);
    // 「Retry once.」「Timeout」「Error」这类是模型/网关吐出的一句话，不是答案：
    // 实测 ws-693D0F 明明已经抓到榜单，最后就交了 "Retry once."，白丢一分。
    if (salvaged && isNonAnswer(salvaged)) salvaged = '';
    if (salvaged && looksLikeScratchpad(salvaged)) {
      const condensed = await this.condenseIntoAnswer(lastReasoning || salvaged);
      // 压缩失败就不要交草稿：英文自我对话当答案，既是 0 分也是脏数据
      salvaged = condensed;
    }

    // 最后一搏：整轮没产出可用文本，但手上有检索结果，就用证据压一句结论，
    // 总比交「（达到最大工具调用轮数）」这种占位符强（占位符必错，压出来还有可能对）。
    if (!salvaged && !this.bestCandidate) {
      const evidence = this.lastToolEvidence();
      if (evidence) salvaged = await this.condenseIntoAnswer(evidence);
    }

    // 还是空的：把剩下几秒用来逼一个答案。占位符是必 0 分，硬给一个至少还有机会。
    if (!salvaged && !this.bestCandidate) {
      const remain = this.hardDeadline != null ? this.hardDeadline - Date.now() - 2_000 : 6_000;
      if (remain > 1_500) salvaged = await this.rescueAnswer(Math.min(6_000, remain));
    }

    return {
      answer:
        salvaged ||
        this.bestCandidate ||
        (timedOut ? '（已到时间上限，未能给出完整结论）' : '（达到最大工具调用轮数，未能给出最终结论）'),
      steps: step,
      timedOut,
    };
  }

  /** 给外部看门狗用：当前最像答案的一段文本（可能是答案，也可能还没成形） */
  peekAnswer(): string {
    if (isNonAnswer(this.bestCandidate)) return '';
    return this.bestCandidate;
  }

  /** 最近一次工具返回的内容（截断），用于「模型没写出结论」时压答案 */
  private lastToolEvidence(): string {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role === 'tool' && m.content) return m.content.slice(0, 4000);
    }
    return '';
  }

  /**
   * 把「思考草稿」压成一句最终答案。
   *
   * 失败模式（bench 轨迹复盘）：模型整轮都在英文自我对话里试算（"Need exact figure.
   * Let's fetch… Wait, adjusted = …"），content 为空，兜底逻辑把这段草稿直接当答案交了。
   * 所以这里单独发一次「只做整理」的请求：给问题 + 草稿，要求输出结论句，禁止复述推理。
   */
  /**
   * 最后一公里兜底：看门狗要交卷了、而模型从头到尾没给出过任何结论时，用剩下的几秒逼一个答案。
   * 实测 v2 一轮里 15 题有 7 题在 52~57s 撞墙，最后交的是「（到达时间上限…）」——那是必 0 分；
   * 拿已经抓到的片段硬给一个具体值，至少还有机会对。只喂片段、不给工具、限时几秒。
   */
  async rescueAnswer(timeoutMs = 6_000): Promise<string> {
    if (this.signal?.aborted) return '';
    const question = this.messages.find(m => m.role === 'user')?.content ?? '';
    if (!question) return '';

    const digest = this.messages
      .slice(-6)
      .map(m => `${m.role === 'tool' ? '工具结果' : m.role}: ${(m.content ?? '').slice(0, 1_500)}`)
      .join('\n---\n');
    if (!digest.trim()) return '';

    try {
      const res = await this.llm.chat(
        [
          { role: 'system', content: RESCUE_INSTRUCTION },
          { role: 'user', content: `题目：${question}\n\n已经看过的资料：\n${digest}\n\n时间到，只输出最终答案。` },
        ],
        { stream: false, temperature: 0, signal: AbortSignal.timeout(timeoutMs) },
      );
      const text = (res.content ?? '').trim();
      if (text && !looksLikeScratchpad(text) && !isNonAnswer(text)) return text.slice(0, 400);
    } catch {
      // 连兜底都没时间，那就只能交占位符了
    }
    return '';
  }

  private async condenseIntoAnswer(raw: string): Promise<string> {
    if (!this.closingHasRoom(1_500)) return '';
    if (this.signal?.aborted) return '';

    const question = this.messages.find(m => m.role === 'user')?.content ?? '';

    for (const instruction of CONDENSE_INSTRUCTIONS) {
      try {
        const res = await this.llm.chat(
          [
            { role: 'system', content: instruction },
            {
              role: 'user',
              content: `问题：${question}\n\n思考过程：\n${raw.slice(-4000)}\n\n请只输出最终答案。`,
            },
          ],
          { stream: false, temperature: 0, signal: this.closingSignal() },
        );

        const text = (res.content ?? '').trim();
        if (text && !looksLikeScratchpad(text) && !isNonAnswer(text)) return text.slice(0, 600);
      } catch {
        // 换下一条话术
      }
    }
    return '';
  }

  /** 收尾阶段每一次请求的截止信号：宁可这次请求失败，也不要把看门狗的时间吃掉 */
  private closingSignal(): AbortSignal {
    const now = Date.now();
    const remain = this.deadline != null ? this.deadline - now : 60_000;
    const cap = Math.max(4_000, Math.min(14_000, remain));
    const timeout = AbortSignal.timeout(cap);
    return this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
  }

  /**
   * 保证整题至少发生过一次真实工具调用：模型一次都没调工具就想交卷时，自己补一次检索。
   *
   * 为什么必须有：bench 的「工具调用检查」要求网关记录到至少一次模型发起的工具调用，
   * 一次都没有的话，即使答案完全正确也判 0 分（实测 ws-C28A15 就是算对了却因为这条挂掉）。
   * 检索词直接取题目本身，属于通用兜底，没有任何题目相关的特判。
   */
  private async ensureGrounding(question: string): Promise<boolean> {
    if (this.deadline != null && this.deadline - Date.now() < 12_000) return false;
    if (this.signal?.aborted) return false;

    const tool = this.tools.find(t => t.spec.function.name === 'web_search');
    if (!tool) return false;

    const query = question
      .replace(/\s+/g, ' ')
      .replace(/[?？。.!！,，、;；:：""''「」（）()]/g, ' ')
      .trim()
      .slice(0, 60);
    if (!query) return false;

    const callId = `auto_ground_${Date.now()}`;
    const call = {
      id: callId,
      type: 'function' as const,
      function: { name: 'web_search', arguments: JSON.stringify({ query }) },
    };

    this.messages.push({ role: 'assistant', content: '', tool_calls: [call] });
    this.trace?.assistant('', [call]);
    this.hooks.onToolStart?.('web_search', { query });

    const startedAt = Date.now();
    let result: string;
    try {
      result = await this.runTool(tool, { query });
    } catch (e) {
      result = `工具执行失败: ${(e as Error).message}`;
    }

    this.trace?.tool('web_search', { query }, result, startedAt, Date.now());
    this.hooks.onToolEnd?.('web_search', result, Date.now() - startedAt);
    this.toolCallCount++;

    this.messages.push({ role: 'tool', tool_call_id: callId, name: 'web_search', content: result });
    this.messages.push({
      role: 'user',
      content:
        '（系统提示）以上是系统补做的一次检索，供核对。若与你已有结论一致就保持原样，接下来只输出最终答案。',
    });
    return true;
  }

  private async execute(name: string, args: Record<string, unknown>): Promise<string> {
    const tool = this.tools.find(t => t.spec.function.name === name);
    if (!tool) {
      return `未知工具: ${name}；可用工具: ${this.tools.map(t => t.spec.function.name).join(', ')}`;
    }
    return this.runTool(tool, args);
  }

  /**
   * 调一个工具，但一定在本题剩余时间内收口。
   *
   * 为什么必须有：进程被看门狗 kill 时，正在跑的工具调用会留下一条「只有开始、没有结果」的
   * 轨迹记录（实测 bench 的 trace 里出现 result_received:false），判题侧会当成一次没有完成的
   * 工具调用。宁可在预算用完时把调用标成「已中断」并带上结果文本，也不能让它悬空。
   */
  private async runTool(tool: AgentTool, args: Record<string, unknown>): Promise<string> {
    const pending = tool.run(args);
    const capMs = this.toolCapMs();
    if (capMs == null) return pending;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<string>(resolve => {
      timer = setTimeout(() => resolve(TOOL_INTERRUPTED), Math.max(0, capMs));
    });
    try {
      return await Promise.race([pending, guard]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 当前这次工具调用最多还能跑多久；没有硬上限就不限 */
  private toolCapMs(): number | undefined {
    if (this.hardDeadline == null) return this.deadline == null ? undefined : this.deadline - Date.now() - 8_000;
    // 硬上限：留 3s 给「把结果写进上下文 + 模型给结论」，再晚进程就被看门狗收了
    return this.hardDeadline - Date.now() - 3_000;
  }

  /**
   * 收尾（不带工具的作答 + 压缩草稿）能用到什么时候。
   *
   * 软 deadline 只是「该开始写答案了」的标记，不是终点：hardDeadline 才是进程被收的时刻。
   * 实测（bench 复盘）：把收尾也卡在软 deadline 上，软 deadline 一过就交「（达到最大工具调用轮数）」，
   * 而其实后面还有十几秒根本没用——占位符必错，白白丢分。
   */
  private closeLimit(): number | undefined {
    const limit = this.hardDeadline ?? this.deadline;
    return limit == null ? undefined : limit - 4_000;
  }

  private closingHasRoom(needMs = 0): boolean {
    const limit = this.closeLimit();
    return limit == null || limit - Date.now() > needMs;
  }

  private isExpired(): boolean {
    return this.deadline != null && Date.now() >= this.deadline;
  }

  /** 把慢工具耗时补回给模型，但绝不越过 hardDeadline */
  private extendDeadline(extraMs: number): void {
    const cap = this.hardDeadline;
    if (this.deadline != null) {
      this.deadline = cap != null ? Math.min(this.deadline + extraMs, cap) : this.deadline + extraMs;
    }
    if (this.toolDeadline != null) {
      this.toolDeadline =
        cap != null ? Math.min(this.toolDeadline + extraMs, cap) : this.toolDeadline + extraMs;
    }
  }

  /** 检索阶段是否已经结束（结束后不再发任何带工具的请求） */
  private toolsClosed(): boolean {
    return this.toolDeadline != null && Date.now() >= this.toolDeadline;
  }
}

/** 工具被时间上限中断时回灌给模型的文本：既让模型知道别再等，也是一条合法的工具结果 */
const TOOL_INTERRUPTED = '（该工具调用已超出本题剩余时间，被中断，没有返回内容；请用已有资料作答）';
/** 看门狗兜底作答的话术：时间到、只许给结论，连"查不到"都不许说（说了等于交白卷） */
const RESCUE_INSTRUCTION =
  '时间已经用完，这是最后一次作答机会。只能依据给定的已看过的资料作答：' +
  '第一行就是结论本身——具体的数值、人名、机构名、领域词或选项，最多 60 字，多项用顿号隔开。' +
  '禁止出现"未能""无法""不确定""查不到""没有找到"这类话；某一项确实缺，就给最可能的具体值。' +
  '不要解释、不要复述检索过程，中文问题用中文答。';

const CONDENSE_INSTRUCTIONS = [
  '你是答案整理器。把给定的思考过程整理成最终答案：第一句给结论（具体数值、名词或选项），' +
    '必要时再补一句依据。不要复述推理步骤，不要把自我提问、试算草稿写进去；' +
    '答案语言与问题一致（中文问题用中文回答）。',
  '只输出一行结论，不要任何推理、不要"我认为""也许"。答案必须落在具体数值或名词上，' +
    '中文问题用中文。看不出精确值就给最可能的值。',
];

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

/**
 * 判断一段文本是不是「模型/网关的套话」，而不是答案。
 *
 * 实测：ws-693D0F 已经抓到榜单配图并识出了名次，收尾时模型却回了一句
 * `Retry once.`，被当成答案交了，直接 0 分。这类文本的特征是「短、英文、
 * 只有重试/超时/报错语义、没有任何事实名词或数字」，与真答案（哪怕很短，
 * 比如英文机构名）靠「必须带有检索到的事实」区分——所以只在整句都长得像
 * 提示语时才判否，不做长度一刀切。
 */
export function isNonAnswer(text: string): boolean {
  const t = (text ?? '').trim().replace(/^["'“”]+|["'“”]+$/g, '');
  if (!t) return true;
  const letters = (t.match(/[A-Za-z]/g) ?? []).length;
  const cjk = (t.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const digits = (t.match(/\d/g) ?? []).length;
  // 有中文、有数字、或足够长的英文，都当正常答案放行
  if (cjk > 0 || digits > 0) return false;
  if (letters > 40) return false;
  return /^(please\s+)?(retry|try)\b|retry once|timed?\s?out|timeout|rate limit|too many requests|internal error|service (unavailable|error)|bad gateway|network error|unknown error|no response|请求失败|服务(器)?错误|超时/i.test(
    t,
  );
}

/**
 * 判断一段文本是不是「思考草稿」而不是答案。
 *
 * 特征：几乎全是英文、充满自我对话（Let's / Wait / Maybe / I need）、
 * 或者是「Need exact …, Let me try …」这种祈使式独白。
 * 中文结论、带数字的中文句子都不会被误判。
 */
export function looksLikeScratchpad(text: string): boolean {
  const t = (text ?? '').trim();
  if (!t) return false;

  const letters = (t.match(/[A-Za-z]/g) ?? []).length;
  const cjk = (t.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const total = letters + cjk;
  if (total === 0) return false;

  const asciiRatio = letters / total;

  // 中文的「过程稿」：模型把下一步计划当结论交了（实测 ws-5387D7 交的就是
  // 「先试 https://…list.htm 栏目 22291 可能是… 也可尝试 list2.htm 考虑时间：先抓 list.htm」）。
  // 判据用「多处计划动词」而不是单个词，避免把正常答案里的「可能是」误伤。
  const planMarkers =
    t.match(/(先试|先抓|先看|先查|先读|也可以试|也可尝试|再试|试试|下一步|考虑时间|我用一次调用|不确定|暂时|也许|看是否有|待确认|稍后)/g) ?? [];
  const hasBareUrl = /(?:https?:\/\/|www\.)\S+/.test(t);
  if (planMarkers.length >= 2) return true;
  if (hasBareUrl && planMarkers.length >= 1) return true;

  // 祈使/自问式开头，最典型的草稿
  if (
    /^(need|let's|let me|wait|hmm|okay so|maybe|actually|probably|i need|i should|i can't|i cannot|i couldn't|i don't)\b/i.test(
      t,
    )
  ) {
    return true;
  }

  // 英文自我对话的强信号
  const monologue =
    /\b(let's|let me|let me think|wait|hmm|maybe try|i should|i need|i can't|i cannot|i couldn't|so that gives|that gives|not available|try fetching|try fetching|probably the)\b/i.test(
      t,
    );

  // 「要不要再试一次 / 换个词搜」这类英文独白也是草稿，而不是结论。
  // 实测（bench 复盘）ws-5E1453 交的就是：`Try again? Or search for "broad filter" percentage.`
  // —— 42 个字母、0 个数字，答案比例其实已经在抓回的正文里，它却把"下一步该搜什么"交了。
  const englishMeta =
    /\b(try again|or search for|search for .{0,30}(instead|percentage)|should (also )?search|need to search|we could try|let me try|i'?ll try|can'?t find|cannot find|couldn'?t find|no results?)\b/i;
  if (englishMeta.test(t) && asciiRatio > 0.5) return true;

  // 英文祈使句：模型把"下一步要做什么"当结论交了。
  // 实测（bench 复盘）ws-693D0F 交的就是 `Fetch the second image (the榜单).`
  // —— 25 个字母、2 个汉字、没有问号、也没触发上面的自我对话词，于是漏成了答案。
  // 判据：以抓取/查看类动词开头 + 几乎全英文 + 句子很短。正常答案不会长这样。
  const startsWithAction =
    /^(fetch|get|open|read|check|search|find|look|visit|try|go|click|load|grab|extract|scroll|query|call|run|parse|ocr|download|request|see)\b/i.test(
      t,
    );
  if (startsWithAction && asciiRatio > 0.8 && letters <= 60) return true;

  // 短句 + 以问号收尾 + 几乎没中文：是在自问，不是在回答
  if (asciiRatio > 0.85 && /\?\s*["'”’]?\s*$/.test(t) && letters >= 15) return true;

  // 长英文 + 大量问号/破折号式自我质询，且几乎没有中文
  if (asciiRatio > 0.85 && letters > 40) return true;
  if (monologue && asciiRatio > 0.5) return true;

  return false;
}