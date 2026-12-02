import type { Preset, AppContext } from './types.js';
import { DeepSeekSearchProvider } from '../web/providers/deepseek-search.js';
import { BingSearchProvider } from '../web/providers/bing-search.js';
import { httpFetchProvider } from '../web/providers/deepseek-fetch.js';
import { buildWebTools } from '../tools/web-tools.js';

export const webPreset: Preset = {
  id: 'web-research',
  name: '网页调研 Agent',
  plugins: [
    {
      name: 'web-search-providers',
      apply(ctx: AppContext) {
        ctx.web.registerSearchProvider(new DeepSeekSearchProvider(process.env.DEEPSEEK_API_KEY!));
        ctx.web.registerSearchProvider(new BingSearchProvider());
      },
    },
    {
      name: 'web-fetch-provider',
      inject: ['web'],
      apply(ctx: AppContext) {
        ctx.web.registerFetchProvider(httpFetchProvider);
      },
    },
    {
      name: 'web-tools',
      inject: ['web', 'tools'],
      apply(ctx: AppContext) {
        for (const tool of buildWebTools()) {
          ctx.tools.register(tool);
        }
      },
    },
  ],
};