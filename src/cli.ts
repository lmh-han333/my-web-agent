#!/usr/bin/env node
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { WebService } from './web/service.js';
import { PresetContainer } from './preset/container.js';
import { webPreset } from './preset/web-preset.js';
import { executeWebTool } from './tools/web-tools.js';

// ---------- 1. 解析命令行参数 ----------
function parseArgs() {
  const args = process.argv.slice(2);
  let baseUrl = '';
  let key = '';
  let prompt = '';

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--baseUrl') { baseUrl = args[++i]; }
    else if (args[i] === '--key') { key = args[++i]; }
    else if (args[i] === 'prompt') { prompt = args[++i]; }
  }

  if (!baseUrl || !key || !prompt) {
    console.error('用法: <程序名> --baseUrl <url> --key <key> prompt "<提示词>"');
    process.exit(1);
  }
  return { baseUrl, key, prompt };
}

// ---------- 2. 初始化 Web 服务与预设 ----------
function initWebService() {
  const web = new WebService();
  const registeredTools: any[] = [];
  const ctx = {
    web,
    tools: { register: (t: any) => registeredTools.push(t), list: () => registeredTools },
  };
  new PresetContainer(ctx).loadPreset(webPreset);
  return { web, tools: registeredTools };
}

// ---------- 3. 调用 Bench 或 DeepSeek 提供的模型服务 ----------
async function callModel(
  baseUrl: string,
  apiKey: string,
  messages: any[],
  tools: any[],
): Promise<{ content: string; toolCalls: any[] }> {
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;

  // 动态判断模型名：如果是官方接口，用 deepseek-chat；如果是 Bench 接口，用 bench-model
  const modelName = baseUrl.includes('deepseek.com') ? 'deepseek-chat' : 'bench-model';

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: modelName,
      messages,
      tools,
      tool_choice: 'auto',
      stream: false, // 一次性返回，简化解析
    }),
  });

  if (!res.ok) {
    throw new Error(`模型调用失败: ${res.status} - ${await res.text()}`);
  }

  const data = await res.json();
  const msg = data.choices[0].message;
  return {
    content: msg.content || '',
    toolCalls: msg.tool_calls || [],
  };
}

// ---------- 4. Agent 循环（非流式） ----------
async function runAgent(
  baseUrl: string,
  key: string,
  prompt: string,
  web: WebService,
  tools: any[],
) {
  const messages: any[] = [
    {
      role: 'system',
      content: '你是一个联网搜索助手。你可以使用 web-search、web-fetch 和 write_file 工具。如果搜索到了结果，请结合结果回答用户，并按要求将结果写入文件。',
    },
    { role: 'user', content: prompt },
  ];

  const traceEntries: any[] = [];
  const outputs: any[] = []; // 用于收集生成的文件信息
  let seq = 0;

  function addTrace(entry: any) {
    traceEntries.push({ seq: seq++, ...entry, time: Date.now() });
  }

  addTrace({ turn: 1, role: 'user', content: prompt });

  let finalContent = '';
  let turn = 1;

  while (turn <= 3) {
    const { content, toolCalls } = await callModel(baseUrl, key, messages, tools);
    addTrace({ turn, role: 'assistant', content });

    messages.push({ role: 'assistant', content, tool_calls: toolCalls });
    finalContent = content;

    if (!toolCalls || toolCalls.length === 0) {
      break;
    }

    for (const tc of toolCalls) {
      const fnName = tc.function.name;
      const args = tc.function.arguments;
      let result = '';

      try {
        result = await executeWebTool(web, fnName, JSON.parse(args));
        
        // 如果是写文件工具，提取信息存入 outputs 数组
        if (fnName === 'write_file') {
          const parsedArgs = JSON.parse(args);
          outputs.push({
            path: parsedArgs.path,
            content: parsedArgs.content.slice(0, 100) // Bench 要求是文字简介，截取前100个字符
          });
        }
      } catch (e) {
        result = `工具执行失败: ${(e as Error).message}`;
      }

      addTrace({
        turn,
        role: 'tool',
        name: fnName,
        arguments: args,
        result: result.slice(0, 1000), // 轨迹里不需要存全文
      });

      messages.push({ role: 'tool', tool_call_id: tc.id, content: result });
    }
    turn++;
  }

  return { finalContent, traceEntries, outputs };
}

// ---------- 5. 主函数 ----------
async function main() {
  const { baseUrl, key, prompt } = parseArgs();
  if (key) {
    process.env.DEEPSEEK_API_KEY = key;
  }

  const { web, tools } = initWebService();

  const { finalContent, traceEntries, outputs } = await runAgent(baseUrl, key, prompt, web, tools);


  // 5.1 写出轨迹文件 (使用绝对路径)
  const tracePath = path.join(process.cwd(), 'math_trace.jsonl');
  const traceLines = traceEntries.map(e => JSON.stringify(e)).join('\n');
  fs.writeFileSync(tracePath, traceLines, 'utf-8');

  // 5.2 构造输出 JSON
  const output = {
    answer: finalContent,
    outputs: outputs, // 填入写文件的信息
    trace: tracePath, // 必须是绝对路径
  };

  // 5.3 按规范打印 (Runner 只会解析这中间的内容)
  console.log('<hb_result>');
  console.log(JSON.stringify(output, null, 2));
  console.log('</hb_result>');

  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});