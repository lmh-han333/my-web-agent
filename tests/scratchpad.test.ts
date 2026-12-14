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

test('pickAnswer：content 优先，空则从思维链末尾取', () => {
  assert.equal(pickAnswer('结论：42', 'thinking...'), '结论：42');
  const salvaged = pickAnswer('', '第一行\n第二行\n第三行');
  assert.match(salvaged, /第三行/);
});

test('pickAnswer 与 looksLikeScratchpad 的组合：草稿会被标记，交给整理器', () => {
  const salvaged = pickAnswer('', "Let's try another source. Wait, maybe the IR page has it.");
  assert.equal(looksLikeScratchpad(salvaged), true);
});