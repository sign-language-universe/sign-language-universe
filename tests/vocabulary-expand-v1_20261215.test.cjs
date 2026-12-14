const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.join(__dirname, '../apps/web');
const source = fs.readFileSync(path.join(root, 'js/data.js'), 'utf8');

test('expanded vocabulary data keeps three levels, 32 planets and 1107 unique words', () => {
  const context = { console };
  vm.createContext(context);
  vm.runInContext(source, context);
  const summary = JSON.parse(vm.runInContext(`JSON.stringify({
    levels: Object.keys(VOCABULARY_DATA),
    planets: Object.values(VOCABULARY_DATA).reduce((sum, level) => sum + level.planets.length, 0),
    words: Object.values(VOCABULARY_DATA).flatMap(level => level.planets.flatMap(planet => planet.words)),
    challenges: CHALLENGE_WORDS.length
  })`, context));
  assert.deepEqual(summary.levels, ['level1', 'level2', 'level3']);
  assert.equal(summary.planets, 32);
  assert.equal(summary.words.length, 1107);
  assert.equal(summary.challenges, 1113);
  const ids = new Set(summary.words.map(word => word.id));
  const names = new Set(summary.words.map(word => word.word));
  assert.equal(ids.size, 1107);
  assert.equal(names.size, 1107);
  for (const word of summary.words) {
    assert.ok(word.id && word.word && word.definition && word.usage && word.category);
  }
  for (const original of ['你好', '谢谢', '爸爸', '月亮', '汽车', '朋友', '指示']) {
    assert.ok(names.has(original), `missing original word ${original}`);
  }
  assert.equal(source.includes('\uFFFD'), false);
});
