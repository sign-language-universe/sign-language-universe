const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.join(__dirname, '../apps/web');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'assets/content/reference_media_manifest.json'), 'utf8'));
const contracts = JSON.parse(fs.readFileSync(path.join(root, 'assets/content/interactive_learning_contracts.json'), 'utf8')).contracts;
const expected = [
  [2, '唱歌'], [3, '超市'], [4, '船（轮船）'], [5, '公交车'], [6, '虎'], [7, '花'], [9, '烤串'],
  [11, '牛奶'], [12, '朋友'], [13, '汽车（一）'], [14, '汽车（二）'], [15, '人们（人民）'],
  [16, '森林'], [17, '跳'], [18, '香蕉'], [19, '勇敢'], [20, '月亮'], [21, '指示']
];
const expectedIndexes = expected.map(([index]) => index);
const keepOnlineIndexes = new Set([3, 5]);
const h3WithOverlayIndexes = new Map([
  [2, 'assets/content/reference-videos/word-02-singing-avatar-semantic-overlay.mp4'],
  [4, 'assets/content/reference-videos/word-04-boat-avatar-semantic-overlay.mp4'],
  [7, 'assets/content/reference-videos/word-07-flower-avatar-semantic-overlay.mp4'],
  [9, 'assets/content/reference-videos/word-09-barbecue-skewer-avatar-semantic-overlay.mp4'],
  [12, 'assets/content/reference-videos/word-12-friend-avatar-semantic-overlay.mp4'],
  [13, 'assets/content/reference-videos/word-13-car-one-avatar-semantic-overlay.mp4'],
  [15, 'assets/content/reference-videos/word-15-people-avatar-semantic-overlay.mp4'],
  [16, 'assets/content/reference-videos/word-16-forest-avatar-semantic-overlay.mp4'],
  [17, 'assets/content/reference-videos/word-17-jump-avatar-semantic-overlay.mp4'],
  [18, 'assets/content/reference-videos/word-18-banana-avatar-semantic-overlay.mp4'],
  [19, 'assets/content/reference-videos/word-19-brave-avatar-semantic-overlay.mp4'],
  [20, 'assets/content/reference-videos/word-20-moon-avatar-semantic-overlay.mp4'],
  [21, 'assets/content/reference-videos/word-21-direct-point-avatar-semantic-overlay.mp4']
]);

test('release manifest publishes the 18 re-reviewed words and keeps 2 old online words', async () => {
  assert.deepEqual(manifest.entries.map(entry => entry.word_index), expectedIndexes);
  for (const [index, zh] of expected) {
    const entry = manifest.entries.find(item => item.word_index === index);
    assert.equal(entry.word_zh, zh);
    assert.equal(entry.review_status, 'manually_approved');
    assert.equal(entry.public_release, true);
    if (keepOnlineIndexes.has(index)) {
      assert.ok(!entry.path.includes('-h3-960'), `word ${index} must keep the existing online video`);
    } else if (h3WithOverlayIndexes.has(index)) {
      assert.ok(entry.path.includes('-h3-960'));
      assert.equal(entry.semantic_overlay_status, 'manually_approved');
      assert.equal(entry.semantic_overlay_path, h3WithOverlayIndexes.get(index));
      assert.ok(fs.existsSync(path.join(root, entry.semantic_overlay_path)), `${entry.semantic_overlay_path} missing`);
    } else {
      assert.equal(entry.semantic_overlay_path, '');
      assert.equal(entry.semantic_overlay_status, 'none');
    }
    const file = path.join(root, entry.path);
    assert.ok(fs.existsSync(file), `${entry.path} missing`);
    assert.ok(fs.statSync(file).size > 1000, `${entry.path} empty`);
  }
  const context = { window: {}, fetch: async () => ({ ok: true, json: async () => manifest }) };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'js/reference-media.js'), 'utf8'), context);
  await context.window.SLUReferenceMedia.ready;
  for (const [index, zh] of expected) {
    assert.ok(context.window.SLUReferenceMedia.getByIndex(index));
    assert.ok(context.window.SLUReferenceMedia.getByWord(zh));
  }
  assert.ok(context.window.SLUReferenceMedia.getByIndex(3));
  assert.ok(context.window.SLUReferenceMedia.getByWord('超市'));
  assert.equal(context.window.SLUReferenceMedia.getByWord('鸡蛋'), null);
});

test('interactive lab exposes the 18 approved words with media (old online frozen + new words)', () => {
  const media = Object.fromEntries(manifest.entries.filter(entry => entry.path).map(entry => [String(entry.word_index), entry]));
  const displayed = contracts.filter(item => Boolean(media[String(item.index)]));
  assert.deepEqual(displayed.map(item => item.index), expectedIndexes);
  assert.ok(displayed.some(item => item.index === 17 && item.zh === '跳'));
  assert.ok(displayed.some(item => item.index === 3 && item.zh === '超市'));
  assert.equal(displayed.some(item => item.zh === '鸡蛋'), false);
  assert.ok(displayed.some(item => item.index === 11 && item.zh === '牛奶'));
});

test('challenge mode resolves an approved video for every handed-off word', () => {
  const context = { console };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, 'js/data.js'), 'utf8'), context);
  const challengeWords = vm.runInContext('CHALLENGE_WORDS.map(item => item.word)', context);
  const byWord = Object.fromEntries(manifest.entries.map(entry => [entry.word_zh, entry]));
  for (const [, zh] of expected) {
    assert.ok(challengeWords.includes(zh), `${zh} missing from challenge words`);
    assert.ok(byWord[zh].path, `${zh} missing challenge reference video`);
  }
});
