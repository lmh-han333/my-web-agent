import test from 'node:test';
import assert from 'node:assert/strict';

import { extractDsmlToolCalls } from '../src/llm.js';

/**
 * 实测（v2 第 5 轮 ws-5387D7）：DeepSeek 走平台网关时，把工具调用写进了正文的专用标记里，
 * 而不是标准的 tool_calls 字段。我们原来只看 tool_calls，于是「想干活」被当成「不干活」，
 * 最后把这段语法当答案交了上去。这里要求能把它还原成真正的调用。
 */
test('extractDsmlToolCalls：还原正文里内嵌的工具调用', () => {
  const raw =
    '我先看看列表页。\n<｜｜DSML｜｜tool_calls>\n' +
    '<｜｜DSML｜｜invoke name="web_fetch">\n' +
    '<｜｜DSML｜｜parameter name="url" string="true">https://www2.scut.edu.cn/cs/22291/list.htm</｜｜DSML｜｜parameter>\n' +
    '<｜｜DSML｜｜parameter name="max_chars" string="false">6000</｜｜DSML｜｜parameter>\n' +
    '</｜｜DSML｜｜invoke>\n' +
    '<｜｜DSML｜｜invoke name="web_search">\n' +
    '<｜｜DSML｜｜parameter name="query" string="true">华南理工大学 本科生通知 2024年9月</｜｜DSML｜｜parameter>\n' +
    '</｜｜DSML｜｜invoke>\n' +
    '</｜｜DSML｜｜tool_calls>';

  const { content, toolCalls } = extractDsmlToolCalls(raw);
  assert.equal(toolCalls.length, 2);

  assert.equal(toolCalls[0].function.name, 'web_fetch');
  const args0 = JSON.parse(toolCalls[0].function.arguments);
  assert.equal(args0.url, 'https://www2.scut.edu.cn/cs/22291/list.htm');
  assert.equal(args0.max_chars, 6000, 'string="false" 的参数要还原成数字');

  assert.equal(toolCalls[1].function.name, 'web_search');
  assert.match(JSON.parse(toolCalls[1].function.arguments).query, /本科生通知/);

  // 标记属于调用语法，不能留在正文里被当成结论提交
  assert.doesNotMatch(content, /｜｜/);
  assert.doesNotMatch(content, /invoke/);
});

test('extractDsmlToolCalls：普通正文原样返回，不误伤', () => {
  const plain = '16。依据：8-9 月共 16 条通知。';
  const r = extractDsmlToolCalls(plain);
  assert.equal(r.content, plain);
  assert.equal(r.toolCalls.length, 0);

  // 有标记但解析不出 invoke：不改正文，交给上层兜底
  const broken = '乱码 <｜｜DSML｜｜tool_calls> 结束';
  assert.equal(extractDsmlToolCalls(broken).content, broken);
  assert.equal(extractDsmlToolCalls(broken).toolCalls.length, 0);
});
