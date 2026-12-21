import test from 'node:test';
import assert from 'node:assert/strict';

import { looksLikeScratchpad, pickAnswer } from '../src/agent.js';

test('looksLikeScratchpad：英文自我对话被判为草稿', () => {
  const draft =
    "Need exact listing expenses figure. Let's fetch the PDF via an alternate rendering? " +
    'Try hkexnews announcement instead. Wait: adjusted = net loss + SBP + FV loss. ' +
    'That gives negative. Hmm, maybe try minimax ir site.';
  assert.equal(looksLikeScratchpad(draft), true);
});

test('looksLikeScratchpad：典型开头直接命中', () => {
  assert.equal(looksLikeScratchpad('Let me try fetching the report PDF again.'), true);
  assert.equal(looksLikeScratchpad('Wait, the number does not add up.'), true);
});

test('looksLikeScratchpad：中文结论不会被误判', () => {
  assert.equal(
    looksLikeScratchpad('截至2026年12月9日，知乎用户赵泠共计回答21477个问题。依据是公开接口与数据集推算。'),
    false,
  );
  assert.equal(looksLikeScratchpad('上市开支为573.3万美元。'), false);
});

test('looksLikeScratchpad：短英文答案不误判（英文题仍可英文作答）', () => {
  assert.equal(looksLikeScratchpad('573.3 million US dollars.'), false);
  assert.equal(looksLikeScratchpad(''), false);
});

test('looksLikeScratchpad：中文「下一步计划」也算草稿', () => {
  // 实测 ws-5387D7（华工计数题）：模型把行动计划当答案交了
  const plan =
    '先试 https://www2.scut.edu.cn/cs/22291/list.htm 栏目 22291 可能是"本科生通知"。' +
    '一次 fetch 只能一页，也许 list.htm 默认显示全部？也可尝试 list2.htm 等。考虑时间：先抓 list.htm。';
  assert.equal(looksLikeScratchpad(plan), true);
  // 带地址的第一人称计划，同样不能当答案
  assert.equal(looksLikeScratchpad('我先抓 https://example.com/list.htm 看看有没有日期。'), true);

  // 正常中文结论不能被误判
  assert.equal(looksLikeScratchpad('16。依据：该栏目 8-9 月共 16 条通知，逐条计数得 16。'), false);
  assert.equal(looksLikeScratchpad('答案是 2009-09-05，1 号钟和 3 号钟共用 1 号钟架，Layout 2.X1。'), false);
});

test('looksLikeScratchpad：英文「要不要再搜一次」也判草稿', () => {
  // 实测 ws-5E1453 交的原话（答案 3% 其实已在抓回的正文里）
  assert.equal(looksLikeScratchpad('Try again? Or search for "broad filter" percentage.'), true);
  assert.equal(looksLikeScratchpad('Maybe I should search for the percentage instead.'), true);
  assert.equal(looksLikeScratchpad('Could not find the number on that page. Try again?'), true);
  assert.equal(looksLikeScratchpad('Let me try the PDF version.'), true);

  // 英文题的正常短答案不受影响
  assert.equal(looksLikeScratchpad('3% of tokens.'), false);
  assert.equal(looksLikeScratchpad('Military training.'), false);
  assert.equal(looksLikeScratchpad('Sustainable fishery.'), false);
});

test('looksLikeScratchpad：英文动作句（把下一步当答案）判草稿', () => {
  // 实测 ws-693D0F 交的原话：标准答案是「来自宇宙的锦鲤」，它交了自己的下一步动作
  assert.equal(looksLikeScratchpad('Fetch the second image (the榜单).'), true);
  assert.equal(looksLikeScratchpad('Open the ranking image to read the name.'), true);
  assert.equal(looksLikeScratchpad('Check page 2 for the November list.'), true);

  // 正常结论不误判
  assert.equal(looksLikeScratchpad('第一名叫「来自宇宙的锦鲤」，上月互动数 756。'), false);
  assert.equal(looksLikeScratchpad('Climate change and environmental protection.'), false);
});

test('pickAnswer：content 优先，空则从思维链末尾取', () => {
  assert.equal(pickAnswer('结论：42', 'thinking...'), '结论：42');
  const salvaged = pickAnswer('', '第一行\n第二行\n第三行');
  assert.match(salvaged, /第三行/);
});

test('pickAnswer 与 looksLikeScratchpad 的组合：草稿会被标记，交给整理器', () => {
  const salvaged = pickAnswer('', "Let's try another source. Wait, maybe the IR page has it.");
  assert.equal(looksLikeScratchpad(salvaged), true);
});