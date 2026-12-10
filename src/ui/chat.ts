import { createPrompt, useKeypress, useState } from '@inquirer/core';
import { marked } from 'marked';
import TerminalRenderer from 'marked-terminal';

marked.setOptions({
  renderer: new TerminalRenderer() as any
});

export const chatPrompt = createPrompt<string, { 
  onMessage: (
    text: string, 
    onChunk: (text: string) => void, 
    onTrace: (traceText: string) => void // 修改这里：把状态改为 trace
  ) => Promise<void> 
}>((config, done) => {
  const [input, setInput] = useState('');
  const [lines, setLines] = useState<string[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  useKeypress(async (key) => {
    if (isLoading) return; 

    if (key.name === 'return') {
      const text = input.trim();
      if (!text) return;
      if (text === '/exit') { done('exit'); return; }

      setLines(prev => [...prev, `\n👤 你: ${text}`]);
      setInput('');
      setIsLoading(true);
      setStreamingText('');

      try {
        await config.onMessage(
          text, 
          (chunk) => {
            setStreamingText(prev => prev + chunk);
          },
          (traceText) => {
            // 关键修改：将工具调用过程直接写入历史记录，永久留在屏幕上
            setLines(prev => [...prev, `🛠️  ${traceText}`]);
          }
        );
        
        setStreamingText(prev => {
          if (prev) {
            const rendered = marked(prev) as string;
            setLines(old => [...old, `\n🤖 Agent:\n${rendered}`]);
          }
          return '';
        });
      } catch (e) {
        setLines(prev => [...prev, `\n❌ 错误: ${(e as Error).message}`]);
      } finally {
        setIsLoading(false);
        setStreamingText('');
      }
    } else if (key.name === 'backspace') {
      setInput(prev => prev.slice(0, -1));
    } else if (key.sequence && !key.ctrl && !key.meta) {
      setInput(prev => prev + key.sequence);
    }
  });

  const displayLines = [...lines];
  if (streamingText) displayLines.push(`\n🤖 Agent:\n${streamingText}`);

  return [
    '======================================',
    '🌐 网页调研 Agent (输入 /exit 退出)',
    '======================================',
    ...displayLines.slice(-30), 
    isLoading ? '\n(思考中...)' : `\n> ${input}_`,
  ].join('\n');
});