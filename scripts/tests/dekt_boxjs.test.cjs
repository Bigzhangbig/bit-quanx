const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function readSettings(store) {
  const source = fs.readFileSync(path.join(__dirname, '../dekt_cookie.js'), 'utf8');
  const start = source.indexOf('function readBoxjsSettings()');
  const end = source.indexOf('// 仅同步 JSESSIONID', start);
  assert.ok(start >= 0 && end > start, 'locate BoxJS settings reader');
  const read = vm.runInNewContext(source.slice(start, end) + '\nreadBoxjsSettings', {
    $: { getdata: key => store[key] },
  });
  return { ...read() };
}

test('BoxJS backup preserves raw filters, explicit clearing, zero and disabled switches', () => {
  const settings = {
    bit_sc_blacklist: '2083,3002',
    bit_sc_blacklist_keywords: '测试，测试2',
    bit_sc_blacklist_body_keywords: '',
    bit_sc_blacklist_place_keywords: '校外',
    bit_sc_min_score: 0,
    bit_sc_pickup_mode: false,
    bit_sc_filter_grade: '["2025","2026"]',
    bit_sc_auto_blacklist_categories: '1,2',
  };
  assert.deepEqual(readSettings(settings), settings);
});

test('BoxJS backup omits unset keys, credentials, write commands and runtime state', () => {
  const excluded = [
    '@gist.token', 'bit_sc_token', 'bit_sc_github_token', 'bit_sc_user_id',
    'bit_sc_gist_id', 'bit_sc_gist_filename', 'bit_card_jsessionid',
    'bit_sc_unenroll_course_id', 'bit_sc_cancel_fallback_spent', 'bit_sc_last_signup',
    'bit_sc_signup_list', 'bit_sc_signup_retry', 'bit_sc_unverified', 'bit_sc_cache',
    'bit_sc_apply_hold_123_2083', 'bit_sc_runtime_sign_ids', 'bit_sc_future_setting',
  ];
  const store = Object.fromEntries(excluded.map(key => [key, 'private']));
  store.bit_sc_blacklist_keywords = null;
  assert.deepEqual(readSettings(store), {});
});
