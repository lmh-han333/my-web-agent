import { createPrompt, useKeypress, useState } from '@inquirer/core';
import { marked } from 'marked';
import TerminalRenderer from 'marked-terminal';

// 配置 marked 使用终端渲染器
marked.setOptions({
  renderer: new TerminalRenderer() as any
});

export const chatPrompt = createPrompt<string, { 
  onMessage: (text: string, onChunk: (text: string) => void, onStatus: (status: string) => void) => Promise<void> 
}>((config, done) => {
  const [input, setInput] = useState('');
  const [lines, setLines] = useState<string[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [status, setStatus] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  useKeypress(async (key) => {
    if (isLoading) return; // 等待回复时禁止输入

    if (key.name === 'return') {
      const text = input.trim();
      if (!text) return;
      if (text === '/exit') { done('exit'); return; }

      setLines(prev => [...prev, `\n👤 你: ${text}`]);
      setInput('');
      setIsLoading(true);
      setStreamingText('');
      setStatus('思考中...');

      try {
        // 调用外部传入的异步函数，并接收流式回调
        await config.onMessage(
          text, 
          (chunk) => {
            setStatus(''); // 收到文本，清除状态提示
            setStreamingText(prev => prev + chunk);
          },
          (newStatus) => {
            setStatus(newStatus); // 更新状态（如：正在搜索...）
          }
        );
        
        // 流式结束后，把最终结果存入历史，清空流式缓存
        setStreamingText(prev => {
          if (prev) {
            // 用 marked 渲染 Markdown
            const rendered = marked(prev) as string;
            setLines(old => [...old, `\n🤖 Agent:\n${rendered}`]);
          }
          return '';
        });
      } catch (e) {
        setLines(prev => [...prev, `\n❌ 错误: ${(e as Error).message}`]);
      } finally {
        setIsLoading(false);
        setStatus('');
        setStreamingText('');
      }
    } else if (key.name === 'backspace') {
      setInput(prev => prev.slice(0, -1));
    } else if (key.sequence && !key.ctrl && !key.meta) {
      setInput(prev => prev + key.sequence);
    }
  });

  // 组装界面显示
  const displayLines = [...lines];
  if (status) displayLines.push(`\n⏳ ${status}`);
  if (streamingText) displayLines.push(`\n🤖 Agent:\n${streamingText}`);

  return [
    '======================================',
    '🌐 网页调研 Agent (输入 /exit 退出)',
    '======================================',
    ...displayLines.slice(-30), // 只保留最近 30 行
    isLoading ? '\n(请稍候...)' : `\n> ${input}_`,
  ].join('\n');
});