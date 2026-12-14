import { createPrompt, useKeypress, useState } from '@inquirer/core';
import { marked } from 'marked';
import TerminalRenderer from 'marked-terminal';

marked.setOptions({ renderer: new TerminalRenderer() as any });

export interface ChatUi {
  /** 追加一行到历史区 */
  trace(line: string): void;
  /** 更新流式输出区（传空串即清空） */
  stream(text: string): void;
}

export interface ChatConfig {
  banner: string[];
  prompt: (text: string, ui: ChatUi) => Promise<string>;
  command?: (name: string, arg: string, ui: ChatUi) => Promise<string | void> | string | void;
}

const MAX_LINES = 200;

/**
 * 自绘的命令行聊天界面。
 *
 * 用 @inquirer/core 的 createPrompt 拿到「按键 + 重绘」能力，
 * 自己维护历史行、流式文本和输入框，不依赖 stdin 的逐行 readline，
 * 这样流式输出和工具调用轨迹可以一起滚动。
 */
export const chatPrompt = createPrompt<string, ChatConfig>((config, done) => {
  const [input, setInput] = useState('');
  const [lines, setLines] = useState<string[]>([]);
  const [streaming, setStreaming] = useState('');
  const [busy, setBusy] = useState(false);

  const ui: ChatUi = {
    trace(line: string) {
      setLines(prev => [...prev, line].slice(-MAX_LINES));
    },
    stream(text: string) {
      setStreaming(text);
    },
  };

  useKeypress(async rawKey => {
    // @inquirer/core 的 KeypressEvent 类型只声明了 name/ctrl/shift，
    // 但运行时拿到的是 readline 的完整 key 对象（含 sequence/meta），这里显式放宽
    const key = rawKey as unknown as {
      name: string;
      ctrl?: boolean;
      meta?: boolean;
      shift?: boolean;
      sequence?: string;
    };

    if (busy) return;

    if (key.name === 'return') {
      const text = input.trim();
      if (!text) return;

      if (text === '/exit' || text === '/quit') {
        done('exit');
        return;
      }

      ui.trace(`\n\x1b[36m👤 你:\x1b[0m ${text}`);
      setInput('');
      setStreaming('');
      setBusy(true);

      try {
        if (text.startsWith('/') && config.command) {
          const [name, ...rest] = text.slice(1).split(/\s+/);
          const out = await config.command(name ?? '', rest.join(' '), ui);
          if (out) ui.trace(out);
        } else {
          const answer = await config.prompt(text, ui);
          ui.trace(`\n\x1b[35m🤖 Agent:\x1b[0m\n${marked(answer || '(空回答)') as string}`);
        }
      } catch (e) {
        ui.trace(`\n\x1b[31m❌ 出错:\x1b[0m ${(e as Error).message}`);
      } finally {
        ui.trace('');
        setStreaming('');
        setBusy(false);
      }
      return;
    }

    if (key.name === 'backspace') {
      setInput(prev => prev.slice(0, -1));
      return;
    }

    if (key.ctrl || key.meta) return;

    const typed = key.sequence && key.sequence.length === 1 ? key.sequence : key.name?.length === 1 ? key.name : '';
    if (typed) {
      setInput(prev => prev + typed);
    }
  });

  const body = [...config.banner, '', ...lines];

  if (streaming) {
    body.push('', '\x1b[35m🤖 Agent:\x1b[0m', streaming);
  }

  body.push('', busy ? '\x1b[90m(思考中，按 Ctrl+C 可中断)\x1b[0m' : `\x1b[32m>\x1b[0m ${input}▏`);

  return body.join('\n');
});