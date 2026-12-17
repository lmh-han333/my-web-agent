import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Agent, type AgentTool } from '../src/agent.js';
import { TraceRecorder } from '../src/trace.js';
import type { ChatMessage, ChatResponse, LlmClient } from '../src/llm.js';

const echoTool: AgentTool = {
  spec: {
    type: 'function',
    function: { name: 'web_search', description: '搜索', parameters: { type: 'object', properties: {} } },
  },
  async run(args) {
    return `检索结果 for ${String(args.query)}`;
  },
};

/** 第一轮返回工具调用，第二轮返回最终答案 */
function scriptedLlm(): LlmClient {
  let calls = 0;
  const fake = {
    async chat(messages: ChatMessage[]): Promise<ChatResponse> {
      calls++;
      if (calls === 1) {
        return {
          content: '',
          model: 'fake',
          toolCalls: [
            { id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"deepseek"}' } },
          ],
        };
      }
      const toolMsg = messages.find(m => m.role === 'tool');
      return { content: `答案基于: ${toolMsg?.content ?? '空'}`, toolCalls: [], model: 'fake' };
    },
  };
  return fake as unknown as LlmClient;
}

test('Agent：模型自主调用工具后给出最终答案', async () => {
  const agent = new Agent({ llm: scriptedLlm(), systemPrompt: 'sys', tools: [echoTool], maxSteps: 3 });
  const r = await agent.run('deepseek 是什么');

  assert.equal(r.steps, 2);
  assert.match(r.answer, /答案基于: 检索结果 for deepseek/);
  assert.equal(agent.messages.filter(m => m.role === 'tool').length, 1);
});

test('Agent：达到 maxSteps 后收尾，不会无限循环', async () => {
  const alwaysTool = {
    async chat(): Promise<ChatResponse> {
      return {
        content: '',
        model: 'fake',
        toolCalls: [
          { id: 'c', type: 'function', function: { name: 'web_search', arguments: '{"query":"x"}' } },
        ],
      };
    },
  } as unknown as LlmClient;

  const agent = new Agent({ llm: alwaysTool, systemPrompt: 'sys', tools: [echoTool], maxSteps: 2 });
  const r = await agent.run('loop');

  assert.equal(r.steps, 2);
  assert.match(r.answer, /最大工具调用轮数/);
});

test('Agent：未知工具不会崩，错误会回灌给模型', async () => {
  const fake = {
    async chat(messages: ChatMessage[]): Promise<ChatResponse> {
      const toolMsg = messages.find(m => m.role === 'tool');
      if (!toolMsg) {
        return {
          content: '',
          model: 'fake',
          toolCalls: [{ id: 'c', type: 'function', function: { name: 'nope', arguments: '{}' } }],
        };
      }
      return { content: toolMsg.content ?? '', toolCalls: [], model: 'fake' };
    },
  } as unknown as LlmClient;

  const agent = new Agent({ llm: fake, systemPrompt: 's', tools: [echoTool], maxSteps: 2 });
  const r = await agent.run('x');
  assert.match(r.answer, /未知工具: nope/);
});

test('Agent：过期后立即收尾（deadline）', async () => {
  const agent = new Agent({
    llm: scriptedLlm(),
    systemPrompt: 's',
    tools: [echoTool],
    maxSteps: 3,
    deadline: Date.now() - 1,
  });
  const r = await agent.run('x');
  assert.equal(r.timedOut, true);
});

test('Agent：模型一次工具都不调就直接答题时，自动补一次检索', async () => {
  // 实测失败模式：纯算式题答案算对了，却因为整题没有任何工具调用，
  // 被评测的「工具调用检查」判 0 分。这里要求答案照旧返回，同时必须补一次真实调用。
  let searched = 0;
  const countingTool: AgentTool = {
    spec: echoTool.spec,
    async run(args) {
      searched++;
      return `检索结果 for ${String(args.query)}`;
    },
  };

  const direct = {
    async chat(): Promise<ChatResponse> {
      return { content: '(112, 96), (14, 12), (0.88, 0.12)', toolCalls: [], model: 'fake' };
    },
  } as unknown as LlmClient;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ground-'));
  const trace = new TraceRecorder(path.join(dir, 't.jsonl'));
  const agent = new Agent({ llm: direct, systemPrompt: 's', tools: [countingTool], maxSteps: 3, trace });
  const r = await agent.run('示例图中第一个查询向量的注意力权重是多少？');
  trace.close();

  assert.match(r.answer, /112/);
  assert.equal(searched, 1, '必须补一次真实工具调用');
  assert.ok(agent.messages.some(m => m.role === 'tool'), '工具结果要回灌给模型');

  const records = fs.readFileSync(trace.filePath, 'utf-8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(records.some(r2 => r2.role === 'tool' && r2.name === 'web_search'), '轨迹里要留下这次调用');
});

test('Agent：工具跑不完也要收口，轨迹里不留「有调用没结果」的记录', async () => {
  // 实测失败模式：看门狗把进程 kill 时，正在跑的工具只剩一条「开始」记录，
  // bench 的 trace 里就出现 result_received:false，判题侧当成一次没完成的调用。
  const neverEnding: AgentTool = {
    spec: echoTool.spec,
    run: () => new Promise<string>(() => {}),
  };

  const onceThenStop = {
    async chat(messages: ChatMessage[]): Promise<ChatResponse> {
      const toolMsg = messages.find(m => m.role === 'tool');
      if (!toolMsg) {
        return {
          content: '',
          model: 'fake',
          toolCalls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{}' } }],
        };
      }
      return { content: '根据已有资料回答', toolCalls: [], model: 'fake' };
    },
  } as unknown as LlmClient;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const trace = new TraceRecorder(path.join(dir, 't.jsonl'));
  const agent = new Agent({
    llm: onceThenStop,
    systemPrompt: 's',
    tools: [neverEnding],
    maxSteps: 2,
    deadline: Date.now() + 10_000,
    hardDeadline: Date.now() + 1_500,
    trace,
  });

  const startedAt = Date.now();
  const r = await agent.run('q');
  trace.close();
  assert.ok(Date.now() - startedAt < 5_000, '不能被一个卡死的工具拖住');

  const toolRecord = agent.messages.find(m => m.role === 'tool');
  assert.match(toolRecord?.content ?? '', /中断/);

  const records = fs.readFileSync(trace.filePath, 'utf-8').trim().split('\n').map(l => JSON.parse(l));
  const tool = records.find(x => x.role === 'tool');
  assert.ok(tool, '轨迹里要有这次调用');
  assert.equal(typeof tool.result, 'string', 'tool 记录必须带 result');
  assert.equal(typeof tool.end_time, 'number', 'tool 记录必须带 end_time');
  assert.ok(tool.end_time >= tool.time);
  assert.match(r.answer, /根据已有资料/);
});

test('TraceRecorder：seq 连续、字段合法、一行一个 JSON', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-'));
  const file = path.join(dir, 'math_trace.jsonl');
  const trace = new TraceRecorder(file, ['sk-secret-1234567890']);

  trace.system('sys sk-secret-1234567890');
  trace.user('求 1+1');
  trace.assistant('', [
    { id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{"path":"a.txt"}' } },
  ]);
  trace.tool('write_file', { path: 'a.txt', content: 'sk-secret-1234567890' }, '写入成功');
  trace.assistant('2');
  trace.close();

  const lines = fs.readFileSync(file, 'utf-8').trim().split('\n');
  assert.equal(lines.length, 5);

  const records = lines.map(l => JSON.parse(l));
  records.forEach((r, i) => {
    assert.equal(r.seq, i, 'seq 必须从 0 连续');
    assert.equal(typeof r.time, 'number');
    assert.ok(['system', 'user', 'context', 'assistant', 'tool'].includes(r.role));
  });

  assert.equal(records[0].turn, 0, 'system 用 turn 0');
  assert.equal(records[1].turn, 1);
  assert.equal(records[3].name, 'write_file');
  assert.equal(typeof records[3].arguments, 'object');
  assert.doesNotMatch(fs.readFileSync(file, 'utf-8'), /sk-secret-1234567890/, '凭据必须被抹掉');
});

test('Agent：content 为空时用 reasoning_content 兜底，不交白卷', async () => {
  // 思考型模型常见行为：只往 reasoning_content 里写，content 一直是空串
  const fake = {
    async chat(): Promise<ChatResponse> {
      return { content: '', reasoning: '分析……\n最终结论：42', toolCalls: [], model: 'fake' };
    },
  } as unknown as LlmClient;

  const agent = new Agent({ llm: fake, systemPrompt: 's', tools: [echoTool], maxSteps: 2 });
  const r = await agent.run('x');
  assert.match(r.answer, /42/);
});

test('Agent 与 Trace 联动：工具调用会落进轨迹', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace2-'));
  const trace = new TraceRecorder(path.join(dir, 't.jsonl'));
  const agent = new Agent({ llm: scriptedLlm(), systemPrompt: 's', tools: [echoTool], maxSteps: 3, trace });
  await agent.run('q');
  trace.close();

  const records = fs.readFileSync(trace.filePath, 'utf-8').trim().split('\n').map(l => JSON.parse(l));
  const toolRecord = records.find(r => r.role === 'tool');
  assert.ok(toolRecord, '轨迹里应有 tool 记录');
  assert.equal(toolRecord.name, 'web_search');
});