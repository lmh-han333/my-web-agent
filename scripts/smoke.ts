import { loadConfig } from '../src/config.js';
import { createAppContext } from '../src/context.js';

async function main(): Promise<void> {
  const cfg = loadConfig();
  const { ctx } = createAppContext(cfg);

  const started = Date.now();
  const r = await ctx.web.search({ query: 'DeepSeek Harness Cordis 插件', maxResults: 5 });
  console.log(`providerId=${r.providerId} 命中=${r.results.length} 耗=${Date.now() - started}ms`);
  if (r.errors?.length) console.log('降级:', r.errors);
  console.log('');

  for (const [i, item] of r.results.entries()) {
    console.log(`[${i + 1}] ${item.title.slice(0, 60)}`);
    console.log(`    ${item.url.slice(0, 100)}`);
    console.log(`    来源=${item.sources?.join('+')}  分=${item.score}`);
  }

  const multi = r.results.filter(x => (x.sources?.length ?? 0) > 1);
  console.log(`\n多后端交叉印证的结果: ${multi.length} 条`);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});