import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  AUTO_RETRY_MAX_ATTEMPTS_CAP,
  DEFAULT_SETTINGS,
  collectChatFavorites,
  countCoreChatMessagesBefore,
  detectAutoRetryReason,
  estimateSwipeBytes,
  extractCleanPreview,
  findAdjacentVisibleSwipeId,
  findCoreChatCutIndex,
  findDirectionalVisibleSwipeId,
  formatByteSize,
  getFloorNote,
  getMessagePurgeableHiddenSwipes,
  getMessagePurgeableUnselectedSwipes,
  getSwipeMeta,
  groupFavoritesByFloor,
  hashSwipeText,
  hasTrailingToolInvocationsBefore,
  isEchoesEligibleMessage,
  isSameActiveChatMessage,
  mergeRescuedSwipesOnRegenerate,
  normalizeSettings,
  permanentlyDeleteSwipes,
  purgeChatHiddenSwipes,
  purgeChatUnselectedSwipes,
  resolveGroupMemberChIdForMessage,
  setFloorNote,
  setSwipeMeta,
  sortFavoriteItems,
  summarizeChatHiddenSwipes,
  summarizeChatUnselectedSwipes,
  summarizeMessageEchoes,
} from '../core.js';
import {
  DICTS,
  interpolate,
  resolveLanguage,
  syncActiveLang,
  t,
} from '../i18n.js';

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

test('v1.2.0 permanentlyDeleteSwipes protects canonical & last swipe, shifts swipe_id cleanly, and preserves surviving metadata', () => {
  const msg = {
    name: '裴度',
    is_user: false,
    is_system: false,
    mes: '第三条主线正文',
    swipe_id: 2,
    swipes: ['废稿一（隐藏）', '废稿二（带思维链）', '第三条主线正文', '第四条神仙收藏'],
    swipe_info: [
      { extra: { reasoning: '旧思考1' } },
      { extra: { reasoning: '很长的无用思维链'.repeat(60) } },
      { extra: { reasoning: '主线思考' } },
      { extra: { reasoning: '收藏思考' } },
    ],
  };
  setSwipeMeta(msg, 0, { hidden: true });
  setSwipeMeta(msg, 1, { hidden: true });
  setSwipeMeta(msg, 3, { starred: true, note: '神仙分支' });

  // Protect active canonical swipe (#3 -> idx 2)
  const blockedCanonical = permanentlyDeleteSwipes(msg, [2]);
  assert.equal(blockedCanonical.ok, false);
  assert.equal(blockedCanonical.reason, 'canonical_protected');
  assert.equal(msg.swipes.length, 4);

  // Delete hidden #1 and #2 (indices 0, 1) before canonical idx 2
  const expectedBytes = estimateSwipeBytes(msg, 0) + estimateSwipeBytes(msg, 1);
  assert.ok(expectedBytes > 1024);
  assert.match(formatByteSize(expectedBytes), /KB$/);

  const res = permanentlyDeleteSwipes(msg, [0, 1]);
  assert.equal(res.ok, true);
  assert.equal(res.deletedCount, 2);
  assert.equal(res.reclaimBytes, expectedBytes);
  assert.equal(res.newCanonicalSwipeId, 0);
  assert.equal(msg.swipe_id, 0);
  assert.equal(msg.mes, '第三条主线正文');
  assert.deepEqual(msg.swipes, ['第三条主线正文', '第四条神仙收藏']);
  assert.equal(msg.swipe_info.length, 2);
  assert.equal(msg.swipe_info[0].extra.reasoning, '主线思考');

  // Surviving starred swipe shifted from index 3 -> index 1 with star & note 100% intact
  const survivingMeta = getSwipeMeta(msg, 1);
  assert.equal(survivingMeta.starred, true);
  assert.equal(survivingMeta.note, '神仙分支');

  // Deleted hashes cleaned from echoes map, surviving hash retained
  assert.equal(msg.extra.yantai_echoes_map[hashSwipeText('废稿一（隐藏）')], undefined);
  assert.equal(msg.extra.yantai_echoes_map[hashSwipeText('废稿二（带思维链）')], undefined);
  assert.ok(msg.extra.yantai_echoes_map[hashSwipeText('第四条神仙收藏')]);

  // Delete #2 (idx 1) leaving only 1 swipe -> next delete must refuse cannot_delete_last
  const delOneMore = permanentlyDeleteSwipes(msg, [1]);
  assert.equal(delOneMore.ok, true);
  assert.equal(msg.swipes.length, 1);

  const delLast = permanentlyDeleteSwipes(msg, [0], { allowCanonical: true });
  assert.equal(delLast.ok, false);
  assert.equal(delLast.reason, 'cannot_delete_last');
});

test('v1.2.0 getMessagePurgeableHiddenSwipes & purgeChatHiddenSwipes clean chat-wide trash while protecting canonical and starred/noted items', () => {
  const floor0Greeting = {
    name: '裴度',
    is_user: false,
    is_system: false,
    mes: '开场白1',
    swipe_id: 0,
    swipes: ['开场白1', '开场白2'],
    swipe_info: [{}, {}],
  };
  setSwipeMeta(floor0Greeting, 1, { hidden: true }); // Greeting floor #0 must NEVER be purged

  const floor2 = {
    name: '裴度',
    is_user: false,
    is_system: false,
    mes: '二楼当前页（虽隐藏仍应保护）',
    swipe_id: 0,
    swipes: ['二楼当前页（虽隐藏仍应保护）', '二楼普通废稿', '二楼带星隐藏稿', '二楼带备注隐藏稿'],
    swipe_info: [{}, { extra: { reasoning: '废稿思考' } }, {}, {}],
  };
  setSwipeMeta(floor2, 0, { hidden: true });
  setSwipeMeta(floor2, 1, { hidden: true });
  setSwipeMeta(floor2, 2, { hidden: true, starred: true });
  setSwipeMeta(floor2, 3, { hidden: true, note: '留着参考' });

  const floor4 = {
    name: '裴度',
    is_user: false,
    is_system: false,
    mes: '四楼正文',
    swipe_id: 2,
    swipes: ['四楼废稿A', '四楼废稿B', '四楼正文'],
    swipe_info: [{}, {}, {}],
  };
  setSwipeMeta(floor4, 0, { hidden: true });
  setSwipeMeta(floor4, 1, { hidden: true });

  const plan2 = getMessagePurgeableHiddenSwipes(floor2);
  assert.deepEqual(plan2.purgeableIndices, [1], '二楼只应清理普通隐藏废稿，跳过当前页、星标与备注');
  assert.equal(plan2.skippedCanonicalCount, 1);
  assert.equal(plan2.skippedStarredCount, 2);

  const chat = [
    floor0Greeting,
    { name: '清砚', is_user: true, is_system: false, mes: '玩家发言' },
    floor2,
    { name: '清砚', is_user: true, is_system: false, mes: '玩家发言2' },
    floor4,
  ];

  const beforeStats = summarizeChatHiddenSwipes(chat);
  assert.equal(beforeStats.floorCount, 2);
  assert.equal(beforeStats.purgeableCount, 3);
  assert.equal(beforeStats.skippedProtectedCount, 3);
  assert.ok(beforeStats.reclaimBytes > 0);

  const purgeRes = purgeChatHiddenSwipes(chat);
  assert.equal(purgeRes.floorCount, 2);
  assert.equal(purgeRes.deletedCount, 3);
  assert.deepEqual(purgeRes.affectedMesIds, [2, 4]);

  // Floor #0 greeting untouched
  assert.equal(floor0Greeting.swipes.length, 2);
  // Floor #2 kept canonical + starred + noted
  assert.deepEqual(floor2.swipes, ['二楼当前页（虽隐藏仍应保护）', '二楼带星隐藏稿', '二楼带备注隐藏稿']);
  assert.equal(floor2.swipe_id, 0);
  // Floor #4 removed 2 trash swipes and shifted canonical swipe_id from 2 -> 0
  assert.deepEqual(floor4.swipes, ['四楼正文']);
  assert.equal(floor4.swipe_id, 0);
  assert.equal(floor4.mes, '四楼正文');

  // Re-scanning after purge reports 0 purgeable
  const afterStats = summarizeChatHiddenSwipes(chat);
  assert.equal(afterStats.purgeableCount, 0);
  assert.equal(afterStats.skippedProtectedCount, 3);
});

test('v1.2.1 groupFavoritesByFloor merges same-floor favorites, supports asc/desc sort, and preserves view prefs', () => {
  const defaults = normalizeSettings({});
  assert.equal(defaults.favoritesViewMode, 'grouped');
  assert.equal(defaults.favoritesSortOrder, 'asc');
  assert.equal(normalizeSettings({ favoritesViewMode: 'flat', favoritesSortOrder: 'desc' }).favoritesViewMode, 'flat');
  assert.equal(normalizeSettings({ favoritesViewMode: 'flat', favoritesSortOrder: 'desc' }).favoritesSortOrder, 'desc');
  assert.equal(normalizeSettings({ favoritesViewMode: 'bogus', favoritesSortOrder: 'bogus' }).favoritesViewMode, 'grouped');

  const floor216 = {
    name: '月',
    is_user: false,
    is_system: true,
    mes: '条4',
    swipe_id: 3,
    swipes: ['条1', '条2', '条3', '条4', '条5', '条6'],
    swipe_info: [{}, {}, {}, {}, {}, {}],
  };
  setSwipeMeta(floor216, 0, { starred: true });
  setSwipeMeta(floor216, 3, { starred: true, note: '番外甜线' });
  setSwipeMeta(floor216, 5, { starred: true });

  const floor222 = {
    name: '月',
    is_user: false,
    is_system: false,
    mes: '条2',
    swipe_id: 1,
    swipes: ['条1', '条2'],
    swipe_info: [{}, {}],
  };
  setSwipeMeta(floor222, 1, { starred: true, note: '反转结局' });

  const chat = [
    { name: '月', is_user: false, mes: '开场白' },
    floor216,
    { name: '我', is_user: true, mes: '用户发言' },
    floor222,
  ];

  const fav = collectChatFavorites(chat);
  assert.equal(fav.totalCount, 4);
  assert.equal(fav.floorCount, 2);

  const ascGroups = groupFavoritesByFloor(fav.items, { sortOrder: 'asc' });
  assert.equal(ascGroups.length, 2);
  assert.equal(ascGroups[0].mesId, 1);
  assert.equal(ascGroups[0].items.length, 3);
  assert.deepEqual(ascGroups[0].items.map(i => i.number), [1, 4, 6]);
  assert.equal(ascGroups[0].isHiddenFloor, true);
  assert.equal(ascGroups[0].notedCount, 1);
  assert.equal(ascGroups[1].mesId, 3);
  assert.equal(ascGroups[1].items.length, 1);

  const descGroups = groupFavoritesByFloor(fav.items, { sortOrder: 'desc' });
  assert.deepEqual(descGroups.map(g => g.mesId), [3, 1]);
  assert.deepEqual(descGroups[1].items.map(i => i.number), [1, 4, 6], '倒序楼层组内条目仍保持自然顺序 #1 -> #4 -> #6');

  const descFlat = sortFavoriteItems(fav.items, { sortOrder: 'desc' });
  assert.deepEqual(descFlat.map(i => `${i.mesId}:${i.number}`), ['3:2', '1:1', '1:4', '1:6']);
});

test('v1.3.1 getFloorNote / setFloorNote persist per-floor title and propagate into grouped favorites', () => {
  const floor = {
    name: '月',
    is_user: false,
    is_system: false,
    mes: '正文',
    swipe_id: 0,
    swipes: ['正文A', '正文B'],
    swipe_info: [{}, {}],
  };
  setSwipeMeta(floor, 0, { starred: true });
  assert.equal(getFloorNote(floor), '');

  assert.equal(setFloorNote(floor, '  订婚宴  修罗场  '), '订婚宴 修罗场');
  assert.equal(getFloorNote(floor), '订婚宴 修罗场');

  const chat = [{ name: '月', is_user: false, mes: '开场白' }, floor];
  const fav = collectChatFavorites(chat);
  assert.equal(fav.items[0].floorNote, '订婚宴 修罗场');
  const groups = groupFavoritesByFloor(fav.items);
  assert.equal(groups[0].floorNote, '订婚宴 修罗场');

  assert.equal(setFloorNote(floor, '   '), '');
  assert.equal(getFloorNote(floor), '');
  assert.equal('yantai_echoes_floor_note' in (floor.extra || {}), false);
});

test('v1.3.0 i18n locale dictionaries have 100% key parity, matching placeholders, valid plurals, and zero stray CJK in en', () => {
  const zhKeys = Object.keys(DICTS.zh).sort();
  const enKeys = Object.keys(DICTS.en).sort();
  assert.deepEqual(enKeys, zhKeys, 'en.js and zh.js must have identical key sets');

  const extractVars = (str) => {
    const vars = new Set();
    for (const m of String(str).matchAll(/\{([a-zA-Z0-9_]+)(?:\|[^|{}]*\|[^{}]*)?\}/g)) {
      vars.add(m[1]);
    }
    return [...vars].sort();
  };

  for (const key of zhKeys) {
    const zhVal = DICTS.zh[key];
    const enVal = DICTS.en[key];
    assert.equal(typeof zhVal, 'string', `zh[${key}] must be string`);
    assert.equal(typeof enVal, 'string', `en[${key}] must be string`);
    assert.ok(zhVal.trim().length > 0, `zh[${key}] must be non-empty`);
    assert.ok(enVal.trim().length > 0, `en[${key}] must be non-empty`);
    assert.deepEqual(
      extractVars(enVal),
      extractVars(zhVal),
      `Placeholder mismatch on key "${key}": en=${JSON.stringify(extractVars(enVal))} vs zh=${JSON.stringify(extractVars(zhVal))}`,
    );

    // Zero stray CJK characters in English dict except the explicit language switcher label/title
    if (key !== 'settings.langZh' && key !== 'settings.languageTitle') {
      assert.equal(
        /[\u4e00-\u9fff]/.test(enVal),
        false,
        `Stray CJK character found in en[${key}]: ${enVal}`,
      );
    }
  }

  // Test language resolution against SillyTavern locale patterns
  assert.equal(resolveLanguage('auto', { hostLocale: 'zh-cn', ignoreUrlOverride: true }), 'zh');
  assert.equal(resolveLanguage('auto', { hostLocale: 'zh-TW', ignoreUrlOverride: true }), 'zh');
  assert.equal(resolveLanguage('auto', { hostLocale: 'en', ignoreUrlOverride: true }), 'en');
  assert.equal(resolveLanguage('auto', { hostLocale: 'en-US', ignoreUrlOverride: true }), 'en');
  assert.equal(resolveLanguage('auto', { hostLocale: 'ja-JP', ignoreUrlOverride: true }), 'en');
  assert.equal(resolveLanguage('zh', { hostLocale: 'en-US', ignoreUrlOverride: true }), 'zh');
  assert.equal(resolveLanguage('en', { hostLocale: 'zh-cn', ignoreUrlOverride: true }), 'en');

  // Test plural interpolation
  assert.equal(interpolate('{count} {count|swipe|swipes}', { count: 1 }), '1 swipe');
  assert.equal(interpolate('{count} {count|swipe|swipes}', { count: 3 }), '3 swipes');
  assert.equal(interpolate('{count} {count|swipe|swipes}', { count: 0 }), '0 swipes');

  // Test settings normalization preserves language pref safely
  assert.equal(normalizeSettings({}).language, 'auto');
  assert.equal(normalizeSettings({ language: 'en' }).language, 'en');
  assert.equal(normalizeSettings({ language: 'zh' }).language, 'zh');
  assert.equal(normalizeSettings({ language: 'fr' }).language, 'auto');

  // Test English prose truncation / retry detection & localized detailKey formatting
  const enabled = normalizeSettings({ autoRetryEnabled: true });
  const enCutoff = detectAutoRetryReason(
    'Rain drummed steadily against the tall glass windows as he turned toward the doorway and reached for the',
    enabled,
  );
  assert.equal(enCutoff.shouldRetry, true);
  assert.equal(enCutoff.reason, 'abrupt_ending');
  assert.equal(enCutoff.detailKey, 'retry.reason.abruptEnding');

  const enFinishedQuote = detectAutoRetryReason(
    'Rain drummed steadily against the tall glass windows as he turned toward the doorway. "Come inside before you catch a cold."',
    enabled,
  );
  assert.equal(enFinishedQuote.shouldRetry, false);

  const enFinishedItalic = detectAutoRetryReason(
    'Rain drummed steadily against the tall glass windows as he turned toward the doorway. *He quietly offered you a dry towel.*',
    enabled,
  );
  assert.equal(enFinishedItalic.shouldRetry, false);

  const enShort = detectAutoRetryReason('Hello.', enabled);
  assert.equal(enShort.reason, 'too_short');
  assert.equal(enShort.detailKey, 'retry.reason.tooShort');
  syncActiveLang('en', { ignoreUrlOverride: true });
  assert.match(t(enShort.detailKey, enShort.detailParams), /6 chars, min 12/);
  syncActiveLang('zh', { ignoreUrlOverride: true });
  assert.match(t(enShort.detailKey, enShort.detailParams), /仅 6 字，低于 12 字/);

  // Test extractCleanPreview previewKind
  assert.equal(extractCleanPreview('   ').previewKind, 'empty');
  assert.equal(extractCleanPreview('<think>reasoning only</think><style>.a{}</style>').previewKind, 'markup_only');
  assert.equal(extractCleanPreview('She smiled warmly.').previewKind, 'text');
});

test('countCoreChatMessagesBefore and findCoreChatCutIndex align on non-tool entries across ST 1.20.0+ multi-entry tool expansion', () => {
  const chat = [
    { name: 'Alice', is_user: false, is_system: false, mes: 'Greeting' },
    { name: 'System', is_user: false, is_system: true, mes: 'Hidden note' },
    { name: 'Player', is_user: true, is_system: false, mes: 'Turn 1' },
    {
      name: 'System',
      is_user: false,
      is_system: true,
      mes: 'Tool call batch',
      extra: { tool_invocations: [{ name: 'lookup' }, { name: 'weather' }, { name: 'calendar' }] },
    },
    { name: 'Alice', is_user: false, is_system: false, mes: 'Reply 1' },
    { name: 'Player', is_user: true, is_system: false, mes: 'Turn 2' },
    { name: 'Alice', is_user: false, is_system: false, mes: 'Target historical reply' },
    { name: 'Player', is_user: true, is_system: false, mes: 'Later user turn' },
  ];

  // Only regular non-system, non-tool messages before index 6: indices 0, 2, 4, 5 -> 4
  const keepCount = countCoreChatMessagesBefore(chat, 6);
  assert.equal(keepCount, 4);
  assert.equal(hasTrailingToolInvocationsBefore(chat, 6), false);

  // Bounds clamping & live chat immutability
  assert.equal(countCoreChatMessagesBefore(chat, 0), 0);
  assert.equal(countCoreChatMessagesBefore(chat, -3), 0);
  assert.equal(countCoreChatMessagesBefore(chat, 99), 6);
  assert.equal(chat.length, 8);

  // Simulate ST 1.20.0+: chat[3] expands into 3 separate coreChat entries carrying extra.tool_invocations
  const expandedCoreChat = [
    { mes: 'Greeting' },
    { mes: 'Turn 1' },
    { mes: 'tool #1', extra: { tool_invocations: [{ name: 'lookup' }] } },
    { mes: 'tool #2', extra: { tool_invocations: [{ name: 'weather' }] } },
    { mes: 'tool #3', extra: { tool_invocations: [{ name: 'calendar' }] } },
    { mes: 'Reply 1' },
    { mes: 'Turn 2' },
    { mes: 'Target historical reply' },
    { mes: 'Later user turn' },
  ];
  const cutIndex = findCoreChatCutIndex(expandedCoreChat, keepCount, {
    keepTrailingTools: hasTrailingToolInvocationsBefore(chat, 6),
  });
  assert.equal(cutIndex, 7);
  assert.deepEqual(
    expandedCoreChat.slice(0, cutIndex).map(m => m.mes),
    ['Greeting', 'Turn 1', 'tool #1', 'tool #2', 'tool #3', 'Reply 1', 'Turn 2'],
  );

  // Case where expanded tool entries appear RIGHT BEFORE the target floor (index 4: Reply 1)
  const keepBeforeReply1 = countCoreChatMessagesBefore(chat, 4);
  const trailingBeforeReply1 = hasTrailingToolInvocationsBefore(chat, 4);
  assert.equal(keepBeforeReply1, 2);
  assert.equal(trailingBeforeReply1, true);
  const cutAtReply1 = findCoreChatCutIndex(expandedCoreChat, keepBeforeReply1, {
    keepTrailingTools: trailingBeforeReply1,
  });
  assert.equal(cutAtReply1, 5);
  assert.deepEqual(
    expandedCoreChat.slice(0, cutAtReply1).map(m => m.mes),
    ['Greeting', 'Turn 1', 'tool #1', 'tool #2', 'tool #3'],
  );

  // Hidden target followed by orphan tool entry should NOT keep the orphan tool entry
  const orphanCoreChat = [
    { mes: 'Greeting' },
    { mes: 'Turn 1' },
    { mes: 'orphan tool after hidden target', extra: { tool_invocations: [{ name: 'late' }] } },
  ];
  assert.equal(findCoreChatCutIndex(orphanCoreChat, 2, { keepTrailingTools: false }), 2);
});

test('isSameActiveChatMessage guards against chat switches, character switches, and replaced chat arrays', () => {
  const msg = { name: 'Evelyn', is_user: false, mes: 'Target' };
  const chat = [{ name: 'Evelyn', mes: 'Greeting' }, { name: 'User', is_user: true, mes: 'Hi' }, msg];
  const snapshot = {
    chatId: 'chat_A',
    groupId: null,
    characterId: 2,
    chatRef: chat,
    mesId: 2,
    messageRef: msg,
  };

  const makeCtx = (overrides = {}) => ({
    chat,
    groupId: null,
    characterId: 2,
    getCurrentChatId: () => 'chat_A',
    ...overrides,
  });

  // Identical open 1-on-1 chat matches
  assert.equal(isSameActiveChatMessage(makeCtx(), snapshot), true);
  // Switched chat ID fails
  assert.equal(isSameActiveChatMessage(makeCtx({ getCurrentChatId: () => 'chat_B' }), snapshot), false);
  // Switched character in 1-on-1 chat fails
  assert.equal(isSameActiveChatMessage(makeCtx({ characterId: 5 }), snapshot), false);
  // Switched into group chat fails
  assert.equal(isSameActiveChatMessage(makeCtx({ groupId: 'grp_1' }), snapshot), false);
  // Chat reloaded into a new array reference fails
  assert.equal(isSameActiveChatMessage(makeCtx({ chat: [...chat] }), snapshot), false);
  // Target message slot replaced fails
  const replacedChat = chat;
  const orig = replacedChat[2];
  replacedChat[2] = { ...orig };
  assert.equal(isSameActiveChatMessage(makeCtx({ chat: replacedChat }), snapshot), false);
  replacedChat[2] = orig;

  // Group chat: SillyTavern's generateGroupWrapper temporarily changes characterId while generating;
  // isSameActiveChatMessage must remain true as long as chatId, groupId, chatRef, and messageRef match
  const groupSnapshot = {
    chatId: 'group_chat_1',
    groupId: 'grp_9',
    characterId: undefined,
    chatRef: chat,
    mesId: 2,
    messageRef: msg,
  };
  assert.equal(
    isSameActiveChatMessage(
      makeCtx({ getCurrentChatId: () => 'group_chat_1', groupId: 'grp_9', characterId: 1 }),
      groupSnapshot,
    ),
    true,
  );
  // Different group ID fails
  assert.equal(
    isSameActiveChatMessage(
      makeCtx({ getCurrentChatId: () => 'group_chat_1', groupId: 'grp_other', characterId: 1 }),
      groupSnapshot,
    ),
    false,
  );
});

test('resolveGroupMemberChIdForMessage identifies the exact group author by original_avatar, force_avatar, or name', () => {
  const characters = [
    { name: 'Alice', avatar: 'alice.png' },
    { name: 'Bob', avatar: 'bob.png' },
    { name: 'Bob', avatar: 'bob_alt.png' },
    { name: 'Clara', avatar: 'clara v2.png' },
  ];
  const groups = [
    { id: 'grp_1', members: ['alice.png', 'bob_alt.png', 'clara v2.png'] },
  ];

  // 1-on-1 chat (no groupId)
  assert.deepEqual(
    resolveGroupMemberChIdForMessage({ name: 'Alice' }, { groupId: null, groups, characters }),
    { inGroup: false, chId: -1, memberName: 'Alice' },
  );

  // Priority 1: exact original_avatar match
  assert.deepEqual(
    resolveGroupMemberChIdForMessage(
      { name: 'WrongName', original_avatar: 'bob_alt.png' },
      { groupId: 'grp_1', groups, characters },
    ),
    { inGroup: true, chId: 2, memberName: 'Bob' },
  );

  // Priority 2: URL-encoded force_avatar thumbnail query
  assert.deepEqual(
    resolveGroupMemberChIdForMessage(
      { name: 'Clara', force_avatar: '/thumbnail?type=avatar&file=clara%20v2.png' },
      { groupId: 'grp_1', groups, characters },
    ),
    { inGroup: true, chId: 3, memberName: 'Clara' },
  );

  // Priority 3: legacy name match prefers current group member (bob_alt.png at index 2 over non-member bob.png at index 1)
  assert.deepEqual(
    resolveGroupMemberChIdForMessage(
      { name: 'Bob' },
      { groupId: 'grp_1', groups, characters },
    ),
    { inGroup: true, chId: 2, memberName: 'Bob' },
  );

  // Missing / deleted character returns chId: -1
  assert.deepEqual(
    resolveGroupMemberChIdForMessage(
      { name: 'Ghost', original_avatar: 'deleted.png' },
      { groupId: 'grp_1', groups, characters },
    ),
    { inGroup: true, chId: -1, memberName: 'Ghost' },
  );
});

test('manifest.json uses an English display_name, registers generate_interceptor, and matches index.js version', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const indexSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const versionMatch = indexSrc.match(/const ECHOES_VERSION = '([^']+)'/);

  assert.equal(/[\u4e00-\u9fff]/.test(manifest.display_name), false, `manifest.display_name must be English: ${manifest.display_name}`);
  assert.equal(manifest.generate_interceptor, 'yantaiEchoesGenerateInterceptor');
  assert.ok(typeof manifest.loading_order === 'number' && manifest.loading_order < 10);
  assert.ok(versionMatch, 'index.js must declare ECHOES_VERSION');
  assert.equal(manifest.version, versionMatch[1]);
});

test('v1.3.5 getMessagePurgeableUnselectedSwipes & purgeChatUnselectedSwipes keep active, starred, noted, and floor #0 greetings intact', () => {
  const greetingMsg = {
    is_user: false,
    mes: 'Greeting 2',
    swipe_id: 1,
    swipes: ['Greeting 1', 'Greeting 2', 'Greeting 3'],
    swipe_info: [{}, {}, {}],
    extra: {},
  };
  const userMsg = {
    is_user: true,
    mes: 'Player input',
    swipe_id: 0,
    swipes: ['Player input', 'Alt input'],
    extra: {},
  };
  const aiFloor2 = {
    is_user: false,
    mes: 'Active canonical roll',
    swipe_id: 2,
    swipes: [
      'Plain unselected roll A',
      'Starred favorite roll',
      'Active canonical roll',
      'Noted roll',
      'Hidden plain roll B',
    ],
    swipe_info: [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }],
    extra: {},
  };
  setSwipeMeta(aiFloor2, 1, { starred: true });
  setSwipeMeta(aiFloor2, 3, { note: '甜线备选' });
  setSwipeMeta(aiFloor2, 4, { hidden: true });

  const aiFloor3AllProtected = {
    is_user: false,
    mes: 'Only active',
    swipe_id: 0,
    swipes: ['Only active', 'Starred alt'],
    swipe_info: [{ id: 0 }, { id: 1 }],
    extra: {},
  };
  setSwipeMeta(aiFloor3AllProtected, 1, { starred: true });

  const aiFloor4HiddenStory = {
    is_user: false,
    is_system: true,
    mes: 'Hidden story active',
    swipe_id: 1,
    swipes: ['Old forgotten roll 1', 'Hidden story active', 'Old forgotten roll 2'],
    swipe_info: [{ id: 0 }, { id: 1 }, { id: 2 }],
    extra: {},
  };

  // Single-floor planner check
  const plan2 = getMessagePurgeableUnselectedSwipes(aiFloor2);
  assert.deepEqual(plan2.purgeableIndices, [0, 4], 'only non-active, non-starred/noted swipes (visible or hidden) are targeted');
  assert.equal(plan2.skippedCanonicalCount, 1);
  assert.equal(plan2.skippedStarredCount, 2);
  assert.ok(plan2.reclaimBytes > 0);

  const plan3 = getMessagePurgeableUnselectedSwipes(aiFloor3AllProtected);
  assert.deepEqual(plan3.purgeableIndices, []);
  assert.equal(plan3.skippedStarredCount, 1);

  const chat = [greetingMsg, userMsg, aiFloor2, aiFloor3AllProtected, aiFloor4HiddenStory];
  const summary = summarizeChatUnselectedSwipes(chat);
  assert.equal(summary.floorCount, 2, 'only floors #2 and #4 have purgeable unselected swipes');
  assert.equal(summary.purgeableCount, 4, '2 from floor #2 + 2 from hidden story floor #4');
  assert.equal(summary.skippedStarredCount, 3, '2 on floor #2 + 1 on floor #3');
  assert.deepEqual(summary.floors.map(f => f.mesId), [2, 4]);

  const res = purgeChatUnselectedSwipes(chat);
  assert.equal(res.floorCount, 2);
  assert.equal(res.deletedCount, 4);
  assert.deepEqual(res.affectedMesIds, [2, 4]);
  assert.ok(res.reclaimBytes > 0);

  // Floor #0 alternate greetings and user messages are 100% untouched
  assert.deepEqual(greetingMsg.swipes, ['Greeting 1', 'Greeting 2', 'Greeting 3']);
  assert.equal(greetingMsg.swipe_id, 1);
  assert.deepEqual(userMsg.swipes, ['Player input', 'Alt input']);

  // Floor #2 keeps starred, active (with updated swipe_id = 1!), and noted swipes intact
  assert.deepEqual(aiFloor2.swipes, ['Starred favorite roll', 'Active canonical roll', 'Noted roll']);
  assert.equal(aiFloor2.swipe_id, 1);
  assert.equal(aiFloor2.mes, 'Active canonical roll');
  assert.equal(getSwipeMeta(aiFloor2, 0).starred, true);
  assert.equal(getSwipeMeta(aiFloor2, 2).note, '甜线备选');

  // Floor #3 untouched
  assert.deepEqual(aiFloor3AllProtected.swipes, ['Only active', 'Starred alt']);

  // Hidden story floor #4 keeps its active swipe cleanly
  assert.deepEqual(aiFloor4HiddenStory.swipes, ['Hidden story active']);
  assert.equal(aiFloor4HiddenStory.swipe_id, 0);

  // Idempotent re-scan after purge reports 0 purgeable swipes
  const after = summarizeChatUnselectedSwipes(chat);
  assert.equal(after.floorCount, 0);
  assert.equal(after.purgeableCount, 0);
  assert.equal(after.skippedStarredCount, 3);
});

test('v1.3.6 autoRetryMaxAttempts raises cap to 20 with custom input wiring', () => {
  assert.equal(AUTO_RETRY_MAX_ATTEMPTS_CAP, 20);
  assert.equal(normalizeSettings({ autoRetryMaxAttempts: 1 }).autoRetryMaxAttempts, 1);
  assert.equal(normalizeSettings({ autoRetryMaxAttempts: 10 }).autoRetryMaxAttempts, 10);
  assert.equal(normalizeSettings({ autoRetryMaxAttempts: 15 }).autoRetryMaxAttempts, 15);
  assert.equal(normalizeSettings({ autoRetryMaxAttempts: 20 }).autoRetryMaxAttempts, 20);
  assert.equal(normalizeSettings({ autoRetryMaxAttempts: 99 }).autoRetryMaxAttempts, 20);
  assert.equal(normalizeSettings({ autoRetryMaxAttempts: 0 }).autoRetryMaxAttempts, 1);
  assert.equal(normalizeSettings({ autoRetryMaxAttempts: -3 }).autoRetryMaxAttempts, 1);
  assert.equal(normalizeSettings({ autoRetryMaxAttempts: 'not-a-num' }).autoRetryMaxAttempts, DEFAULT_SETTINGS.autoRetryMaxAttempts);

  const indexSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  assert.ok(indexSrc.includes('const ATTEMPTS_PRESETS = [1, 2, 3, 5, 10];'), 'settings modal should expose 1/2/3/5/10 preset pills');
  assert.ok(indexSrc.includes('data-yte-number="autoRetryMaxAttempts"'), 'settings modal should render custom attempts numeric input');
});

test('v1.3.7 historical in-place preview avoids CHARACTER_MESSAGE_RENDERED overwrite & self-heals DOM', () => {
  const indexSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  assert.ok(
    indexSrc.includes("const TH_REQUEST_RENDER_MESSAGE_EVENT = 'TH_REQUEST_RENDER_MESSAGE';"),
    'should use JS-Slash-Runner DOM-only render event for non-TT previews',
  );
  assert.ok(
    indexSrc.includes('isTauriTavernManagedChatSurface()'),
    'should detect TauriTavern managed ChatSurface ownership before emitting preview render events',
  );
  assert.ok(
    indexSrc.includes('notifyMessageDomUpdated(mesId, { previewOnly: true });'),
    'in-place historical preview must pass previewOnly: true and never emit CHARACTER_MESSAGE_RENDERED',
  );
  assert.ok(
    indexSrc.includes("mesEl.getAttribute('data-yte-preview-swipe') !== String(activeSwipeId)"),
    'decorateMessageElement must self-heal preview DOM if external rerender overwrote .mes_text back to canonical',
  );
});



