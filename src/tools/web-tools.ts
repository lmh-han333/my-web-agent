import type { WebService } from '../web/service.js';

export function buildWebTools() {
  return [
    {
      type: 'function' as const,
      function: {
        name: 'web_search',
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
        name: 'web_fetch',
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
  ];
}

// 这个函数是真正执行工具逻辑的地方
export async function executeWebTool(web: WebService, name: string, args: any): Promise<string> {
  if (name === 'web_search') {
    const r = await web.search({ query: args.query, maxResults: 3 });
    return r.results
      .map((item: any, i: number) => `[${i + 1}] ${item.title}\n链接: ${item.url}\n摘要: ${item.summary}`)
      .join('\n\n');
  }

  if (name === 'web_fetch') {
    const r = await web.fetch({ url: args.url });
    return r.content.slice(0, 4000); // 限制长度，防止超出模型上下文
  }

  throw new Error(`未知的工具: ${name}`);
}