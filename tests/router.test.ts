import test from 'node:test';
import assert from 'node:assert/strict';

import { SearchRouter } from '../src/web/router.js';
import type { WebSearchItem, WebSearchProvider, WebSearchRequest, WebSearchResult } from '../src/web/types.js';

function provider(id: string, results: WebSearchItem[], weight?: number): WebSearchProvider {
  return {
    id,
    weight,
    async search(req: WebSearchRequest): Promise<WebSearchResult> {
      return { query: req.query, providerId: id, results };
    },
  };
}

function failing(id: string): WebSearchProvider {
  return {
    id,
    async search(): Promise<WebSearchResult> {
      throw new Error(`${id} 挂了`);
    },
  };
}

const item = (title: string, url: string): WebSearchItem => ({ title, url, summary: title });

test('fallback：前一个后端失败会自动切到下一个', async () => {
  const router = new SearchRouter({ strategy: 'fallback' });
  const r = await router.dispatch([failing('deepseek'), provider('bing', [item('B', 'https://b.com')])], {
    query: 'go',
  });

  assert.equal(r.providerId, 'bing');
  assert.equal(r.results.length, 1);
  assert.match(r.errors?.join('\n') ?? '', /deepseek 挂了/);
});

test('fallback：所有后端都失败时抛出聚合错误', async () => {
  const router = new SearchRouter({ strategy: 'fallback' });
  await assert.rejects(
    () => router.dispatch([failing('a'), failing('b')], { query: 'x' }),
    /所有搜索后端都失败了/,
  );
});

test('parallel：并发融合 + 去重 + 记录降级信息', async () => {
  const router = new SearchRouter({ strategy: 'parallel' });
  const r = await router.dispatch(
    [
      provider('deepseek', [item('A', 'https://a.com'), item('B', 'https://b.com')], 1.2),
      provider('bing', [item('A', 'https://a.com/'), item('C', 'https://c.com')]),
      failing('so360'),
    ],
    { query: 'go', maxResults: 5 },
  );

  assert.equal(r.providerId, 'fusion(deepseek+bing)');
  assert.equal(r.results.length, 3, '3 条不同 URL');
  const a = r.results.find(i => i.url.startsWith('https://a.com'));
  assert.deepEqual([...(a!.sources ?? [])].sort(), ['bing', 'deepseek']);
  assert.match(r.errors?.join('；') ?? '', /so360/);
});

test('parallel：单个后端超时不会拖死整轮', async () => {
  const slow: WebSearchProvider = {
    id: 'slow',
    async search(): Promise<WebSearchResult> {
      await new Promise(resolve => setTimeout(resolve, 500));
      return { query: 'q', providerId: 'slow', results: [item('S', 'https://slow.com')] };
    },
  };

  const router = new SearchRouter({ strategy: 'parallel', perProviderTimeoutMs: 50 });
  const r = await router.dispatch([slow, provider('bing', [item('B', 'https://b.com')])], { query: 'q' });

  assert.equal(r.results[0]?.url, 'https://b.com');
  assert.match(r.errors?.join('；') ?? '', /超时/);
});