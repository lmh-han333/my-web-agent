import fs from 'node:fs';
import path from 'node:path';
import { redact } from './config.js';
import type { ToolCall } from './llm.js';

export type TraceRole = 'system' | 'user' | 'context' | 'assistant' | 'tool';

export interface TraceRecord {
  seq: number;
  turn: number;
  time: number;
  role: TraceRole;
  content?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  result?: string;
  end_time?: number;
  source?: string;
}

/**
 * Harness Bench 要求的轨迹记录器。
 *
 * 规则（来自 bench 文档）：每行一个 JSON；seq 从 0 连续；turn 从 1 开始，
 * 首轮前的 system 用 0；time 为 Unix 毫秒；role 只能是
 * system/user/context/assistant/tool；tool 记录带 name/arguments/result。
 *
 * 每写一条就 append 到磁盘，进程被 kill 也不会留下半截文件。
 */
export class TraceRecorder {
  readonly filePath: string;
  private seq = 0;
  private turn = 1;
  private secrets: string[];
  private closed = false;

  constructor(filePath: string, secrets: string[] = []) {
    this.filePath = path.resolve(filePath);
    this.secrets = secrets;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, '', 'utf-8');
  }

  system(content: string): void {
    this.write({ role: 'system', content, turn: 0 });
  }

  user(content: string): void {
    this.write({ role: 'user', content });
  }

  context(content: string, source?: string): void {
    this.write({ role: 'context', content, ...(source ? { source } : {}) });
  }

  assistant(content: string, _toolCalls?: ToolCall[]): void {
    // bench 校验收得很严：assistant 记录只允许 seq/turn/time/role/content，
    // 多写一个字段就会被判 output_error，所以工具名只写进 tool 记录里
    this.write({ role: 'assistant', content });
  }

  /**
   * 工具调用记录。
   *
   * time 取「调用开始时刻」、end_time 取「结束时刻」。bench 会校验
   * end_time 不早于 time；如果 time 用写盘那一刻的时间，写盘比 end_time 晚，
   * 就会出现 time > end_time，直接被判 output_error。
   */
  tool(
    name: string,
    args: Record<string, unknown>,
    result: string,
    startedAt?: number,
    endedAt?: number,
  ): void {
    const start = startedAt ?? Date.now();
    const end = Math.max(endedAt ?? start, start);
    this.write({
      role: 'tool',
      time: start,
      name,
      arguments: args,
      result,
      end_time: end,
    });
  }

  /** 开新一轮对话（用户再次提问时调用） */
  nextTurn(): void {
    this.turn += 1;
  }

  close(): string {
    this.closed = true;
    return this.filePath;
  }

  private write(
    record: Omit<TraceRecord, 'seq' | 'time' | 'turn'> & { turn?: number; time?: number },
  ): void {
    if (this.closed) return;

    const full: TraceRecord = {
      seq: this.seq++,
      turn: record.turn ?? this.turn,
      time: record.time ?? Date.now(),
      role: record.role,
      ...(record.content !== undefined ? { content: this.clean(record.content) } : {}),
      ...(record.name !== undefined ? { name: record.name } : {}),
      ...(record.arguments !== undefined ? { arguments: this.cleanObject(record.arguments) } : {}),
      ...(record.result !== undefined ? { result: this.clean(record.result) } : {}),
      ...(record.end_time !== undefined ? { end_time: record.end_time } : {}),
      ...(record.source !== undefined ? { source: record.source } : {}),
    };

    fs.appendFileSync(this.filePath, JSON.stringify(full) + '\n', 'utf-8');
  }

  private clean(text: string): string {
    return redact(text, this.secrets);
  }

  private cleanObject(obj: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = typeof v === 'string' ? this.clean(v) : v;
    }
    return out;
  }
}