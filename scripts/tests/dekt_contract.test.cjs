const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const monitor = fs.readFileSync(path.join(__dirname, '../dekt_monitor.js'), 'utf8');
const cancel = fs.readFileSync(path.join(__dirname, '../dekt_unenroll.js'), 'utf8');

function helpers(source, start, end, scope, exported) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, 'helper block located');
  return vm.runInNewContext(source.slice(a, b) + '\n' + exported, scope);
}
function mockMonitor(response) {
  let reads = 0;
  const writes = [];
  const autoSignup = helpers(monitor, 'async function getPersonalEnrollment', 'async function checkSignupList', {
    CONFIG: {applyUrl: 'https://fixture.invalid/apply', templateId: 'test', requestTimeoutMs: 50},
    console: {log() {}},
    async httpGet(url) {
      reads++;
      assert.ok(url.endsWith('/api/course/status?course_id=42'));
      if (response instanceof Error) throw response;
      return response;
    },
    async httpPost(options, limit, retries) {
      writes.push({body: JSON.parse(options.body), retries});
      return {code: 200};
    },
  }, 'autoSignup');
  return {autoSignup, writes, readCount: () => reads};
}

test('unknown, mismatched, malformed, and already enrolled never send POST', async () => {
  for (const response of [
    new Error('offline'),
    {code: 200, data: {course_id: '42', is_apply: true}},
    {code: 200, data: {course_id: '42', is_apply: 'false'}},
    {code: 200, data: {course_id: '42', sign_status: 2}},
    {code: 200, data: {course_id: '43', is_apply: false}},
    {code: 403, data: {course_id: '42', is_apply: false}},
  ]) {
    const fixture = mockMonitor(response);
    const result = await fixture.autoSignup(42, 'fixture', {});
    assert.equal(result.skipped, true);
    assert.equal(fixture.readCount(), 1);
    assert.equal(fixture.writes.length, 0);
  }
});

test('an explicitly unregistered course sends the existing action once', async () => {
  const fixture = mockMonitor({code: 200, data: {course_id: '42', is_apply: false}});
  assert.equal((await fixture.autoSignup(42, 'fixture', {})).success, true);
  assert.deepEqual(fixture.writes, [{body: {course_id: 42, template_id: 'test'}, retries: 0}]);
});

test('cancel only sends course_id and does not infer success from localized text', async () => {
  const writes = [];
  let body = '{"code":200}';
  const tryCancel = helpers(cancel, 'async function tryCancel', 'function httpPost', {
    HOST: 'https://fixture.invalid', CANCEL_PATH: '/cancelApply',
    tryParseJSON: JSON.parse,
    async httpPost(url, headers, payload) {
      writes.push(JSON.parse(payload));
      return {status: 200, body};
    },
  }, 'tryCancel');
  assert.equal((await tryCancel('42', {})).ok, true);
  assert.deepEqual(writes, [{course_id: 42}]);
  body = '{"code":400,"message":"未成功"}';
  assert.equal((await tryCancel('42', {})).ok, false);
});

test('scheduled signup uses the personal status and does not keep a burst path', async () => {
  const scheduled = fs.readFileSync(path.join(__dirname, '../dekt_signup.js'), 'utf8');
  assert.ok(!scheduled.includes('burstSignup'));
  let reply = {code: 200, data: {course_id: 42, is_apply: true}};
  let writes = 0;
  const signup = helpers(scheduled, 'async function getPersonalEnrollment', 'function httpGet', {
    CONFIG: {applyUrl: 'https://fixture.invalid/apply', templateId: 'test', requestTimeoutMs: 50},
    async httpGet() { return reply; },
    async httpPost(options, timeout, retries) {
      assert.equal(retries, 0);
      assert.equal(JSON.parse(options.body).course_id, 42);
      writes++;
      return {code: 200};
    },
  }, 'autoSignup');
  assert.equal((await signup(42, {})).alreadyEnrolled, true);
  reply.data.is_apply = null;
  assert.equal((await signup(42, {})).skipped, true);
  assert.equal(writes, 0);
  reply.data.is_apply = false;
  assert.equal((await signup(42, {})).success, true);
  assert.equal(writes, 1);
});

function loadMonitorFilters() {
  return helpers(monitor, 'function normalizeFilterList', 'function parseDurationMinutes', {}, 'matchesCourseFilters');
}

test('monitor filters treat captured empty-string arrays as unrestricted instead of crashing', () => {
  const matches = loadMonitorFilters();
  // 2026-12-15 抓包真实形态：college / grade / student_type 为字符串 "[]"
  const captured = {college: '[]', grade: '[]', student_type: '[]'};
  assert.equal(matches(captured, '特立书院', '2026级', '本科生'), true);
});

test('monitor filters match real arrays, JSON-encoded arrays, and nullish limits', () => {
  const matches = loadMonitorFilters();
  assert.equal(matches({college: ['特立书院'], grade: [2026], student_type: ['本科生']}, '特立', '2026级', '本科生'), true);
  assert.equal(matches({college: ['特立书院'], grade: [2026], student_type: ['本科生']}, '中关村', '不限', '不限'), false);
  assert.equal(matches({college: '[]', grade: [2026], student_type: ['本科生']}, '不限', '2025级', '不限'), false);
  assert.equal(matches({college: '["特立书院"]', grade: '["2026"]', student_type: '["本科生"]'}, '特立书院', '2026级', '本科生'), true);
  assert.equal(matches({college: null, grade: undefined, student_type: ''}, '特立书院', '2026级', '本科生'), true);
});
