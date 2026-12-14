import type { AppContext, Preset } from './types.js';
import { DeepSeekSearchProvider } from '../web/providers/deepseek-search.js';
import { BingSearchProvider } from '../web/providers/bing-search.js';
import { So360SearchProvider } from '../web/providers/so360-search.js';
import { createHttpFetchProvider } from '../web/providers/http-fetch.js';
import { defaultSiteAdapters } from '../web/site-adapters.js';
import { createWebFetchTool, createWebSearchTool } from '../tools/web-tools.js';
import { createWriteFileTool } from '../tools/fs-tools.js';

/**
 * 网页调研预设：三个插件，依赖关系由 inject 声明，容器负责按序加载。
 *
 *  - web-search-providers  注册搜索后端（不依赖任何东西）
 *  - web-fetch-provider    注册抓取后端（依赖 web）
 *  - web-tools             注册工具（依赖 web 和 tools）
 */
export const webPreset: Preset = {
  id: 'web-research',
  name: '网页调研 Agent',

  plugins: [
    {
      name: 'web-search-providers',
      apply(ctx: AppContext) {
        const { config } = ctx;
        const enabled = config.searchBackends;

        if (enabled.includes('deepseek') && config.deepseekApiKey) {
          ctx.web.registerSearchProvider(
            new DeepSeekSearchProvider({ apiKey: config.deepseekApiKey, endpoint: config.searchEndpoint }),
          );
        }
        if (enabled.includes('bing')) {
          ctx.web.registerSearchProvider(new BingSearchProvider());
        }
        if (enabled.includes('so360')) {
          ctx.web.registerSearchProvider(new So360SearchProvider());
        }
      },
    },

    {
      name: 'web-fetch-provider',
      inject: ['web'],
      apply(ctx: AppContext) {
        ctx.web.registerFetchProvider(createHttpFetchProvider({ timeoutMs: 15_000 }));
        // 站点适配器优先于通用抓取：知乎主页被反爬时改走它的公开接口
        for (const a of defaultSiteAdapters()) ctx.web.registerAdapter(a);
      },
    },

    {
      name: 'web-tools',
      inject: ['web', 'tools'],
      apply(ctx: AppContext) {
        ctx.tools.register(
          createWebSearchTool(ctx.web, { defaultMaxResults: ctx.config.maxResults }),
        );
        ctx.tools.register(createWebFetchTool(ctx.web));
        ctx.tools.register(createWriteFileTool({ root: ctx.config.workspaceRoot, onWrite: ctx.hooks?.onFileWrite }));
      },
    },
  ],
};