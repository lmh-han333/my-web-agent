import 'dotenv/config';
import { WebService } from './web/service.js';
import { PresetContainer } from './preset/container.js';
import { webPreset } from './preset/web-preset.js';
import { chatPrompt } from './ui/chat.js';
import { executeWebTool } from './tools/web-tools.js';

// 1. 兜底处理 Ctrl+C 的强制退出信号（方案一）
function isPromptCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === 'ExitPromptError';
}

process.on('uncaughtException', (error) => {
  if (isPromptCancelled(error)) {
    console.log('\n已退出。');
    process.exit(0);
  }
  throw error;
});

// 2. 初始化服务与上下文
const web = new WebService();
const registeredTools: any[] = [];

const ctx = {
  web,
  tools: {
    register: (t: any) => registeredTools.push(t),
    list: () => registeredTools,
  },
};

// 加载预设
new PresetContainer(ctx).loadPreset(webPreset);

// 维护对话历史
const messages: any[] = [
  { role: 'system', content: '你是一个拥有联网搜索能力的智能助手。请根据用户问题，决定是否需要调用 web_search 或 web_fetch。如果工具返回了结果，请结合结果用中文回答用户。' }
];

// 3. 流式请求 DeepSeek (完整拼接 tool_calls)
async function callDeepSeekStream(messages: any[], onChunk: (t: string) => void) {
  const res = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.DEEPSEEK_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages,
      tools: registeredTools,
      tool_choice: 'auto',
      stream: true,
    }),
  });

  if (!res.ok) throw new Error(`模型调用失败: ${await res.text()}`);

  const reader = res.body!.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  
  let fullContent = '';
  const toolCalls: any[] = []; 

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || ''; 

    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const dataStr = line.slice(6).trim();
      if (dataStr === '[DONE]') continue;
      if (!dataStr) continue;

      try {
        const data = JSON.parse(dataStr);
        const delta = data.choices[0]?.delta;
        
        if (delta?.content) {
          fullContent += delta.content;
          onChunk(delta.content);
        }

        if (delta?.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index;
            if (!toolCalls[idx]) {
              toolCalls[idx] = { id: tc.id, type: 'function', function: { name: tc.function?.name || '', arguments: '' } };
            }
            if (tc.function?.arguments) {
              toolCalls[idx].function.arguments += tc.function.arguments;
            }
          }
        }
      } catch (e) {
        // 忽略解析异常
      }
    }
  }

  return { content: fullContent, tool_calls: toolCalls.filter(Boolean) };
}

// 4. 启动 TUI 并处理对话闭环
chatPrompt({
  onMessage: async (userText: string, onChunk, onTrace) => {
    messages.push({ role: 'user', content: userText });

    let loopCount = 0;
    while (loopCount < 3) {
      const { content, tool_calls } = await callDeepSeekStream(messages, onChunk);

      // 构造消息并加入历史
      const msg: any = { role: 'assistant', content };
      if (tool_calls.length > 0) msg.tool_calls = tool_calls;
      messages.push(msg);

      // 如果没有工具调用，代表本轮对话结束
      if (tool_calls.length === 0) {
        return;
      }

      // 如果有工具调用，逐个执行并在界面打印 Trace
      for (const toolCall of tool_calls) {
        const fnName = toolCall.function.name;
        const args = toolCall.function.arguments; 
        
        // 记录开始时间，打印调用 Trace
        const startTime = Date.now();
        onTrace(`调用 ${fnName}，参数: ${args}`);
        
        let toolResult = '';
        try {
          toolResult = await executeWebTool(web, fnName, JSON.parse(args));
        } catch (e) {
          toolResult = `工具执行失败: ${(e as Error).message}`;
        }

        // 计算耗时，打印完成 Trace
        const duration = Date.now() - startTime;
        onTrace(`完成 ${fnName}，耗时: ${duration} ms`);

        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: toolResult,
        });
      }
      loopCount++;
    }
    onChunk('\n(达到最大工具调用次数限制)');
  },
});