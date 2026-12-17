const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '../apps/web');

test('frontend loads anonymous visit analytics and skips local preview by default', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const source = fs.readFileSync(path.join(root, 'js/analytics.js'), 'utf8');
  assert.match(html, /<script src="js\/analytics\.js\?v=20261217-usage-v2"><\/script>/);
  assert.ok(source.includes('/api/analytics/visit'));
  assert.ok(source.includes('/api/analytics/event'));
  assert.ok(source.includes('panel_view'));
  assert.ok(source.includes('panel_duration'));
  assert.ok(source.includes('page_duration'));
  assert.ok(source.includes('slu_anon_visitor_v1'));
  assert.ok(source.includes('slu_session_id_v1'));
  assert.ok(source.includes('SLU_ANALYTICS_TRACK_LOCAL'));
  assert.equal(source.includes('document.cookie'), false);
  assert.equal(source.includes('navigator.geolocation'), false);
});
