import type { WebService } from '../web/service.js';
import fs from 'fs';
import path from 'path';

export function buildWebTools() {
  return [
    {
      type: 'function' as const,
      function: {
        name: 'web-search',
        description: '搜索网页。返回标题、URL 和摘要。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索词' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function' as const,
      function: {
        name: 'web-fetch',
        description: '抓取指定 URL 的网页内容，返回纯文本。',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '完整 URL' },
          },
          required: ['url'],
        },
      },
    },
    {
      type: 'function' as const,
      function: {
        name: 'write_file',
        description: '将指定内容写入本地文件。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '文件路径，例如 answer.txt' },
            content: { type: 'string', description: '要写入的文件内容' },
          },
          required: ['path', 'content'],
        },
      },
    },
  ];
}

export async function executeWebTool(web: WebService, name: string, args: any): Promise<string> {
  if (name === 'web-search') {
    const r = await web.search({ query: args.query, maxResults: 3 });
    return r.results
      .map((item: any, i: number) => `[${i + 1}] ${item.title}\n链接: ${item.url}\n摘要: ${item.summary}`)
      .join('\n\n');
  }

  if (name === 'web-fetch') {
    const r = await web.fetch({ url: args.url });
    return r.content.slice(0, 4000);
  }

  if (name === 'write_file') {
    try {
      // 确保目录存在
      const dir = path.dirname(args.path);
      if (dir && dir !== '.') {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(args.path, args.content, 'utf-8');
      return `文件写入成功: ${args.path}`;
    } catch (e) {
      return `文件写入失败: ${(e as Error).message}`;
    }
  }

  throw new Error(`未知的工具: ${name}`);
}