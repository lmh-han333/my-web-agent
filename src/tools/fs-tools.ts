import fs from 'node:fs';
import path from 'node:path';
import type { AgentTool } from '../agent.js';

export interface WriteFileToolOptions {
  /** 沙箱根目录，所有写入都必须落在它内部 */
  root: string;
  /** 每次成功写入后的回调，bench 用它收集 outputs */
  onWrite?: (relPath: string, absPath: string, bytes: number) => void;
}

/**
 * write_file：把内容写进工作目录。
 *
 * 两个约束：
 * 1. 只允许写沙箱内的相对路径，绝对路径和 `..` 逃逸一律拒绝；
 * 2. 参数同时接受 content / text，bench 的示例用的是 text，别让模型因为字段名不同就失败。
 */
export function createWriteFileTool(opts: WriteFileToolOptions): AgentTool {
  const root = path.resolve(opts.root);

  return {
    spec: {
      type: 'function',
      function: {
        name: 'write_file',
        description: '把文本内容写入工作目录中的文件（自动创建子目录）。路径必须是相对路径，例如 answer.txt 或 reports/out.md。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对工作目录的文件路径，例如 answer.txt' },
            content: { type: 'string', description: '要写入的完整文本内容' },
          },
          required: ['path', 'content'],
        },
      },
    },

    async run(args) {
      const rel = String(args.path ?? args.file ?? '').trim();
      const content = String(args.content ?? args.text ?? '');

      if (!rel) return '写入失败：path 不能为空';
      if (!content.trim()) return '写入失败：content 不能为空';

      const abs = path.resolve(root, rel);
      const relative = path.relative(root, abs);

      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        return `写入失败：只允许写入工作目录（${root}）内的文件，拒绝路径 ${rel}`;
      }

      try {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf-8');
        const bytes = Buffer.byteLength(content, 'utf-8');
        opts.onWrite?.(relative.split(path.sep).join('/'), abs, bytes);
        return `写入成功: ${relative}（${bytes} 字节）`;
      } catch (e) {
        return `写入失败: ${(e as Error).message}`;
      }
    },
  };
}