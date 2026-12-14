const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.join(__dirname, '../apps/web');
const source = fs.readFileSync(path.join(root, 'js/interactive-learning.js'), 'utf8');
const navSource = source.slice(
  source.indexOf('  function normalizeIndex(index)'),
  source.indexOf('  function togglePlay()')
);

function navFixture(count = 4) {
  let renders = 0;
  const state = { contracts: Array.from({ length: count }, (_, i) => ({ index: i })), index: 0 };
  const context = { state, render() { renders += 1; } };
  vm.createContext(context);
  vm.runInContext(navSource, context);
  return { context, state, get renders() { return renders; } };
}

test('interactive lab previous/next wrap from first to last and last to first', () => {
  const f = navFixture(4);
  assert.equal(f.state.index, 0);
  vm.runInContext('previous()', f.context);
  assert.equal(f.state.index, 3);
  assert.equal(f.renders, 1);
  vm.runInContext('next()', f.context);
  assert.equal(f.state.index, 0);
  assert.equal(f.renders, 2);
  vm.runInContext('select(3)', f.context);
  vm.runInContext('next()', f.context);
  assert.equal(f.state.index, 0);
  assert.equal(f.renders, 4);
});

test('interactive lab select normalizes out-of-range and invalid indexes safely', () => {
  const f = navFixture(3);
  vm.runInContext('select(-1)', f.context);
  assert.equal(f.state.index, 2);
  vm.runInContext('select(3)', f.context);
  assert.equal(f.state.index, 0);
  vm.runInContext('select("1")', f.context);
  assert.equal(f.state.index, 1);
  vm.runInContext('select(NaN)', f.context);
  assert.equal(f.state.index, 0);
  const empty = navFixture(0);
  const before = empty.renders;
  vm.runInContext('select(2)', empty.context);
  assert.equal(empty.state.index, 0);
  assert.equal(empty.renders, before);
});

test('reference video fills and centers the small panel without cropping', () => {
  const css = fs.readFileSync(path.join(root, 'css/style.css'), 'utf8');
  const videoRule = css.match(/\.interactive-reference-video video \{[^}]+\}/);
  assert.ok(videoRule, 'video rule missing');
  assert.match(videoRule[0], /width:\s*100%/);
  assert.match(videoRule[0], /height:\s*auto/);
  assert.match(videoRule[0], /object-fit:\s*contain/);
  assert.match(videoRule[0], /margin:\s*10px auto 0/);
  const containerRule = css.match(/\.interactive-reference-video \{[^}]+\}/);
  assert.ok(containerRule, 'container rule missing');
  assert.match(containerRule[0], /display:\s*flex/);
  assert.match(containerRule[0], /align-items:\s*center/);
});
