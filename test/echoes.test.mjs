import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS,
  collectChatFavorites,
  detectAutoRetryReason,
  extractCleanPreview,
  findAdjacentVisibleSwipeId,
  findDirectionalVisibleSwipeId,
  getSwipeMeta,
  hashSwipeText,
  isEchoesEligibleMessage,
  mergeRescuedSwipesOnRegenerate,
  normalizeSettings,
  setSwipeMeta,
  summarizeMessageEchoes,
} from '../core.js';

test('extractCleanPreview strips thinking blocks and HTML while keeping clean story text', () => {
  const raw = `<thinking>用户想要温柔一点的回应，先分析情绪</thinking><details><summary>状态栏</summary>好感度+5</details><p>他垂下眼眸，轻轻替你拢好被风吹乱的碎发。</p>`;
  const res = extractCleanPreview(raw);
  assert.equal(res.preview, '他垂下眼眸，轻轻替你拢好被风吹乱的碎发。');
  assert.ok(res.charCount > 10);
});

test('setSwipeMeta and getSwipeMeta persist star, note, and soft-hide with dual index+hash binding', () => {
  const message = {
    mes: '版本2',
    swipe_id: 1,
    swipes: ['版本1：初见', '版本2：重逢', '版本3：擦肩'],
    swipe_info: [{}, {}, {}],
  };

  setSwipeMeta(message, 0, { starred: true, note: '超甜初见' });
  setSwipeMeta(message, 2, { hidden: true });

  assert.deepEqual(
    {
      starred: getSwipeMeta(message, 0).starred,
      note: getSwipeMeta(message, 0).note,
      hidden: getSwipeMeta(message, 0).hidden,
    },
    { starred: true, note: '超甜初见', hidden: false },
  );

  // Even if swipe_info[0] is lost (e.g. after a native swipe array rebuild), hash fallback still recovers it
  delete message.swipe_info[0].extra;
  assert.equal(getSwipeMeta(message, 0).note, '超甜初见');
  assert.equal(getSwipeMeta(message, 0).starred, true);
  assert.equal(getSwipeMeta(message, 2).hidden, true);
});

test('findAdjacentVisibleSwipeId skips soft-hidden swipes when flipping backward and forward', () => {
  const message = {
    mes: '分支1',
    swipe_id: 0,
    swipes: ['分支1', '分支2(隐藏)', '分支3(隐藏)', '分支4', '分支5(隐藏)'],
    swipe_info: [],
  };
  setSwipeMeta(message, 1, { hidden: true });
  setSwipeMeta(message, 2, { hidden: true });
  setSwipeMeta(message, 4, { hidden: true });

  const summary = summarizeMessageEchoes(message);
  assert.equal(summary.total, 5);
  assert.equal(summary.visibleCount, 2);
  assert.deepEqual(summary.visibleIndices, [0, 3]);

  // Forward from 0 skips 1 & 2 and lands on 3
  assert.equal(findAdjacentVisibleSwipeId(message, 0, 1), 3);
  // Forward from 3 wraps around to 0 (skipping 4)
  assert.equal(findAdjacentVisibleSwipeId(message, 3, 1), 0);
  // If swipe 2 was just hidden, stepping backward lands on 0
  assert.equal(findAdjacentVisibleSwipeId(message, 2, -1), 0);
});

test('mergeRescuedSwipesOnRegenerate preserves all previous swipes and metadata when Regenerate is clicked', () => {
  const oldMessage = {
    mes: '第2版',
    swipe_id: 1,
    swipes: ['第1版', '第2版'],
    swipe_info: [{ send_date: 't1' }, { send_date: 't2' }],
    extra: {},
  };
  setSwipeMeta(oldMessage, 0, { starred: true, note: '保留版' });

  const snapshot = {
    swipes: [...oldMessage.swipes],
    swipe_info: structuredClone(oldMessage.swipe_info),
    echoesMap: structuredClone(oldMessage.extra.yantai_echoes_map),
  };

  // Simulate SillyTavern creating a brand new 1-swipe message after Regenerate
  const newMessage = {
    mes: '第3版（重新生成）',
    swipe_id: 0,
    swipes: ['第3版（重新生成）'],
    swipe_info: [{ send_date: 't3' }],
    extra: {},
  };

  const merged = mergeRescuedSwipesOnRegenerate(newMessage, snapshot);
  assert.equal(merged, true);
  assert.deepEqual(newMessage.swipes, ['第1版', '第2版', '第3版（重新生成）']);
  assert.equal(newMessage.swipe_id, 2);
  assert.equal(newMessage.mes, '第3版（重新生成）');
  assert.equal(getSwipeMeta(newMessage, 0).note, '保留版');
  assert.equal(hashSwipeText('第1版').length > 3, true);
});

test('v1.1.0 findDirectionalVisibleSwipeId prevents ping-pong lock when hiding #2 of 2 swipes', () => {
  const message = {
    mes: '第1版',
    swipe_id: 0,
    swipes: ['第1版', '第2版（已隐藏）'],
    swipe_info: [{}, {}],
  };
  setSwipeMeta(message, 1, { hidden: true });

  // Stepping right from #1 finds NO visible swipe ahead (-1), so right arrow can cleanly roll #3
  assert.equal(findDirectionalVisibleSwipeId(message, 0, 1), -1);
  // Stepping left from #1 also finds -1
  assert.equal(findDirectionalVisibleSwipeId(message, 0, -1), -1);

  // With 3 swipes where #2 is hidden, stepping right from #1 skips straight to #3 (index 2)
  message.swipes.push('第3版');
  message.swipe_info.push({});
  assert.equal(findDirectionalVisibleSwipeId(message, 0, 1), 2);
  assert.equal(findDirectionalVisibleSwipeId(message, 2, -1), 0);
});

test('v1.1.0 detectAutoRetryReason accurately catches empty, too-short, unclosed tags/code, missing markers & abrupt endings without false positives', () => {
  // Disabled by default -> never retries
  assert.equal(DEFAULT_SETTINGS.autoRetryEnabled, false);
  assert.equal(detectAutoRetryReason('', DEFAULT_SETTINGS).shouldRetry, false);

  const enabled = normalizeSettings({ autoRetryEnabled: true });

  // 1) Pure empty or thinking-only reply
  assert.equal(detectAutoRetryReason('   ', enabled).reason, 'empty');
  assert.equal(detectAutoRetryReason('<think>只输出了思考没有正文</think>', enabled).reason, 'empty');

  // 2) Too short below threshold (default 12)
  assert.equal(detectAutoRetryReason('好的。', enabled).reason, 'too_short');
  assert.equal(
    detectAutoRetryReason('好的。', { ...enabled, autoRetryMinChars: 0 }).shouldRetry,
    false,
    '阈值设为 0（仅纯空回）时短句不得误判',
  );

  // 3) Unclosed <think>, unclosed code fence, unclosed <details>
  assert.equal(detectAutoRetryReason('<think>推理说到一半断掉了', enabled).reason, 'unclosed_tag');
  assert.equal(
    detectAutoRetryReason('这是一段正常长度的剧情描写，然后进入代码块：\n```json\n{"hp": 100', enabled).reason,
    'unclosed_code',
  );
  assert.equal(
    detectAutoRetryReason('<details><summary>状态栏</summary>写到一半就断了没有闭合标签', enabled).reason,
    'unclosed_tag',
  );

  // 4) Required closing marker
  const withMarker = normalizeSettings({ autoRetryEnabled: true, autoRetryMustContain: '</content>' });
  assert.equal(
    detectAutoRetryReason('这是一段很完整的剧情结尾，可惜缺少预设要求输出的闭合尾标。', withMarker).reason,
    'missing_marker',
  );
  assert.equal(
    detectAutoRetryReason('这是一段很完整的剧情结尾，带上了预设闭合尾标。</content>', withMarker).shouldRetry,
    false,
  );

  // 5) Abrupt mid-sentence ending vs normal finished prose
  assert.equal(
    detectAutoRetryReason('夜雨打在玻璃窗上，他缓缓转过身，看着站在走廊尽头淋湿肩膀的你，伸出手轻轻拂过你眉梢未干的', enabled).reason,
    'abrupt_ending',
  );
  assert.equal(
    detectAutoRetryReason('夜雨打在玻璃窗上，他缓缓转过身，看着站在走廊尽头淋湿肩膀的你，伸出手轻轻拂过你眉梢未干的雨水。', enabled).shouldRetry,
    false,
  );
  assert.equal(
    detectAutoRetryReason('夜雨打在玻璃窗上，他缓缓转过身看着你轻声道：「进来吧，外面风太大了。」', enabled).shouldRetry,
    false,
  );

  // 6) extractCleanPreview strips Chinese audit/thinking wrappers
  const cnPreview = extractCleanPreview('<多重审核>审校细节</多重审核>\n他推开窗，听见檐下风铃轻响。');
  assert.equal(cnPreview.preview, '他推开窗，听见檐下风铃轻响。');
});

test('v1.1.1 isEchoesEligibleMessage allows hidden AI story floors while filtering greetings, user turns & system banners', () => {
  // Normal AI floor -> eligible
  assert.equal(isEchoesEligibleMessage(2, { name: '裴度', is_user: false, is_system: false, mes: '正文' }), true);

  // Hidden AI side-story floor (toggled via /hide or eye button) -> eligible!
  assert.equal(
    isEchoesEligibleMessage(3, {
      name: '裴度',
      is_user: false,
      is_system: true,
      mes: '小剧场版本1',
      swipes: ['小剧场版本1', '小剧场版本2'],
    }),
    true,
  );
  assert.equal(
    isEchoesEligibleMessage(4, {
      name: '裴度',
      is_user: false,
      is_system: true,
      mes: '单条隐藏小剧场',
    }),
    true,
  );

  // Floor #0 greeting -> rejected
  assert.equal(isEchoesEligibleMessage(0, { name: '裴度', is_user: false, is_system: false, mes: '开场白' }), false);
  // User floor -> rejected
  assert.equal(isEchoesEligibleMessage(1, { name: '清砚', is_user: true, is_system: false, mes: '玩家回复' }), false);
  assert.equal(isEchoesEligibleMessage(1, { name: '清砚', is_user: true, is_system: true, mes: '隐藏的玩家回复' }), false);
  // Small system notices & built-in SillyTavern banners -> rejected
  assert.equal(isEchoesEligibleMessage(2, { name: 'System', is_user: false, is_system: true, extra: { isSmallSys: true }, mes: '提示' }), false);
  assert.equal(isEchoesEligibleMessage(2, { name: 'SillyTavern System', is_user: false, is_system: true, extra: { swipeable: false }, mes: 'Help' }), false);
  assert.equal(isEchoesEligibleMessage(2, { name: 'SillyTavern System', is_user: false, is_system: true, extra: { uses_system_ui: true }, mes: 'Welcome' }), false);
  assert.equal(isEchoesEligibleMessage(2, { name: 'SillyTavern System', is_user: false, is_system: true, extra: { type: 'comment' }, mes: 'Comment' }), false);
  assert.equal(isEchoesEligibleMessage(2, { name: 'SillyTavern System', is_user: false, is_system: true, mes: 'Safety fallback' }), false);
});

test('v1.1.1 collectChatFavorites aggregates starred & noted swipes across normal and hidden AI floors', () => {
  const floor2 = {
    name: '裴度',
    is_user: false,
    is_system: false,
    mes: '主线第二版',
    swipe_id: 1,
    swipes: ['主线第一版', '主线第二版', '主线第三版'],
    swipe_info: [{}, {}, {}],
  };
  setSwipeMeta(floor2, 0, { starred: true, note: '心动瞬间' });
  setSwipeMeta(floor2, 2, { note: '纯备注备选' });

  const floor4Hidden = {
    name: '裴度',
    is_user: false,
    is_system: true,
    mes: '隐藏小剧场B',
    swipe_id: 1,
    swipes: ['隐藏小剧场A', '隐藏小剧场B'],
    swipe_info: [{}, {}],
  };
  setSwipeMeta(floor4Hidden, 1, { starred: true, note: '雨夜番外' });

  const chat = [
    { name: '裴度', is_user: false, is_system: false, mes: '开场白' }, // #0 ignored
    { name: '清砚', is_user: true, is_system: false, mes: '你好' }, // #1 user ignored
    floor2, // #2 normal AI
    { name: 'SillyTavern System', is_user: false, is_system: true, extra: { swipeable: false }, mes: 'Banner' }, // #3 banner ignored
    floor4Hidden, // #4 hidden AI side-story
  ];

  const favs = collectChatFavorites(chat);
  assert.equal(favs.totalCount, 3);
  assert.equal(favs.floorCount, 2);
  assert.equal(favs.starredCount, 2);
  assert.equal(favs.notedCount, 3);
  assert.equal(favs.hiddenFloorCount, 1);

  assert.deepEqual(
    favs.items.map(it => ({
      mesId: it.mesId,
      swipeId: it.swipeId,
      number: it.number,
      total: it.total,
      isCanonical: it.isCanonical,
      isHiddenFloor: it.isHiddenFloor,
      starred: it.starred,
      note: it.note,
    })),
    [
      { mesId: 2, swipeId: 0, number: 1, total: 3, isCanonical: false, isHiddenFloor: false, starred: true, note: '心动瞬间' },
      { mesId: 2, swipeId: 2, number: 3, total: 3, isCanonical: false, isHiddenFloor: false, starred: false, note: '纯备注备选' },
      { mesId: 4, swipeId: 1, number: 2, total: 2, isCanonical: true, isHiddenFloor: true, starred: true, note: '雨夜番外' },
    ],
  );
});

