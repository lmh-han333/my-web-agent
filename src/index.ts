#!/usr/bin/env node
import 'dotenv/config';

import { loadConfig } from './config.js';
import { buildDispatcher, LlmClient } from './llm.js';
import { Agent } from './agent.js';
import { createAppContext } from './context.js';
import { chatPrompt, type ChatUi } from './ui/chat.js';

/**
 * 交互式入口：命令行聊天。
 *
 * 除了正常对话，还提供几个调试命令，方便演示「多后端融合」到底融合了什么：
 *   /search <关键词>  直接看三个后端的融合结果
 *   /fetch <url>      直接抓一个网页看看正文提取效果
 *   /strategy <parallel|fallback>
 */

const SYSTEM_PROMPT = [
  '你是一个能联网检索的调研助手，运行在用户本地终端里。',
  '你可以调用工具：web_search（多后端融合检索）、web_fetch（抓取网页正文）、write_file（写文件）。',
  '规则：',
  '- 需要事实、数据、最新信息时先检索，再回答；不要凭记忆编造。',
  '- 引用来源时在句末标注 [1][2]，并在回答末尾列出对应的 URL。',
  '- 抓到的网页内容可能有噪音，自己判断相关性。',
  '- 回答用中文，结构清晰，能用列表就用列表。',
].join('\n');

function isPromptCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === 'ExitPromptError';
}

async function main(): Promise<void> {
  const config = loadConfig();

  if (!config.deepseekApiKey) {
    console.error('缺少 DEEPSEEK_API_KEY：请在项目根目录创建 .env，写入 DEEPSEEK_API_KEY=sk-xxx');
    process.exit(1);
  }

  const dispatcher = buildDispatcher();
  const llm = new LlmClient(
    {
      baseUrl: config.llmBaseUrl,
      apiKey: config.deepseekApiKey,
      models: [config.llmModel],
      timeoutMs: 120_000,
      maxRetries: 1,
    },
    dispatcher,
  );

  const { ctx, order, tools } = createAppContext(config, { llm });

  const agent = new Agent({
    llm,
    systemPrompt: SYSTEM_PROMPT,
    tools,
    maxSteps: config.maxSteps,
  });

  const providers = ctx.web.listProviders();
  const banner = [
    '╭──────────────────────────────────────────────────────────╮',
    '│  my-web-agent · DSH 风格的最小联网调研 Agent               │',
    '╰──────────────────────────────────────────────────────────╯',
    `  模型      ${llm.model}  @ ${config.llmBaseUrl}`,
    `  搜索后端  ${providers.search.join(' + ')}   （策略: ${ctx.web.strategy}）`,
    `  抓取后端  ${providers.fetch.join(' + ')}`,
    `  工具      ${tools.map(t => t.spec.function.name).join(', ')}`,
    `  插件      ${order.join(' → ')}`,
    '',
    '  输入问题开始对话，/help 查看命令，/exit 退出。',
  ];

  await chatPrompt({
    banner,
    prompt: async (text: string, ui: ChatUi) => {
      let buffer = '';

      agent.reset(SYSTEM_PROMPT);
      const result = await runWithHooks(agent, text, ui, chunk => {
        buffer += chunk;
        ui.stream(buffer);
      });

      ui.stream('');
      return result;
    },
    command: async (name, arg, ui) => {
      switch (name) {
        case 'help':
          return [
            '可用命令：',
            '  /search <关键词>        直接查看多后端融合检索结果',
            '  /fetch <url>            直接抓取网页正文（前 800 字）',
            '  /strategy parallel      并发融合（默认）',
            '  /strategy fallback      顺序兜底',
            '  /tools                  当前注册的工具与后端',
            '  /clear                  清屏',
            '  /exit                   退出',
          ].join('\n');

        case 'tools':
          return [
            `工具: ${tools.map(t => t.spec.function.name).join(', ')}`,
            `搜索后端: ${ctx.web.listProviders().search.join(', ')}`,
            `抓取后端: ${ctx.web.listProviders().fetch.join(', ')}`,
            `当前策略: ${ctx.web.strategy}`,
          ].join('\n');

        case 'strategy': {
          const next = arg.trim().toLowerCase();
          if (next !== 'parallel' && next !== 'fallback') return '用法: /strategy parallel|fallback';
          ctx.web.strategy = next;
          return `搜索策略已切换为 ${next}`;
        }

        case 'search': {
          if (!arg.trim()) return '用法: /search 关键词';
          const r = await ctx.web.search({ query: arg.trim(), maxResults: config.maxResults });
          const head = `融合后端: ${r.providerId}，命中 ${r.results.length} 条${r.errors?.length ? `，降级: ${r.errors.join('；')}` : ''}`;
          const body = r.results
            .map(
              (item, i) =>
                `[${i + 1}] ${item.title}\n    ${item.url}\n    来源: ${item.sources?.join(' + ') ?? '-'}  融合分: ${item.score ?? '-'}\n    ${item.summary.replace(/\s+/g, ' ').slice(0, 120)}`,
            )
            .join('\n');
          return `${head}\n${body}`;
        }

        case 'fetch': {
          if (!arg.trim()) return '用法: /fetch https://example.com';
          const r = await ctx.web.fetch({ url: arg.trim(), maxChars: 800 });
          return [
            `最终 URL: ${r.finalUrl}`,
            r.title ? `标题: ${r.title}` : '',
            `状态: ${r.status} | ${r.contentType} | ${r.bytes ?? 0} 字节`,
            '',
            r.content,
          ]
            .filter(Boolean)
            .join('\n');
        }

        case 'clear':
          return '\x1b[2J\x1b[H';

        default:
          return `未知命令 /${name}，输入 /help 查看`;
      }
    },
  });

  console.log('\n已退出。');
}

/** 把 Agent 的回调接到 UI 上，并收集流式文本 */
async function runWithHooks(
  agent: Agent,
  input: string,
  ui: ChatUi,
  onChunk: (chunk: string) => void,
): Promise<string> {
  agent.setHooks({
    onDelta: onChunk,
    onToolStart: (name, args) => {
      ui.stream('');
      ui.trace(`\x1b[33m🛠️  ${name}\x1b[0m ${JSON.stringify(args).slice(0, 160)}`);
    },
    onToolEnd: (name, result, ms) => {
      const brief = result.replace(/\s+/g, ' ').slice(0, 120);
      ui.trace(`\x1b[90m    ↳ ${name} 完成 ${ms}ms: ${brief}\x1b[0m`);
    },
  });

  const r = await agent.run(input);
  return r.answer;
}

process.on('uncaughtException', error => {
  if (isPromptCancelled(error)) {
    console.log('\n已退出。');
    process.exit(0);
  }
  console.error('未捕获异常:', error);
  process.exit(1);
});

main().catch(error => {
  if (isPromptCancelled(error)) {
    console.log('\n已退出。');
    process.exit(0);
  }
  console.error('启动失败:', (error as Error).message);
  process.exit(1);
});