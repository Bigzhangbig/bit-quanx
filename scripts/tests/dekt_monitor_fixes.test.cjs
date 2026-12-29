const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const monitor = fs.readFileSync(path.join(__dirname, '../dekt_monitor.js'), 'utf8');

function helpers(source, start, end, scope, exported) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `helper block located: ${start}`);
  return vm.runInNewContext(source.slice(a, b) + '\n' + exported, scope);
}

const FIXED_NOW = new Date('2026-12-15T12:00:00+08:00').getTime();

function createFakeDate(nowMs) {
  return class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [nowMs]));
    }
    static now() { return nowMs; }
  };
}

// 可变时钟：供预算/看门狗类测试推进 Date.now()
function createMutableClock(startMs) {
  let now = startMs;
  class Clock extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() { return now; }
  }
  return { DateClass: Clock, now: () => now, advance: (ms) => { now += ms; } };
}

function loadBlacklistMatcher(httpGet) {
  return helpers(
    monitor,
    'function stripHtmlToText',
    'function parseDurationMinutes',
    { httpGet, console: { log() {} } },
    '({ stripHtmlToText, collectCourseTextFields, findKeywordInFields, matchCourseBlacklist, isCourseApproved, parseCourseTimeMs })',
  );
}

async function runCheckCourses({ store = {}, httpGet, nowMs = FIXED_NOW, config = {}, clock = null, autoSignupImpl = null } = {}) {
  const fullStore = { bit_sc_token: 'fixture', bit_sc_signup_list: '[]', ...store };
  const notices = [];
  const signedUp = [];
  const logs = [];
  const blacklistAdded = [];
  const setTimeoutCalls = [];
  const CONFIG = {
    tokenKey: 'bit_sc_token', cacheKey: 'bit_sc_cache', debugKey: 'bit_sc_debug',
    pickupKey: 'bit_sc_pickup_mode', notifyNoUpdateKey: 'bit_sc_notify_no_update',
    delayKey: 'bit_sc_random_delay', signupListKey: 'bit_sc_signup_list',
    minScoreKey: 'bit_sc_min_score', lastSignupKey: 'bit_sc_last_signup',
    filterCollegeKey: 'bit_sc_filter_college', filterGradeKey: 'bit_sc_filter_grade',
    filterTypeKey: 'bit_sc_filter_type', filterAutoBlacklistCategoriesKey: 'bit_sc_auto_blacklist_categories',
    blacklistKey: 'bit_sc_blacklist', blacklistKeywordsKey: 'bit_sc_blacklist_keywords',
    blacklistBodyKeywordsKey: 'bit_sc_blacklist_body_keywords',
    blacklistPlaceKeywordsKey: 'bit_sc_blacklist_place_keywords',
    unverifiedKey: 'bit_sc_unverified',
    categories: [{ id: 1, name: '理想信念' }], statusMap: { 1: '未开始', 2: '进行中' },
    requestTimeoutMs: 50, scriptMaxRuntimeMs: 90 * 1000,
    ...config,
  };
  const scope = {
    CONFIG,
    Date: clock ? clock.DateClass : createFakeDate(nowMs),
    console: { log: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) },
    setTimeout: (fn, ms) => { setTimeoutCalls.push(ms); if (clock) clock.advance(ms || 0); fn(); return 0; },
    $: {
      getdata: (key) => fullStore[key],
      setdata: (val, key) => { fullStore[key] = val; },
      msg: (...args) => notices.push(args.join(' ')),
      done() {},
    },
    getWechatJumpLink: async () => 'weixin://',
    getUserIdFromApi: async () => '123',
    checkSignupList: async () => {},
    autoSignup: autoSignupImpl
      ? async (id, ...rest) => autoSignupImpl(id, signedUp, ...rest)
      : async (id) => { signedUp.push(id); return { success: true, message: '报名成功' }; },
    getDurationIfTime: () => null,
    finishOnce() {},
    httpGet: httpGet || (async () => ({ code: 200, data: { total: 0, items: [] } })),
  };
  const persistId = vm.runInNewContext('(' + monitor.slice(monitor.indexOf('function addToBlacklist'), monitor.indexOf('// --- Env Polyfill ---')) + ')', scope);
  scope.addToBlacklist = id => { blacklistAdded.push(id); return persistId(id); };
  const fnStart = monitor.indexOf('function readSignupQueue');
  const fnEnd = monitor.indexOf('function parseDurationMinutes', fnStart);
  const mainStart = monitor.indexOf('async function checkCourses');
  const mainEnd = monitor.indexOf('// 接口只读；确认不到状态时不提交报名。', mainStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart && mainStart >= 0 && mainEnd > mainStart);
  vm.runInNewContext(
    monitor.slice(fnStart, fnEnd) + '\n' + monitor.slice(mainStart, mainEnd) + '\nthis.checkCourses = checkCourses;',
    scope,
  );
  await scope.checkCourses();
  return { store: fullStore, notices, signedUp, logs, blacklistAdded, setTimeoutCalls };
}

function listHttpGetByStatus({ upcoming = [], ongoing = [], totalFor } = {}) {
  return async (url) => {
    if (url.includes('/api/course/info/')) {
      const id = Number(url.split('/').pop());
      return { code: 200, data: { id, title: '详情标题', body: '<p>正常内容</p>', time_place: '某地点', approval_status: 1 } };
    }
    const u = new URL(url);
    const status = Number(u.searchParams.get('sign_status'));
    const items = status === 1 ? upcoming : ongoing;
    const total = totalFor ? totalFor(status) : items.length;
    return { code: 200, data: { total, items } };
  };
}

test('pagination fetches all pages by total (limit=20, total=25)', async () => {
  const requested = [];
  const all = Array.from({ length: 25 }, (_, i) => {
    const id = 3001 + i;
    return {
      id, title: `课程${id}`, sign_start_time: '2026-10-20 12:00:00',
      college: '[]', grade: '[]', student_type: '[]',
    };
  });
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":3000}' },
    httpGet: async (url) => {
      if (!url.includes('/api/course/list?')) throw new Error(`unexpected url ${url}`);
      const u = new URL(url);
      const rec = {
        page: Number(u.searchParams.get('page')),
        limit: Number(u.searchParams.get('limit')),
        status: Number(u.searchParams.get('sign_status')),
      };
      requested.push(rec);
      if (rec.status === 1) return { code: 200, data: { total: 0, items: [] } };
      return { code: 200, data: { total: 25, items: all.slice((rec.page - 1) * rec.limit, rec.page * rec.limit) } };
    },
  });
  assert.ok(requested.every((r) => r.limit === 20), `limits were ${JSON.stringify(requested)}`);
  assert.deepEqual(requested.filter((r) => r.status === 2).map((r) => r.page), [1, 2]);
  const notice = result.notices.join('\n');
  assert.match(notice, /课程3001/);
  assert.match(notice, /课程3020/);
  assert.match(notice, /课程3025/);
  // 缓存按 (栏目,状态) 存水位：status=2 推进到 3025，status=1 保持旧水位 3000
  assert.deepEqual(JSON.parse(result.store.bit_sc_cache), { 1: { 1: 3000, 2: 3025 } });
  assert.deepEqual(result.signedUp, []);
});

test('invalid or non-object cache JSON falls back to empty cache and continues', async () => {
  for (const badCache of ['{not-json', '123', 'null', '[]']) {
    const result = await runCheckCourses({
      store: { bit_sc_cache: badCache },
      httpGet: listHttpGetByStatus({
        ongoing: [{
          id: 4001, title: '坏缓存后新课', sign_start_time: '2026-10-20 12:00:00',
          college: '[]', grade: '[]', student_type: '[]',
        }],
      }),
    });
    assert.match(result.notices.join('\n'), /坏缓存后新课/, `cache=${badCache}`);
    assert.deepEqual(JSON.parse(result.store.bit_sc_cache), { 1: { 1: 0, 2: 4001 } }, `cache=${badCache}`);
  }
});

test('rows with missing id are skipped without breaking the rest of the page', async () => {
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":4000}' },
    httpGet: listHttpGetByStatus({
      ongoing: [
        null,
        { title: '无ID行' },
        { id: null, title: '空ID行' },
        {
          id: 5002, title: '正常跟随行', sign_start_time: '2026-10-20 12:00:00',
          college: '[]', grade: '[]', student_type: '[]',
        },
      ],
    }),
  });
  assert.match(result.notices.join('\n'), /正常跟随行/);
  assert.deepEqual(JSON.parse(result.store.bit_sc_cache), { 1: { 1: 4000, 2: 5002 } });
});

test('surplus=null falls back to max - course_apply_count for pickup', async () => {
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":3000}', bit_sc_pickup_mode: 'true' },
    httpGet: listHttpGetByStatus({
      ongoing: [{
        id: 6001, title: '捡漏活动', max: 10, course_apply_count: 8, surplus: null,
        sign_start_time: '2026-10-20 12:00:00', college: '[]', grade: '[]', student_type: '[]',
      }],
    }),
  });
  assert.deepEqual(result.signedUp, [6001]);
});

test('legacy is_sign field no longer blocks signup (personal-status precheck owns that)', async () => {
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":3000}', bit_sc_pickup_mode: 'true' },
    httpGet: listHttpGetByStatus({
      ongoing: [{
        id: 6002, title: '捡漏新字段活动', surplus: 3, is_sign: true,
        sign_start_time: '2026-10-20 12:00:00', college: '[]', grade: '[]', student_type: '[]',
      }],
    }),
  });
  assert.deepEqual(result.signedUp, [6002]);
});

test('summary-only embedded field still fetches detail and hits body keyword', async () => {
  const urls = [];
  const { matchCourseBlacklist } = loadBlacklistMatcher(async (url) => {
    urls.push(url);
    return { code: 200, data: { id: 7001, title: '普通标题', body: '<p>欢迎参加研讨会</p>' } };
  });
  const headers = { Authorization: 'Bearer fixture' };
  const hit = await matchCourseBlacklist(
    { id: 7001, title: '普通标题', summary: '只有摘要的简短介绍' },
    [], ['研讨会'], [], headers, new Map(),
  );
  assert.deepEqual({ ...hit }, { keyword: '研讨会', field: 'body', scope: 'body' });
  assert.deepEqual(urls, ['https://qcbldekt.bit.edu.cn/api/course/info/7001']);

  // A real local body with no hit keeps the no-extra-request optimization.
  let calls = 0;
  const second = loadBlacklistMatcher(async () => {
    calls++;
    return { code: 200, data: { id: 7009, body: '<p>研讨会</p>' } };
  });
  const miss = await second.matchCourseBlacklist(
    { id: 7009, title: '普通标题', body: '<p>正常内容</p>' },
    [], ['研讨会'], [], headers, new Map(),
  );
  assert.equal(miss, null);
  assert.equal(calls, 0);
});

test('detail title is re-checked against the title blacklist', async () => {
  const { matchCourseBlacklist } = loadBlacklistMatcher(async () => ({
    code: 200,
    data: { id: 7002, title: '新标题活动奖励', body: '<p>正常内容</p>' },
  }));
  const hit = await matchCourseBlacklist(
    { id: 7002, title: '旧标题' },
    ['活动奖励'], ['研讨会'], [], { Authorization: 'Bearer fixture' }, new Map(),
  );
  assert.deepEqual({ ...hit }, { keyword: '活动奖励', field: 'title', scope: 'title' });
});

test('detail approval is re-checked when the list row lacks approval fields', async () => {
  let detail = { id: 7003, approval_status: 0, body: '<p>正常内容</p>' };
  const { matchCourseBlacklist } = loadBlacklistMatcher(async () => ({ code: 200, data: detail }));
  const headers = { Authorization: 'Bearer fixture' };
  const hit = await matchCourseBlacklist(
    { id: 7003, title: '普通标题' },
    [], ['研讨会'], [], headers, new Map(),
  );
  assert.deepEqual({ ...hit }, { keyword: '未审核', field: 'approval_status', scope: 'approval' });

  // Fail-open when neither the row nor the detail carries approval fields.
  detail = { id: 7003, body: '<p>正常内容</p>' };
  const miss = await matchCourseBlacklist(
    { id: 7003, title: '普通标题' },
    [], ['研讨会'], [], headers, new Map(),
  );
  assert.equal(miss, null);
});

test('whitespace-stripped fallback catches keywords split across paragraphs', async () => {
  const { findKeywordInFields, matchCourseBlacklist } = loadBlacklistMatcher(async () => ({
    code: 200, data: { id: 7100, body: '' },
  }));
  assert.deepEqual(
    { ...findKeywordInFields([{ field: 'body', text: '研\n讨 会' }], ['研讨会']) },
    { keyword: '研讨会', field: 'body' },
  );
  const hit = await matchCourseBlacklist(
    { id: 7100, title: '普通标题', body: '<p>研</p><p>讨会</p>' },
    [], ['研讨会'], [], { Authorization: 'Bearer fixture' }, new Map(),
  );
  assert.deepEqual({ ...hit }, { keyword: '研讨会', field: 'body', scope: 'body' });
});

test('parseCourseTimeMs treats bare times as UTC+8, respects existing offsets, converts second timestamps', () => {
  const { parseCourseTimeMs } = loadBlacklistMatcher(async () => ({ code: 200, data: {} }));
  assert.equal(parseCourseTimeMs('2026-12-15 11:00'), Date.parse('2026-12-15T11:00:00+08:00'));
  assert.equal(parseCourseTimeMs('2026-12-15 20:49'), Date.parse('2026-12-15T20:49:00+08:00'));
  assert.equal(parseCourseTimeMs('2026-12-15'), Date.parse('2026-12-15T00:00:00+08:00'));
  assert.equal(parseCourseTimeMs('2026-12-15T11:00:00+08:00'), Date.parse('2026-12-15T11:00:00+08:00'));
  assert.equal(parseCourseTimeMs('2026-12-15T03:00:00Z'), Date.parse('2026-12-15T11:00:00+08:00'));
  const ms = Date.parse('2026-12-15T11:00:00+08:00');
  const sec = Math.floor(ms / 1000);
  assert.equal(parseCourseTimeMs(sec), ms);
  assert.equal(parseCourseTimeMs(ms), ms);
  assert.equal(parseCourseTimeMs(''), null);
  assert.equal(parseCourseTimeMs(undefined), null);
  assert.equal(parseCourseTimeMs('not-a-date'), null);
});

function loadHttpRequestWithRetry($mock) {
  return helpers(monitor, 'function httpGet', '// 接口的 college', {
    CONFIG: { requestTimeoutMs: 50, requestRetries: 1 },
    console: { log() {} },
    setTimeout: (fn) => { fn(); return 0; },
    $: $mock,
  }, 'httpRequestWithRetry');
}

test('non-2xx rejects with status and body; 401 is not retried', async () => {
  let calls401 = 0;
  const http401 = loadHttpRequestWithRetry({
    get(req, cb) {
      calls401++;
      cb(null, { statusCode: 401 }, JSON.stringify({ code: 401, message: 'Unauthenticated.' }));
    },
    post(req, cb) { cb(null, { statusCode: 401 }, '{}'); },
  });
  await assert.rejects(
    http401('GET', { url: 'https://fixture.invalid/x', headers: {} }, 50, 3),
    (err) => {
      assert.equal(err.status, 401);
      // body 是 vm realm 内 JSON.parse 的对象，用字段断言避免跨 realm 原型导致的深比较失败
      assert.equal(err.body.code, 401);
      assert.equal(err.body.message, 'Unauthenticated.');
      assert.equal(err.message, 'HTTP 401');
      return true;
    },
  );
  assert.equal(calls401, 1);

  const http500 = loadHttpRequestWithRetry({
    get(req, cb) { cb(null, { statusCode: 500 }, 'server boom'); },
    post(req, cb) { cb(null, { statusCode: 500 }, 'server boom'); },
  });
  await assert.rejects(
    http500('GET', { url: 'https://fixture.invalid/x', headers: {} }, 50, 0),
    (err) => {
      assert.equal(err.status, 500);
      assert.equal(err.body, 'server boom');
      return true;
    },
  );
});

test('token expiry mid-run saves advanced cache and sends accumulated notice first', async () => {
  const err401 = new Error('HTTP 401');
  err401.status = 401;
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":8000}', bit_sc_pickup_mode: 'true' },
    httpGet: async (url) => {
      const status = Number(new URL(url).searchParams.get('sign_status'));
      if (status === 2) throw err401;
      return {
        code: 200,
        data: {
          total: 1,
          items: [{
            id: 9001, title: 'Token失效前新课', sign_start_time: '2026-12-21 10:00:00',
            college: '[]', grade: '[]', student_type: '[]',
          }],
        },
      };
    },
  });
  // status=1 已完整拉取并推进到 9001；status=2 遇 401 中断，水位保持旧值 8000
  assert.deepEqual(JSON.parse(result.store.bit_sc_cache), { 1: { 1: 9001, 2: 8000 } });
  const joined = result.notices.join('\n');
  assert.match(joined, /Token失效前新课/);
  assert.match(joined, /Token 已失效/);
  const newIdx = result.notices.findIndex((n) => n.includes('Token失效前新课'));
  const tokenIdx = result.notices.findIndex((n) => n.includes('Token 已失效'));
  assert.ok(newIdx >= 0 && tokenIdx > newIdx, `notice order: ${JSON.stringify(result.notices)}`);
});

test('checkSignupList tolerates numeric/missing times, blacklists and records last signup on success', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_signup_list: JSON.stringify([
      { user_id: '123', id: 8001, title: '数值时间', time: 4102444800000 },
      { user_id: '123', id: 8002, title: '缺失时间' },
      { user_id: '123', id: 8003, title: '到时报名', time: '2020-01-01 00:00:00' },
    ]),
    bit_sc_last_signup: '',
    bit_sc_blacklist: '',
  };
  const blacklistAdded = [];
  const signed = [];
  const scope = {
    CONFIG: {
      tokenKey: 'bit_sc_token',
      signupListKey: 'bit_sc_signup_list',
      lastSignupKey: 'bit_sc_last_signup',
      blacklistKey: 'bit_sc_blacklist',
    },
    Date: createFakeDate(FIXED_NOW),
    console: { log() {} },
    $: {
      getdata: (k) => store[k],
      setdata: (v, k) => { store[k] = v; },
      msg() {},
    },
    shouldSkipBlacklistedSignup: async () => null,
    autoSignup: async (id) => { signed.push(id); return { success: true, message: '报名成功' }; },
    getDurationByIdIfTime: async () => null,
    addToBlacklist: (id) => { blacklistAdded.push(id); return 'ok'; },
  };
  const guards = monitor.slice(monitor.indexOf('function readSignupQueue'), monitor.indexOf('function normalizeFilterList'));
  vm.runInNewContext(guards, scope);
  const checkSignupList = helpers(
    monitor, 'async function checkSignupList', 'function httpGet', scope, 'checkSignupList',
  );
  await checkSignupList('fixture', {}, '123');
  assert.deepEqual(signed, [8003]);
  assert.deepEqual(blacklistAdded, [8003]);
  const remaining = JSON.parse(store.bit_sc_signup_list);
  assert.deepEqual(remaining.map((i) => i.id), [8001, 8002]);
  const last = JSON.parse(store.bit_sc_last_signup);
  assert.equal(last.id, 8003);
  assert.equal(last.user_id, '123');
});

function loadEnv(fetchImpl) {
  const start = monitor.indexOf('function Env(t, e)');
  assert.ok(start >= 0, 'Env polyfill located');
  const scope = {
    $task: { fetch: fetchImpl },
    $prefs: { valueForKey: () => '', setValueForKey: () => true },
    console: { log() {} },
  };
  vm.runInNewContext(monitor.slice(start) + '\nthis.Env = Env;', scope);
  return scope.Env;
}

async function callEnv(env, method) {
  return Promise.race([
    new Promise((resolve) => {
      env[method]({ url: 'https://fixture.invalid/x' }, (err, resp, data) => resolve({ err, resp, data }));
    }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Env callback was not invoked')), 150)),
  ]);
}

test('Env get/post callbacks surface task rejection reasons safely', async () => {
  const swallow = () => {};
  process.on('unhandledRejection', swallow);
  try {
    let EnvClass = loadEnv(() => Promise.reject({ error: 'network down' }));
    let result = await callEnv(new EnvClass('fixture'), 'get');
    assert.equal(result.err, 'network down');

    EnvClass = loadEnv(() => Promise.reject('plain string failure'));
    result = await callEnv(new EnvClass('fixture'), 'get');
    assert.equal(result.err, 'plain string failure');

    EnvClass = loadEnv(() => Promise.reject(undefined));
    result = await callEnv(new EnvClass('fixture'), 'post');
    assert.equal(result.err, 'UndefinedError');
  } finally {
    process.removeListener('unhandledRejection', swallow);
  }
});

// ============ 独立审查确认问题回归测试（S1/S2/S4/S5 + 建议级） ============

function courseRow(id, extra = {}) {
  return {
    id, title: `活动${id}`, sign_start_time: '2026-12-15 11:00',
    college: '[]', grade: '[]', student_type: '[]', ...extra,
  };
}

function loadAutoSignupUnit({ httpGet, httpPost }) {
  return helpers(monitor, 'async function getPersonalEnrollment', 'async function checkSignupList', {
    CONFIG: { applyUrl: 'https://fixture.invalid/apply', templateId: 'test', requestTimeoutMs: 50 },
    console: { log() {} },
    httpGet, httpPost,
  }, 'autoSignup');
}

const NOT_ENROLLED = { code: 200, data: { course_id: '42', is_apply: false } };

function httpError(status, body) {
  const e = new Error(`HTTP ${status}`);
  e.status = status;
  if (body !== undefined) e.body = body;
  return e;
}

test('transient detail failure defers notification and water; next round verifies and fresh-signups within 24h', async () => {
  const store0 = {
    bit_sc_cache: '{"1":3000}',
    bit_sc_pickup_mode: 'true',
    bit_sc_blacklist_body_keywords: '研讨会',
  };
  const row = courseRow(7001, { title: '待核实活动' });
  const makeHttp = (infoImpl) => async (url) => {
    if (url.includes('/api/course/list?')) {
      const status = Number(new URL(url).searchParams.get('sign_status'));
      return { code: 200, data: { total: status === 2 ? 1 : 0, items: status === 2 ? [row] : [] } };
    }
    return infoImpl();
  };
  const round1 = await runCheckCourses({
    store: store0,
    httpGet: makeHttp(() => { throw new Error('detail timeout'); }),
  });
  assert.deepEqual(round1.signedUp, [], 'transient detail failure must not signup');
  assert.doesNotMatch(round1.notices.join('\n'), /🆕 发现新课程[\s\S]*待核实活动/, 'must not be notified as a new course');
  assert.match(round1.notices.join('\n'), /详情待核实/, 'visible notice required');
  const cache1 = JSON.parse(round1.store.bit_sc_cache);
  assert.ok(cache1['1'][2] < 7001, `water must not pass unverified id: ${JSON.stringify(cache1)}`);
  const unv1 = JSON.parse(round1.store.bit_sc_unverified || '{}');
  assert.ok((unv1.p || []).some((e) => Number(e.id) === 7001), 'pending entry persisted');

  const round2 = await runCheckCourses({
    store: round1.store,
    httpGet: makeHttp(() => ({ code: 200, data: { id: 7001, title: '待核实活动', body: '<p>正常内容</p>' } })),
  });
  assert.match(round2.notices.join('\n'), /待核实活动/, 'verified course is notified next round');
  assert.deepEqual(round2.signedUp, [7001], '24h fresh-signup rule applies after verification');
  assert.deepEqual(JSON.parse(round2.store.bit_sc_cache), { 1: { 1: 3000, 2: 7001 } });
  const unv2 = JSON.parse(round2.store.bit_sc_unverified || '{}');
  assert.ok(!(unv2.p || []).some((e) => Number(e.id) === 7001), 'pending entry cleared after verification');
});

test('detail record-not-found advances water, notifies unverifiable, and does not livelock', async () => {
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":3000}', bit_sc_blacklist_body_keywords: '研讨会' },
    httpGet: async (url) => {
      if (url.includes('/api/course/list?')) {
        const status = Number(new URL(url).searchParams.get('sign_status'));
        return { code: 200, data: { total: status === 2 ? 1 : 0, items: status === 2 ? [courseRow(7002, { title: '已删除活动' })] : [] } };
      }
      return { code: -1, message: '记录不存在' };
    },
  });
  assert.deepEqual(result.signedUp, []);
  assert.match(result.notices.join('\n'), /无法核实/);
  assert.deepEqual(JSON.parse(result.store.bit_sc_cache), { 1: { 1: 3000, 2: 7002 } });
  const unv = JSON.parse(result.store.bit_sc_unverified || '{}');
  assert.ok(!(unv.p || []).some((e) => Number(e.id) === 7002), 'structural failure is not kept pending');
});

test('second page HTTP 500 keeps that status water; recovered next round still treats page-2 rows as new', async () => {
  const page1 = Array.from({ length: 20 }, (_, i) => courseRow(8001 + i, { title: `第一页活动${8001 + i}` }));
  const page2Rows = Array.from({ length: 5 }, (_, i) => courseRow(8021 + i, { title: `第二页活动${8021 + i}` }));
  const makeHttp = (failPage2) => async (url) => {
    if (url.includes('/api/course/info/')) {
      const id = Number(url.split('/').pop());
      return { code: 200, data: { id, title: '详情标题', body: '<p>正常内容</p>', approval_status: 1 } };
    }
    if (!url.includes('/api/course/list?')) throw new Error(`unexpected ${url}`);
    const u = new URL(url);
    const status = Number(u.searchParams.get('sign_status'));
    const page = Number(u.searchParams.get('page'));
    if (status === 1) return { code: 200, data: { total: 0, items: [] } };
    if (page === 2 && failPage2) throw httpError(500, 'server boom');
    return { code: 200, data: { total: 25, items: page === 1 ? page1 : page2Rows } };
  };
  const round1 = await runCheckCourses({
    store: { bit_sc_cache: '{"1":8000}' },
    httpGet: makeHttp(true),
  });
  assert.deepEqual(JSON.parse(round1.store.bit_sc_cache), { 1: { 1: 8000, 2: 8000 } }, 'incomplete paging must not advance status water');
  assert.match(round1.notices.join('\n'), /分页未拉全/, 'incomplete paging must be visibly notified');

  const round2 = await runCheckCourses({ store: round1.store, httpGet: makeHttp(false) });
  assert.match(round2.notices.join('\n'), /第二页活动8025/, 'page-2 rows still new after recovery');
  assert.doesNotMatch(round2.notices.join('\n'), /第一页活动8001/, 'page-1 rows already handled last round are not re-notified');
  assert.deepEqual(JSON.parse(round2.store.bit_sc_cache), { 1: { 1: 8000, 2: 8025 } });
});

test('empty middle page and max-page truncation do not advance water', async () => {
  // 空中间页：第2页为空但 total=25
  const page1 = Array.from({ length: 20 }, (_, i) => courseRow(8101 + i));
  const emptyMid = await runCheckCourses({
    store: { bit_sc_cache: '{"1":8100}' },
    httpGet: async (url) => {
      if (url.includes('/api/course/info/')) {
        const id = Number(url.split('/').pop());
        return { code: 200, data: { id, title: '详情标题', body: '<p>正常内容</p>', approval_status: 1 } };
      }
      const u = new URL(url);
      const status = Number(u.searchParams.get('sign_status'));
      const page = Number(u.searchParams.get('page'));
      if (status === 1) return { code: 200, data: { total: 0, items: [] } };
      return { code: 200, data: { total: 25, items: page === 1 ? page1 : [] } };
    },
  });
  assert.deepEqual(JSON.parse(emptyMid.store.bit_sc_cache), { 1: { 1: 8100, 2: 8100 } });
  assert.match(emptyMid.notices.join('\n'), /分页未拉全/);

  // 页数上限截断：total 巨大且每页满页新 id
  const truncated = await runCheckCourses({
    store: { bit_sc_cache: '{"1":8200}' },
    httpGet: async (url) => {
      if (url.includes('/api/course/info/')) {
        const id = Number(url.split('/').pop());
        return { code: 200, data: { id, title: '详情标题', body: '<p>正常内容</p>', approval_status: 1 } };
      }
      const u = new URL(url);
      const status = Number(u.searchParams.get('sign_status'));
      const page = Number(u.searchParams.get('page'));
      if (status === 1) return { code: 200, data: { total: 0, items: [] } };
      const items = Array.from({ length: 20 }, (_, i) => courseRow(8201 + (page - 1) * 20 + i));
      return { code: 200, data: { total: 100000, items } };
    },
  });
  assert.deepEqual(JSON.parse(truncated.store.bit_sc_cache), { 1: { 1: 8200, 2: 8200 } });
  assert.match(truncated.notices.join('\n'), /分页未拉全/);
});

test('cross-page duplicate rows are processed, notified and signed up only once', async () => {
  const dup = courseRow(9000, { title: '重复行活动' });
  const page1 = [dup, ...Array.from({ length: 19 }, (_, i) => courseRow(9001 + i))];
  const page2 = [dup, courseRow(8999)];
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":8000}', bit_sc_pickup_mode: 'true' },
    httpGet: async (url) => {
      if (url.includes('/api/course/info/')) {
        const id = Number(url.split('/').pop());
        return { code: 200, data: { id, title: '详情标题', body: '<p>正常内容</p>', approval_status: 1 } };
      }
      const u = new URL(url);
      const status = Number(u.searchParams.get('sign_status'));
      const page = Number(u.searchParams.get('page'));
      if (status === 1) return { code: 200, data: { total: 0, items: [] } };
      return { code: 200, data: { total: 21, items: page === 1 ? page1 : page2 } };
    },
  });
  assert.equal(result.notices.join('\n').split('重复行活动').length - 1, 1, 'duplicate row notified once');
  assert.deepEqual(result.signedUp.filter((id) => id === 9000), [9000], 'duplicate row signed up once');
  assert.deepEqual(JSON.parse(result.store.bit_sc_cache), { 1: { 1: 8000, 2: 9019 } });
});

test('total=0 with a full first page keeps paging until a short page', async () => {
  const requestedPages = [];
  const page1 = Array.from({ length: 20 }, (_, i) => courseRow(9101 + i));
  const page2 = [courseRow(9121, { title: '尾页活动' })];
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":9100}' },
    httpGet: async (url) => {
      if (url.includes('/api/course/info/')) {
        const id = Number(url.split('/').pop());
        return { code: 200, data: { id, title: '详情标题', body: '<p>正常内容</p>', approval_status: 1 } };
      }
      const u = new URL(url);
      const status = Number(u.searchParams.get('sign_status'));
      if (status === 2) requestedPages.push(Number(u.searchParams.get('page')));
      if (status === 1) return { code: 200, data: { total: 0, items: [] } };
      return { code: 200, data: { total: 0, items: Number(u.searchParams.get('page')) === 1 ? page1 : page2 } };
    },
  });
  assert.deepEqual(requestedPages, [1, 2]);
  assert.match(result.notices.join('\n'), /尾页活动/);
  assert.deepEqual(JSON.parse(result.store.bit_sc_cache), { 1: { 1: 9100, 2: 9121 } });
});

for (const limited of [false, true]) {
test(limited ? 'default budget saves partial progress at 90 seconds' : 'default monitor finishes all categories after 72 seconds', async () => {
  const clock = createMutableClock(FIXED_NOW);
  const fetchedCats = [];
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":1000,"2":2000,"3":3000}' },
    clock,
    config: {
      categories: [
        { id: 1, name: '栏目一' }, { id: 2, name: '栏目二' }, { id: 3, name: '栏目三' },
      ],
      scriptMaxRuntimeMs: Number(monitor.match(/scriptMaxRuntimeMs: (\d+),/)?.[1]),
    },
    httpGet: async (url) => {
      // S3 入列前详情核验会拉 /info/<id>：详情不计入列表请求的时钟推进（预算按列表请求校准），返回正常详情
      if (url.includes('/api/course/info/')) {
        const id = Number(url.split('/').pop());
        return { code: 200, data: { id, title: '详情标题', body: '<p>正常内容</p>', approval_status: 1 } };
      }
      const u = new URL(url);
      const cat = Number(u.searchParams.get('transcript_index_id'));
      fetchedCats.push(cat);
      clock.advance(limited ? 30000 : 12000);
      const status = Number(u.searchParams.get('sign_status'));
      if (status === 2) return { code: 200, data: { total: 0, items: [] } };
      return {
        code: 200,
        data: {
          total: 1,
          items: [courseRow(cat * 10000 + 1, { title: `栏目${cat}新课`, sign_start_time: '2026-12-20 10:00:00' })],
        },
      };
    },
  });
  const cache = JSON.parse(result.store.bit_sc_cache);
  assert.equal(cache['1'][1], 10001, 'finished category 1 water persisted per-category');
  if (!limited) {
    assert.deepEqual(fetchedCats, [1, 1, 2, 2, 3, 3]);
    assert.equal(cache['2'][1], 20001);
    assert.equal(cache['3'][1], 30001);
    assert.doesNotMatch(result.notices.join(''), /预算用尽|监控超时/);
    return;
  }
  // 每次列表请求推进 30s：栏目二 status=1 的请求发出后预算耗尽，其课程在本轮未处理，该状态水位不推进
  assert.equal(cache['2'][1], 2000, 'interrupted category status water not advanced');
  assert.equal(cache['2'][2], 2000, 'unstarted status water not advanced');
  assert.equal(typeof cache['3'] === 'object' ? cache['3'][1] : cache['3'], 3000, 'unreached category 3 untouched');
  assert.ok(!fetchedCats.includes(3), 'category 3 never fetched after budget exhaustion');
  assert.match(result.notices.join('\n'), /预算用尽/);
  assert.match(result.notices.join('\n'), /未处理栏目：.*栏目二/);
  assert.match(result.notices.join('\n'), /栏目三/);
  assert.match(result.notices.join('\n'), /栏目1新课/, 'accumulated new-course notice still sent');
});

}

test('POST HTTP 422 releases the hold and reports business rejection with status and backend message', async () => {
  let released = 0;
  const autoSignup = loadAutoSignupUnit({
    httpGet: async () => NOT_ENROLLED,
    httpPost: async () => { throw httpError(422, { code: 422, message: '名额已满' }); },
  });
  const res = await autoSignup(42, 'fixture', {}, () => () => { released++; });
  assert.equal(res.success, false);
  assert.equal(res.businessRejected, true);
  assert.equal(res.statusCode, 422);
  assert.match(res.message, /422/);
  assert.match(res.message, /名额已满/);
  assert.equal(released, 1, 'explicit rejection must release the hold');

  // HTTP 200 信封 code=422 同样终局拒绝并释放
  released = 0;
  const autoSignup2 = loadAutoSignupUnit({
    httpGet: async () => NOT_ENROLLED,
    httpPost: async () => ({ code: 422, message: '已报满' }),
  });
  const res2 = await autoSignup2(42, 'fixture', {}, () => () => { released++; });
  assert.equal(res2.businessRejected, true);
  assert.equal(res2.statusCode, 422);
  assert.match(res2.message, /已报满/);
  assert.equal(released, 1);
});

test('POST 503 envelope/transport failures keep the hold and never resend', async () => {
  for (const httpPost of [
    async () => { throw httpError(503, 'service unavailable'); },
    async () => { throw new Error('network down'); },
    async () => ({ code: 503, message: 'busy' }),
  ]) {
    let released = 0;
    let posts = 0;
    const countingPost = async (...a) => { posts++; return httpPost(...a); };
    const autoSignup = loadAutoSignupUnit({ httpGet: async () => NOT_ENROLLED, httpPost: countingPost });
    const res = await autoSignup(42, 'fixture', {}, () => () => { released++; });
    assert.equal(res.success, false);
    assert.equal(res.networkError, true);
    assert.equal(res.businessRejected, undefined);
    assert.equal(released, 0, 'unknown outcome must keep the hold');
    assert.equal(posts, 1, 'POST is never retried');
  }
});

test('401 from precheck returns token-expired without claiming or posting', async () => {
  let beforePostCalls = 0;
  let posts = 0;
  const autoSignup = loadAutoSignupUnit({
    httpGet: async () => { throw httpError(401, { code: 401, message: 'Unauthenticated.' }); },
    httpPost: async () => { posts++; return { code: 200 }; },
  });
  const res = await autoSignup(42, 'fixture', {}, () => { beforePostCalls++; return () => {}; });
  assert.equal(res.tokenExpired, true);
  assert.equal(res.success, false);
  assert.equal(beforePostCalls, 0, 'no hold claimed when precheck says token expired');
  assert.equal(posts, 0);

  // 预检 HTTP 200 信封 code=401 同样判 Token 失效
  const autoSignup2 = loadAutoSignupUnit({
    httpGet: async () => ({ code: 401, message: 'Unauthenticated.' }),
    httpPost: async () => { posts++; return { code: 200 }; },
  });
  const res2 = await autoSignup2(42, 'fixture', {}, () => () => {});
  assert.equal(res2.tokenExpired, true);
  assert.equal(posts, 0);
});

test('401 from detail stops the round after saving progress and accumulated notices', async () => {
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":9000}', bit_sc_blacklist_body_keywords: '研讨会' },
    httpGet: async (url) => {
      if (url.includes('/api/course/list?')) {
        const status = Number(new URL(url).searchParams.get('sign_status'));
        if (status === 1) {
          return { code: 200, data: { total: 1, items: [courseRow(9001, { title: '失效前新课', sign_start_time: '2026-12-21 10:00:00' })] } };
        }
        return { code: 200, data: { total: 1, items: [courseRow(9002, { title: '详情失效活动' })] } };
      }
      if (url.startsWith('https://qcbldekt.bit.edu.cn/api/course/info/9001')) {
        return { code: 200, data: { id: 9001, title: '失效前新课', body: '<p>正常内容</p>' } };
      }
      throw httpError(401, { code: 401, message: 'Unauthenticated.' });
    },
  });
  assert.deepEqual(result.signedUp, []);
  const joined = result.notices.join('\n');
  assert.match(joined, /失效前新课/);
  assert.match(joined, /Token 已失效/);
  const newIdx = result.notices.findIndex((n) => n.includes('失效前新课'));
  const tokenIdx = result.notices.findIndex((n) => n.includes('Token 已失效'));
  assert.ok(newIdx >= 0 && tokenIdx > newIdx, `notice order: ${JSON.stringify(result.notices)}`);
  assert.deepEqual(JSON.parse(result.store.bit_sc_cache), { 1: { 1: 9001, 2: 9000 } }, 'per-status progress saved before token notice');
});

// 用真实 shouldSkipBlacklistedSignup + checkSignupList 验证到点复检（S5）
function loadDueSignupChecker({ store, httpGet, autoSignup, notices }) {
  const scope = {
    CONFIG: {
      tokenKey: 'bit_sc_token', signupListKey: 'bit_sc_signup_list',
      lastSignupKey: 'bit_sc_last_signup', blacklistKey: 'bit_sc_blacklist',
      blacklistKeywordsKey: 'bit_sc_blacklist_keywords',
      blacklistBodyKeywordsKey: 'bit_sc_blacklist_body_keywords',
      blacklistPlaceKeywordsKey: 'bit_sc_blacklist_place_keywords',
    },
    Date: createFakeDate(FIXED_NOW),
    console: { log() {}, error() {} },
    setTimeout: (fn) => { fn(); return 0; },
    $: {
      getdata: (k) => store[k],
      setdata: (v, k) => { store[k] = v; },
      msg: (...a) => notices.push(a.join(' ')),
    },
    httpGet,
    autoSignup,
    getDurationByIdIfTime: async () => null,
    addToBlacklist: () => '',
  };
  const guards = monitor.slice(monitor.indexOf('function readSignupQueue'), monitor.indexOf('function normalizeFilterList'));
  vm.runInNewContext(guards, scope);
  const region = monitor.slice(monitor.indexOf('function stripHtmlToText'), monitor.indexOf('function parseDurationMinutes'));
  vm.runInNewContext(region, scope);
  const checkSignupList = helpers(monitor, 'async function checkSignupList', 'function httpGet', scope, 'checkSignupList');
  return checkSignupList;
}

test('title-only blacklist: detail renamed to a blacklisted title blocks due signup', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_signup_list: JSON.stringify([{ user_id: '123', id: 7101, title: '普通标题', time: '2020-01-01 00:00:00' }]),
    bit_sc_blacklist_keywords: '活动奖励',
    bit_sc_blacklist: '',
  };
  const notices = [];
  const signed = [];
  const checkSignupList = loadDueSignupChecker({
    store, notices,
    httpGet: async (url) => {
      assert.ok(url.endsWith('/api/course/info/7101'), `detail must be fetched unconditionally: ${url}`);
      return { code: 200, data: { id: 7101, title: '周末活动奖励大放送', body: '<p>正常内容</p>', time_place: '体育场' } };
    },
    autoSignup: async (id) => { signed.push(id); return { success: true, message: 'ok' }; },
  });
  await checkSignupList('fixture', {}, '123');
  assert.deepEqual(signed, [], 'renamed-to-blacklisted course must not be signed up');
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), [], 'blacklisted row removed from queue');
});

test('detail approval revoked after enqueue blocks due signup even with no keywords configured', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_signup_list: JSON.stringify([{ user_id: '123', id: 7102, title: '普通标题', time: '2020-01-01 00:00:00' }]),
    bit_sc_blacklist: '',
  };
  const signed = [];
  const checkSignupList = loadDueSignupChecker({
    store, notices: [],
    httpGet: async () => ({ code: 200, data: { id: 7102, title: '普通标题', approval_status: 0, body: '<p>正常</p>' } }),
    autoSignup: async (id) => { signed.push(id); return { success: true, message: 'ok' }; },
  });
  await checkSignupList('fixture', {}, '123');
  assert.deepEqual(signed, [], 'unapproved detail must block signup regardless of keyword config');
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), []);
});

test('detail transient failure at due time keeps the queue row and does not signup', async () => {
  const queued = [{ user_id: '123', id: 7103, title: '普通标题', time: '2020-01-01 00:00:00' }];
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_signup_list: JSON.stringify(queued),
    bit_sc_blacklist_keywords: '活动奖励',
    bit_sc_blacklist: '',
  };
  const notices = [];
  const signed = [];
  const checkSignupList = loadDueSignupChecker({
    store, notices,
    httpGet: async () => { throw new Error('offline'); },
    autoSignup: async (id) => { signed.push(id); return { success: true, message: 'ok' }; },
  });
  await checkSignupList('fixture', {}, '123');
  assert.deepEqual(signed, []);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), queued, 'row retained for next round');
  assert.match(notices.join('\n'), /详情待核实/);
});

test('checkSignupList records the first detail failure and notifies once', async () => {
  const queued = [{ user_id: '123', id: 7103, title: '普通标题', time: '2020-01-01 00:00:00' }];
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_signup_list: JSON.stringify(queued),
    bit_sc_blacklist: '',
  };
  const notices = [];
  const checkSignupList = loadDueSignupChecker({
    store, notices,
    httpGet: async () => { throw new Error('offline'); },
    autoSignup: async () => { throw new Error('must not signup'); },
  });
  await checkSignupList('fixture', {}, '123');
  const state = JSON.parse(store.bit_sc_signup_retry);
  assert.equal(state['123:7103:2020-01-01 00:00:00'].r, 'detail');
  assert.equal(state['123:7103:2020-01-01 00:00:00'].t, FIXED_NOW);
  assert.equal(notices.filter((n) => n.includes('详情待核实')).length, 1);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), queued);
});

test('checkSignupList ends a detail failure older than 24h and clears its retry state', async () => {
  const queued = [{ user_id: '123', id: 7108, title: '超时标题', time: '2020-01-01 00:00:00' }];
  const key = '123:7108:2020-01-01 00:00:00';
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_signup_list: JSON.stringify(queued),
    bit_sc_blacklist: '',
    bit_sc_signup_retry: JSON.stringify({
      [key]: { t: FIXED_NOW - 24 * 60 * 60 * 1000 - 1, r: 'detail', n: 'detail' },
    }),
  };
  const notices = [];
  const signed = [];
  const checkSignupList = loadDueSignupChecker({
    store, notices,
    httpGet: async () => { throw new Error('offline'); },
    autoSignup: async (id) => { signed.push(id); return { success: true }; },
  });
  await checkSignupList('fixture', {}, '123');
  assert.deepEqual(signed, []);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), []);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_retry), {});
  assert.match(notices.join('\n'), /超过24小时/);
  assert.match(notices.join('\n'), /本次未提交报名/);
});

test('checkSignupList removes a queued course whose category was blacklisted after enqueue', async () => {
  const queued = [{ user_id: '123', id: 7110, title: '健康活动', time: '2020-01-01 00:00:00' }];
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_signup_list: JSON.stringify(queued),
    bit_sc_blacklist: '',
    bit_sc_auto_blacklist_categories: '6',
  };
  const signed = [];
  const checkSignupList = loadDueSignupChecker({
    store, notices: [],
    httpGet: async () => ({ code: 200, data: { id: 7110, title: '健康活动', approval_status: 1, transcript_index_id: 6 } }),
    autoSignup: async (id) => { signed.push(id); return { success: true, message: 'ok' }; },
  });
  await checkSignupList('fixture', {}, '123');
  assert.deepEqual(signed, []);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), []);
});

test('checkSignupList clears retry state when the due signup succeeds', async () => {
  const key = '123:7109:2020-01-01 00:00:00';
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_signup_list: JSON.stringify([{ user_id: '123', id: 7109, title: '成功活动', time: '2020-01-01 00:00:00' }]),
    bit_sc_blacklist: '',
    bit_sc_last_signup: '',
    bit_sc_signup_retry: JSON.stringify({ [key]: { t: FIXED_NOW - 1000, r: 'detail', n: 'detail' } }),
  };
  const checkSignupList = loadDueSignupChecker({
    store, notices: [],
    httpGet: async () => ({ code: 200, data: { id: 7109, title: '成功活动', approval_status: 1, status: 1, body: '<p>正常</p>' } }),
    autoSignup: async () => ({ success: true, message: '报名成功' }),
  });
  await checkSignupList('fixture', {}, '123');
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), []);
  assert.equal(JSON.parse(store.bit_sc_signup_retry)[key], undefined);
});

test('detail 401 at due time aborts the round, saves finished rows, and signals token expiry', async () => {
  const queued = [
    { user_id: '123', id: 7104, title: '先处理', time: '2020-01-01 00:00:00' },
    { user_id: '123', id: 7105, title: '后处理', time: '2020-01-01 00:00:00' },
  ];
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_signup_list: JSON.stringify(queued),
    bit_sc_blacklist: '',
  };
  const signed = [];
  const checkSignupList = loadDueSignupChecker({
    store, notices: [],
    httpGet: async (url) => {
      if (url.endsWith('/7104')) {
        return { code: 200, data: { id: 7104, title: '先处理', body: '<p>正常</p>' } };
      }
      throw httpError(401, { code: 401, message: 'Unauthenticated.' });
    },
    autoSignup: async (id) => { signed.push(id); return { success: true, message: 'ok' }; },
  });
  const tokenDead = await checkSignupList('fixture', {}, '123');
  assert.equal(tokenDead, true, 'checkSignupList signals token expiry to caller');
  assert.deepEqual(signed, [7104]);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list).map((i) => i.id), [7105], 'finished row saved, remaining row retained');
});

test('business rejection at due time removes the queue row and notifies with status and message', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_signup_list: JSON.stringify([{ user_id: '123', id: 7106, title: '满员活动', time: '2020-01-01 00:00:00' }]),
    bit_sc_blacklist: '',
  };
  const notices = [];
  const checkSignupList = loadDueSignupChecker({
    store, notices,
    httpGet: async () => ({ code: 200, data: { id: 7106, title: '满员活动', body: '<p>正常</p>' } }),
    autoSignup: async () => ({ success: false, businessRejected: true, statusCode: 422, message: 'HTTP 422: 名额已满' }),
  });
  await checkSignupList('fixture', {}, '123');
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), [], 'rejected row removed from queue');
  assert.match(notices.join('\n'), /422/);
  assert.match(notices.join('\n'), /名额已满/);
});

test('GET 502/429 are retried once; POST failures are never retried', async () => {
  let calls = 0;
  const flaky = loadHttpRequestWithRetry({
    get(req, cb) {
      calls++;
      if (calls === 1) { cb(null, { statusCode: 502 }, 'bad gateway'); return; }
      cb(null, { statusCode: 200 }, JSON.stringify({ code: 200, data: { ok: 1 } }));
    },
    post(req, cb) { cb(null, { statusCode: 502 }, 'bad gateway'); },
  });
  const res = await flaky('GET', { url: 'https://fixture.invalid/x', headers: {} }, 50, 1);
  assert.equal(res.data.ok, 1);
  assert.equal(calls, 2);

  let calls429 = 0;
  const flaky429 = loadHttpRequestWithRetry({
    get(req, cb) {
      calls429++;
      if (calls429 === 1) { cb(null, { statusCode: 429 }, 'slow down'); return; }
      cb(null, { statusCode: 200 }, JSON.stringify({ code: 200 }));
    },
    post(req, cb) { cb(null, { statusCode: 429 }, 'slow down'); },
  });
  await flaky429('GET', { url: 'https://fixture.invalid/x', headers: {} }, 50, 1);
  assert.equal(calls429, 2);

  let postCalls = 0;
  const postHttp = loadHttpRequestWithRetry({
    get(req, cb) { cb(null, { statusCode: 200 }, '{}'); },
    post(req, cb) { postCalls++; cb(null, { statusCode: 502 }, 'bad gateway'); },
  });
  await assert.rejects(
    postHttp('POST', { url: 'https://fixture.invalid/x', headers: {}, body: '{}', method: 'POST' }, 50, 3),
    (err) => err.status === 502,
  );
  assert.equal(postCalls, 1, 'POST without retry budget is not retried on 502');
});

test('pending verification entries expire after 24h or past the cap without blocking water forever', async () => {
  const expiredEntry = { id: 9501, cat: 1, st: 2, title: '过期待核实', t: FIXED_NOW - 25 * 3600 * 1000 };
  const overCap = Array.from({ length: 51 }, (_, i) => ({
    id: 9601 + i, cat: 1, st: 2, title: `堆积${9601 + i}`, t: FIXED_NOW - (51 - i) * 1000,
  }));
  const result = await runCheckCourses({
    store: {
      bit_sc_cache: '{"1":9000}',
      bit_sc_unverified: JSON.stringify({ p: [expiredEntry, ...overCap], h: [] }),
    },
    httpGet: listHttpGetByStatus({
      ongoing: [courseRow(9502, { title: '过期后新课' })],
    }),
  });
  const cache = JSON.parse(result.store.bit_sc_cache);
  assert.deepEqual(cache, { 1: { 1: 9000, 2: 9502 } }, 'expired/capped pending must not block water');
  assert.match(result.notices.join('\n'), /已移出待核实/);
  const unv = JSON.parse(result.store.bit_sc_unverified || '{}');
  assert.ok((unv.p || []).length <= 50, `pending capped at 50, got ${(unv.p || []).length}`);
  assert.ok(!(unv.p || []).some((e) => Number(e.id) === 9501), 'expired entry dropped');
});

test('parseCourseTimeMs rejects impossible calendar dates in any engine', () => {
  const { parseCourseTimeMs } = loadBlacklistMatcher(async () => ({ code: 200, data: {} }));
  assert.equal(parseCourseTimeMs('2026-02-30 10:00'), null);
  assert.equal(parseCourseTimeMs('2026-02-29 10:00'), null, '2026 is not a leap year');
  assert.equal(parseCourseTimeMs('2024-02-29 10:00'), Date.parse('2024-02-29T10:00:00+08:00'));
  assert.equal(parseCourseTimeMs('2026-13-01 10:00'), null);
  assert.equal(parseCourseTimeMs('2026-12-15 25:00'), null);
  assert.equal(parseCourseTimeMs('2026/12/15 11:00'), Date.parse('2026-12-15T11:00:00+08:00'), 'slash dates are UTC+8');
});

test('blacklist snapshot updates after a successful signup so later categories skip the course', async () => {
  const shared = courseRow(9300, { title: '跨栏目活动', surplus: 5 });
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":9000,"2":9000}', bit_sc_pickup_mode: 'true' },
    config: { categories: [{ id: 1, name: '理想信念' }, { id: 2, name: '科学素养' }] },
    httpGet: async (url) => {
      if (url.includes('/api/course/info/')) {
        const id = Number(url.split('/').pop());
        return { code: 200, data: { id, title: '详情标题', body: '<p>正常内容</p>', approval_status: 1 } };
      }
      const u = new URL(url);
      const status = Number(u.searchParams.get('sign_status'));
      return { code: 200, data: { total: status === 2 ? 1 : 0, items: status === 2 ? [shared] : [] } };
    },
  });
  assert.deepEqual(result.blacklistAdded, [9300]);
  assert.deepEqual(result.signedUp, [9300], 'second category must skip via the updated in-memory blacklist snapshot');
});

// 完整文件运行：看门狗在第 3 栏目中途触发 → 已完成栏目落盘 + 超时通知列出未处理栏目
test('watchdog firing mid-category flushes saved progress and names unprocessed categories', async () => {
  const store = { bit_sc_token: 'fixture', bit_sc_signup_list: '[]' };
  let now = FIXED_NOW;
  let watchdogFn = null;
  let doneSnapshot = null;
  let doneCount = 0;
  let cat3Requested = false;
  let resolveCat3 = null;
  const cat3Promise = new Promise((r) => { resolveCat3 = r; });
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const reply = (data, statusCode = 200) => ({ statusCode, body: JSON.stringify({ code: 200, data }) });
  const notices = [];
  const scope = {
    Date: Clock,
    console: { log() {}, error() {} },
    setTimeout(fn, ms) {
      if (ms === 90000) { watchdogFn = fn; return 1; }
      queueMicrotask(() => { now += ms; fn(); });
      return 2;
    },
    clearTimeout() {},
    $prefs: {
      valueForKey: (k) => store[k],
      setValueForKey: (v, k) => { store[k] = v; return true; },
    },
    $notify: (...a) => notices.push(a.slice(0, 3).join(' ')),
    $done: () => { doneCount++; doneSnapshot = { ...store }; },
    $task: {
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === 'POST') return reply({});
        const p = url.pathname;
        if (p === '/api/generatescheme') return reply('weixin://');
        if (p === '/api/user/info') return reply({ id: 123 });
        if (p === '/api/course/list') {
          const cat = url.searchParams.get('transcript_index_id');
          const st = url.searchParams.get('sign_status');
          if (cat === '3' && st === '1') {
            cat3Requested = true;
            return cat3Promise;
          }
          if (st === '1' && (cat === '1' || cat === '2')) {
            const id = cat === '1' ? 101 : 201;
            return reply({
              total: 1,
              items: [{ id, title: `第${cat}类新课`, sign_start_time: '2026-12-20 10:00:00' }],
            });
          }
          return reply({ total: 0, items: [] });
        }
        return reply({});
      },
    },
  };
  vm.runInNewContext(monitor, scope, { timeout: 1000 });
  // 等第 3 栏目请求发出后触发看门狗
  for (let i = 0; i < 200 && !cat3Requested; i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(cat3Requested, 'category 3 request was issued');
  assert.ok(watchdogFn, 'watchdog timer captured');
  watchdogFn();
  for (let i = 0; i < 200 && doneCount === 0; i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(doneCount, 1);
  // $done 时刻的快照：栏目 1/2 已完成部分必须已落盘
  const snapshotCache = JSON.parse(doneSnapshot.bit_sc_cache || '{}');
  assert.equal(snapshotCache['1'][1], 101, `category 1 saved: ${JSON.stringify(snapshotCache)}`);
  assert.equal(snapshotCache['2'][1], 201, `category 2 saved: ${JSON.stringify(snapshotCache)}`);
  const joined = notices.join('\n');
  assert.match(joined, /未处理栏目/);
  assert.match(joined, /社会贡献/, 'in-flight category 3 listed');
  assert.match(joined, /健康生活/, 'later category 6 listed');
  assert.match(joined, /第1类新课/, 'watchdog flush must deliver accumulated new-course notice for category 1');
  assert.match(joined, /第2类新课/, 'watchdog flush must deliver accumulated new-course notice for category 2');
  const newIdx = notices.findIndex((n) => n.includes('第1类新课'));
  const timeoutIdx = notices.findIndex((n) => n.includes('未处理栏目'));
  assert.ok(newIdx >= 0 && timeoutIdx > newIdx, `new-course notice precedes timeout notice: ${JSON.stringify(notices)}`);
  resolveCat3(reply({ total: 0, items: [] }));
  await new Promise((r) => setImmediate(r));
});

// ============ 独立复审 M1-M8 回归测试 ============

function listThenDetailHttp({ upcoming = [], ongoing = [], detail }) {
  return async (url) => {
    if (url.includes('/api/course/info/')) {
      if (typeof detail === 'function') return detail(url);
      if (detail && typeof detail === 'object' && 'code' in detail) return detail;
      return { code: 200, data: detail };
    }
    const u = new URL(url);
    const status = Number(u.searchParams.get('sign_status'));
    const items = status === 1 ? upcoming : ongoing;
    return { code: 200, data: { total: items.length, items } };
  };
}

test('M1 direct signup: detail approval_status=0 with no keywords blocks POST and advances water', async () => {
  const row = courseRow(6001, { title: '直报审批活动', surplus: 3 });
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":5000}', bit_sc_pickup_mode: 'true' },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: { id: 6001, title: '直报审批活动', approval_status: 0, body: '<p>正常内容</p>' },
    }),
  });
  assert.deepEqual(result.signedUp, [], 'unapproved detail must block direct POST even without keywords');
  assert.deepEqual(JSON.parse(result.store.bit_sc_cache), { 1: { 1: 5000, 2: 6001 } }, 'approval terminal advances water');
});

test('M1 direct signup: detail title renamed to a blacklist word blocks POST', async () => {
  const row = courseRow(6002, { title: '旧标题活动', surplus: 3 });
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":5000}', bit_sc_pickup_mode: 'true', bit_sc_blacklist_keywords: '活动奖励' },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: { id: 6002, title: '周末活动奖励大放送', approval_status: 1, body: '<p>正常内容</p>' },
    }),
  });
  assert.deepEqual(result.signedUp, [], 'detail title blacklist hit must block direct POST');
  assert.deepEqual(JSON.parse(result.store.bit_sc_cache), { 1: { 1: 5000, 2: 6002 } });
});

test('M1 direct signup: detail body keyword (local body clean) blocks POST as control', async () => {
  const row = courseRow(6003, { title: '正文对照活动', surplus: 3, body: '<p>正常内容</p>' });
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":5000}', bit_sc_pickup_mode: 'true', bit_sc_blacklist_body_keywords: '研讨会' },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: { id: 6003, title: '正文对照活动', approval_status: 1, body: '<p>欢迎参加研讨会</p>' },
    }),
  });
  assert.deepEqual(result.signedUp, [], 'detail body blacklist hit must block direct POST');
  assert.deepEqual(JSON.parse(result.store.bit_sc_cache), { 1: { 1: 5000, 2: 6003 } });
});

test('M1 direct signup: transient detail failure defers to pending, no POST, water not advanced', async () => {
  const row = courseRow(6004, { title: '直报待核实活动', surplus: 3 });
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":5000}', bit_sc_pickup_mode: 'true' },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: () => { throw new Error('detail offline'); },
    }),
  });
  assert.deepEqual(result.signedUp, []);
  assert.ok(JSON.parse(result.store.bit_sc_cache)['1'][2] < 6004, 'transient direct failure must not advance water past pending id');
  assert.equal(JSON.parse(result.store.bit_sc_cache)['1'][1], 5000);
  assert.match(result.notices.join('\n'), /详情待核实/);
  assert.doesNotMatch(result.notices.join('\n'), /🆕 发现新课程[\s\S]*直报待核实活动/);
  const unv = JSON.parse(result.store.bit_sc_unverified || '{}');
  assert.ok((unv.p || []).some((e) => Number(e.id) === 6004 && Number(e.cat) === 1), 'pending entry persisted');
});

test('M3 pending entry migrates status1->status2 without residue blocking water', async () => {
  const store0 = { bit_sc_cache: '{"1":9000}', bit_sc_pickup_mode: 'true', bit_sc_blacklist_body_keywords: '研讨会' };
  const row1 = courseRow(9501, { title: '跨状态活动' });
  const round1 = await runCheckCourses({
    store: store0,
    httpGet: listThenDetailHttp({
      upcoming: [row1],
      detail: () => { throw new Error('offline'); },
    }),
  });
  const unv1 = JSON.parse(round1.store.bit_sc_unverified || '{}');
  assert.ok((unv1.p || []).some((e) => Number(e.id) === 9501), 'round1 pending persisted');
  assert.ok(JSON.parse(round1.store.bit_sc_cache)['1'][1] < 9501, 'round1 status1 water stays below pending id');

  const round2 = await runCheckCourses({
    store: round1.store,
    httpGet: listThenDetailHttp({
      ongoing: [row1],
      detail: { id: 9501, title: '跨状态活动', approval_status: 1, body: '<p>正常内容</p>' },
    }),
  });
  assert.deepEqual(round2.signedUp, [9501]);
  const unv2 = JSON.parse(round2.store.bit_sc_unverified || '{}');
  assert.ok(!(unv2.p || []).some((e) => Number(e.id) === 9501), 'no cross-status pending residue after success');
  assert.equal(JSON.parse(round2.store.bit_sc_cache)['1'][2], 9501, 'status2 water advances after success');
});

test('M4 transient failure over 3 rounds notifies pending only once', async () => {
  const row = courseRow(7001, { title: '三轮待核实' });
  const makeHttp = () => listThenDetailHttp({
    ongoing: [row],
    detail: () => { throw new Error('offline'); },
  });
  let store = { bit_sc_cache: '{"1":3000}', bit_sc_blacklist_body_keywords: '研讨会' };
  let pendingNotices = 0;
  for (let round = 0; round < 3; round++) {
    const result = await runCheckCourses({ store, httpGet: makeHttp() });
    store = result.store;
    pendingNotices += result.notices.filter((n) => n.includes('待下轮复查')).length;
    assert.deepEqual(result.signedUp, []);
    assert.ok(JSON.parse(store.bit_sc_cache)['1'][2] < 7001, `round ${round} water must not pass pending id`);
  }
  assert.equal(pendingNotices, 1, 'pending notice only on creation, not every round');
});

test('M4 expired pending (25h) still failing is terminal: one final notice, water crosses, no requeue', async () => {
  const expiredEntry = { id: 9501, cat: 1, st: 2, title: '过期待核实活动', t: FIXED_NOW - 25 * 3600 * 1000 };
  const row = courseRow(9501, { title: '过期待核实活动' });
  const result = await runCheckCourses({
    store: {
      bit_sc_cache: '{"1":9000}',
      bit_sc_blacklist_body_keywords: '研讨会',
      bit_sc_unverified: JSON.stringify({ p: [expiredEntry], h: [] }),
    },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: () => { throw new Error('still offline'); },
    }),
  });
  assert.deepEqual(result.signedUp, []);
  const joined = result.notices.join('\n');
  assert.equal(joined.split('超过24小时仍无法核实，已移出待核实').length - 1, 1, 'exactly one terminal expiry notice');
  assert.doesNotMatch(joined, /待下轮复查/, 'expired entry must not also promise next-round recheck');
  assert.deepEqual(JSON.parse(result.store.bit_sc_cache), { 1: { 1: 9000, 2: 9501 } }, 'water crosses terminal expired id');
  const unv = JSON.parse(result.store.bit_sc_unverified || '{}');
  assert.ok(!(unv.p || []).some((e) => Number(e.id) === 9501), 'expired entry not requeued');
});

test('M5 status1->status2 activity notifies new-course only once but keeps fresh POST eligibility', async () => {
  const row = courseRow(9001, { title: '迁移通知活动' });
  const round1 = await runCheckCourses({
    store: { bit_sc_cache: '{"1":9000}', bit_sc_auto_blacklist_categories: '1' },
    httpGet: listHttpGetByStatus({ upcoming: [row] }),
  });
  assert.match(round1.notices.join('\n'), /迁移通知活动/, 'round1 (status1) notifies new course');
  assert.deepEqual(round1.signedUp, []);

  const store2 = { ...round1.store, bit_sc_pickup_mode: 'true' };
  delete store2.bit_sc_auto_blacklist_categories;
  const round2 = await runCheckCourses({
    store: store2,
    httpGet: listHttpGetByStatus({ ongoing: [row] }),
  });
  assert.deepEqual(round2.signedUp, [9001], 'fresh POST eligibility survives notification suppression');
  assert.doesNotMatch(round2.notices.join('\n'), /🆕/, 'round2 must not re-notify as new course');
  assert.deepEqual(JSON.parse(round2.store.bit_sc_cache), { 1: { 1: 9001, 2: 9001 } });
});

function loadShouldSkip(store, httpGet) {
  const scope = {
    CONFIG: {
      tokenKey: 'bit_sc_token', signupListKey: 'bit_sc_signup_list',
      blacklistKey: 'bit_sc_blacklist', blacklistKeywordsKey: 'bit_sc_blacklist_keywords',
      blacklistBodyKeywordsKey: 'bit_sc_blacklist_body_keywords',
      blacklistPlaceKeywordsKey: 'bit_sc_blacklist_place_keywords',
    },
    Date: createFakeDate(FIXED_NOW),
    console: { log() {}, error() {} },
    setTimeout: (fn) => { fn(); return 0; },
    $: { getdata: (k) => store[k], setdata: (v, k) => { store[k] = v; }, msg() {} },
    httpGet,
  };
  const guards = monitor.slice(monitor.indexOf('function readSignupQueue'), monitor.indexOf('function normalizeFilterList'));
  vm.runInNewContext(guards, scope);
  const region = monitor.slice(monitor.indexOf('function stripHtmlToText'), monitor.indexOf('function parseDurationMinutes'));
  vm.runInNewContext(region, scope);
  return helpers(monitor, 'async function shouldSkipBlacklistedSignup', 'function parseDurationMinutes', scope, 'shouldSkipBlacklistedSignup');
}

test('M6 shouldSkipBlacklistedSignup honours JSON-array and damaged-JSON ID blacklist (fail-closed)', async () => {
  for (const raw of ['["206"]', '[206,']) {
    let detailCalls = 0;
    const shouldSkip = loadShouldSkip({ bit_sc_blacklist: raw }, async () => {
      detailCalls++;
      return { code: 200, data: { id: 206, title: '普通标题', approval_status: 1, body: '<p>正常</p>' } };
    });
    const reason = await shouldSkip(206, '普通标题', { Authorization: 'Bearer fixture' });
    assert.equal(reason, 'ID黑名单', `blacklist raw=${raw}`);
    assert.equal(detailCalls, 0, 'ID blacklist short-circuits before detail fetch');
  }
});

test('M7 budgetExhausted from precheck throws and autoSignup reports budgetExhausted without POST', async () => {
  const budgetErr = new Error('本轮预算用尽');
  budgetErr.budgetExhausted = true;
  let posts = 0;
  const autoSignup = loadAutoSignupUnit({
    httpGet: async () => { throw budgetErr; },
    httpPost: async () => { posts++; return { code: 200 }; },
  });
  const res = await autoSignup(42, 'fixture', {}, () => () => {});
  assert.equal(res.success, false);
  assert.equal(res.skipped, true);
  assert.equal(res.budgetExhausted, true, 'precheck budget must surface as budgetExhausted, not a silent null');
  assert.equal(posts, 0);

  // getPersonalEnrollment itself rethrows budget (like 401) instead of returning null
  const precheck = helpers(monitor, 'async function getPersonalEnrollment', '// 从失败响应体提取后端 message', {
    CONFIG: { applyUrl: 'https://fixture.invalid/apply', templateId: 'test', requestTimeoutMs: 50 },
    console: { log() {} },
    httpGet: async () => { const e = new Error('本轮预算用尽'); e.budgetExhausted = true; throw e; },
    httpPost: async () => ({ code: 200 }),
  }, 'getPersonalEnrollment');
  await assert.rejects(precheck(42, {}), (err) => err.budgetExhausted === true);
});

test('M7 budgetExhausted from direct detail verification goes to budget finish, no pending notice', async () => {
  const row = courseRow(6005, { title: '预算直报活动', surplus: 3 });
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":5000}', bit_sc_pickup_mode: 'true' },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: () => { const e = new Error('本轮预算用尽'); e.budgetExhausted = true; throw e; },
    }),
  });
  assert.deepEqual(result.signedUp, []);
  assert.match(result.notices.join('\n'), /预算用尽/);
  assert.doesNotMatch(result.notices.join('\n'), /详情待核实/, 'budget exhaustion must not create pending entries/notices');
  const unv = JSON.parse(result.store.bit_sc_unverified || '{}');
  assert.ok(!(unv.p || []).some((e) => Number(e.id) === 6005));
  assert.deepEqual(JSON.parse(result.store.bit_sc_cache), { 1: { 1: 5000, 2: 5000 } });
});

test('M7 getUserIdFromApi rethrows 401 and budget instead of swallowing to empty string', async () => {
  const loadUserId = (httpGet) => helpers(monitor, 'async function getUserIdFromApi', '// 将课程ID添加到黑名单', {
    CONFIG: {},
    console: { log() {} },
    setTimeout: (fn) => { fn(); return 0; },
    httpGet,
  }, 'getUserIdFromApi');
  const err401 = httpError(401, { code: 401, message: 'Unauthenticated.' });
  await assert.rejects(loadUserId(async () => { throw err401; })({ Authorization: 'Bearer x' }), (e) => e.status === 401);
  const budgetErr = new Error('本轮预算用尽');
  budgetErr.budgetExhausted = true;
  await assert.rejects(loadUserId(async () => { throw budgetErr; })({ Authorization: 'Bearer x' }), (e) => e.budgetExhausted === true);
  // envelope string code 401 also rethrows
  await assert.rejects(
    loadUserId(async () => ({ code: '401', message: 'login required' }))({ Authorization: 'Bearer x' }),
    (e) => e.status === 401,
  );
  assert.equal(await loadUserId(async () => { throw new Error('offline'); })({ Authorization: 'Bearer x' }), '');
});

test('M8 GET status-code retry happens at most once even with retries=3', async () => {
  let calls = 0;
  const http = loadHttpRequestWithRetry({
    get(req, cb) { calls++; cb(null, { statusCode: 502 }, 'bad gateway'); },
    post(req, cb) { cb(null, { statusCode: 502 }, 'bad gateway'); },
  });
  await assert.rejects(
    http('GET', { url: 'https://fixture.invalid/x', headers: {} }, 50, 3),
    (err) => err.status === 502,
  );
  assert.equal(calls, 2, 'one initial attempt + at most one status retry');
});

test('envelope string code "401" is token expiry for POST result and detail fetch', async () => {
  // POST envelope
  let released = 0;
  let posts = 0;
  const autoSignup = loadAutoSignupUnit({
    httpGet: async () => NOT_ENROLLED,
    httpPost: async () => { posts++; return { code: '401', message: 'login required' }; },
  });
  const resPost = await autoSignup(42, 'fixture', {}, () => () => { released++; });
  assert.equal(resPost.tokenExpired, true, 'envelope code "401" (string) must be token expiry');
  assert.equal(released, 1);
  assert.equal(posts, 1);

  // POST envelope success with string code "200"
  const autoSignupOk = loadAutoSignupUnit({
    httpGet: async () => NOT_ENROLLED,
    httpPost: async () => ({ code: '200', message: 'ok' }),
  });
  const resOk = await autoSignupOk(42, 'fixture', {}, () => () => {});
  assert.equal(resOk.success, true, 'envelope code "200" (string) must succeed');

  // Detail envelope string 401 stops the round as token expiry
  const row = courseRow(6006, { title: '信封失效活动' });
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":5000}', bit_sc_blacklist_body_keywords: '研讨会' },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: { code: '401', message: 'login required' },
    }),
  });
  assert.deepEqual(result.signedUp, []);
  assert.match(result.notices.join('\n'), /Token 已失效/);
  assert.doesNotMatch(result.notices.join('\n'), /详情待核实/);
});

// 占位锁表示上次提交结果未知。无论是否过期、预检是否显示未报名，都不自动重发。
test('signup hold blocks repost even after it ages out and precheck says not enrolled', async () => {
  const loadChain = (store, posts) => {
    const scope = {
      CONFIG: {
        tokenKey: 'bit_sc_token', signupListKey: 'bit_sc_signup_list',
        lastSignupKey: 'bit_sc_last_signup', blacklistKey: 'bit_sc_blacklist',
        blacklistKeywordsKey: 'bit_sc_blacklist_keywords',
        blacklistBodyKeywordsKey: 'bit_sc_blacklist_body_keywords',
        blacklistPlaceKeywordsKey: 'bit_sc_blacklist_place_keywords',
        applyUrl: 'https://fixture.invalid/apply', templateId: 'test', requestTimeoutMs: 50,
      },
      Date: createFakeDate(FIXED_NOW),
      console: { log() {}, error() {} },
      setTimeout: (fn) => { fn(); return 0; },
      $: {
        getdata: (k) => store[k],
        setdata: (v, k) => { store[k] = v; return true; },
        msg: () => {},
      },
      async httpGet(url) {
        if (url.includes('/api/course/status')) {
          return { code: 200, data: { course_id: '7101', is_apply: false } };
        }
        return { code: 200, data: { id: 7101, title: '普通标题', body: '<p>正常</p>', time_place: '体育场' } };
      },
      async httpPost(options) {
        posts.push(JSON.parse(options.body));
        return { code: 200, message: 'ok' };
      },
      getDurationByIdIfTime: async () => null,
      addToBlacklist: () => '',
    };
    const guards = monitor.slice(monitor.indexOf('function readSignupQueue'), monitor.indexOf('function normalizeFilterList'));
    vm.runInNewContext(guards, scope);
    const region = monitor.slice(monitor.indexOf('function stripHtmlToText'), monitor.indexOf('function parseDurationMinutes'));
    vm.runInNewContext(region, scope);
    const recovery = monitor.slice(monitor.indexOf('function parseSignupHoldTimestamp'), monitor.indexOf('function matchesCourseFilters'));
    vm.runInNewContext(recovery, scope);
    const autoSignupRegion = monitor.slice(monitor.indexOf('async function getPersonalEnrollment'), monitor.indexOf('async function checkSignupList'));
    vm.runInNewContext(autoSignupRegion, scope);
    return helpers(monitor, 'async function checkSignupList', 'function httpGet', scope, 'checkSignupList');
  };
  const queue = JSON.stringify([{ user_id: '123', id: 7101, title: '普通标题', time: '2020-01-01 00:00:00' }]);

  // 过期锁 + 预检显示未报名 → 仍不 POST，锁值不变
  const staleValue = `${FIXED_NOW - 12 * 60 * 1000}:stale`;
  const staleStore = {
    bit_sc_token: 'fixture', bit_sc_signup_list: queue, bit_sc_blacklist: '',
    bit_sc_apply_hold_123_7101: staleValue,
  };
  const stalePosts = [];
  await loadChain(staleStore, stalePosts)('fixture', {}, '123');
  assert.equal(stalePosts.length, 0, 'aged hold must not be recovered into a POST');
  assert.equal(staleStore.bit_sc_apply_hold_123_7101, staleValue, 'aged hold value untouched');

  // 未过期锁（1 分钟前认领）→ 防重发，不 POST，锁值不变
  const freshValue = `${FIXED_NOW - 60 * 1000}:fresh`;
  const freshStore = {
    bit_sc_token: 'fixture', bit_sc_signup_list: queue, bit_sc_blacklist: '',
    bit_sc_apply_hold_123_7101: freshValue,
  };
  const freshPosts = [];
  await loadChain(freshStore, freshPosts)('fixture', {}, '123');
  assert.equal(freshPosts.length, 0, 'fresh hold must block any repost');
  assert.equal(freshStore.bit_sc_apply_hold_123_7101, freshValue, 'fresh hold value untouched');
});

// ============ 第 2 轮复审回归：H1/H2-1/H2-2/S1/S2/S3/S5/S7 ============

test('H1 watchdog during in-flight detail (status2 desc [9502,9501]) does not advance water2 past in-flight rows, still flushes status1 notice', async () => {
  const store = {
    bit_sc_token: 'fixture', bit_sc_signup_list: '[]',
    bit_sc_cache: '{"1":{"1":9000,"2":9000}}', bit_sc_pickup_mode: 'true',
  };
  let now = FIXED_NOW;
  let watchdogFn = null;
  let doneSnapshot = null;
  let doneCount = 0;
  let detail9502Requested = false;
  let detail9501Requested = false;
  let resolveDetail9502 = null;
  const detail9502Promise = new Promise((r) => { resolveDetail9502 = r; });
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const reply = (data, statusCode = 200) => ({ statusCode, body: JSON.stringify({ code: 200, data }) });
  const notices = [];
  const scope = {
    Date: Clock,
    console: { log() {}, error() {} },
    setTimeout(fn, ms) {
      if (ms === 90000) { watchdogFn = fn; return 1; }
      queueMicrotask(() => { now += ms; fn(); });
      return 2;
    },
    clearTimeout() {},
    $prefs: {
      valueForKey: (k) => store[k],
      setValueForKey: (v, k) => { store[k] = v; return true; },
    },
    $notify: (...a) => notices.push(a.slice(0, 3).join(' ')),
    $done: () => { doneCount++; doneSnapshot = { ...store }; },
    $task: {
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === 'POST') return reply({});
        const p = url.pathname;
        if (p === '/api/generatescheme') return reply('weixin://');
        if (p === '/api/user/info') return reply({ id: 123 });
        if (p === '/api/course/status') {
          const id = Number(url.searchParams.get('course_id'));
          return reply({ course_id: id, is_apply: false });
        }
        if (p.startsWith('/api/course/info/')) {
          const id = Number(p.split('/').pop());
          if (id === 9502) { detail9502Requested = true; return detail9502Promise; }
          if (id === 9501) detail9501Requested = true;
          return reply({ id, title: `详情${id}`, body: '<p>正常内容</p>', time_place: '某地点', approval_status: 1 });
        }
        if (p === '/api/course/list') {
          const cat = url.searchParams.get('transcript_index_id');
          const st = Number(url.searchParams.get('sign_status'));
          if (cat !== '1') return reply({ total: 0, items: [] });
          const items = st === 1
            ? [{ id: 9001, title: '状态一新课9001', sign_start_time: '2026-12-20 10:00:00' }]
            : [
                { id: 9502, title: '在途活动9502', surplus: 3, sign_start_time: '2026-12-15 11:00' },
                { id: 9501, title: '未遍历活动9501', surplus: 3, sign_start_time: '2026-12-15 11:00' },
              ];
          return reply({ total: items.length, items });
        }
        return reply({});
      },
    },
  };
  vm.runInNewContext(monitor, scope, { timeout: 1000 });
  for (let i = 0; i < 200 && !detail9502Requested; i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(detail9502Requested, 'in-flight detail for 9502 requested');
  assert.ok(watchdogFn, 'watchdog timer captured');
  watchdogFn();
  for (let i = 0; i < 200 && doneCount === 0; i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(doneCount, 1);
  const snapshotCache = JSON.parse(doneSnapshot.bit_sc_cache || '{}');
  assert.equal(snapshotCache['1'][1], 9001, `completed status1 water saved: ${JSON.stringify(snapshotCache)}`);
  assert.equal(snapshotCache['1'][2], 9000, `in-flight status2 water must not cross 9502/9501: ${JSON.stringify(snapshotCache)}`);
  assert.equal(detail9501Requested, false, '9501 was not traversed before watchdog flush');
  const joined = notices.join('\n');
  assert.match(joined, /状态一新课9001/, 'watchdog flush still delivers completed-status new-course notice');
  assert.match(joined, /未处理栏目/);
  assert.doesNotMatch(joined, /在途活动9502/, 'in-flight row was not yet notified as processed');
  resolveDetail9502(reply({ id: 9502, title: '在途活动9502', body: '<p>正常内容</p>', time_place: '某地点', approval_status: 1 }));
  await new Promise((r) => setImmediate(r));
});

test('H2-1/M5 status1 handled -> status2 transient enters pending and blocks water2; recovery next round signs up', async () => {
  const row = courseRow(9801, { title: '跨状态待核实', surplus: 3 });
  const round1 = await runCheckCourses({
    // 栏目自动报名黑名单使 round1 只通知不入队（queued 活动在 status2 由报名脚本处理、不会走直报详情核验）
    store: { bit_sc_cache: '{"1":9000}', bit_sc_auto_blacklist_categories: '1' },
    httpGet: listThenDetailHttp({
      upcoming: [row],
      detail: { id: 9801, title: '跨状态待核实', approval_status: 1, body: '<p>正常内容</p>' },
    }),
  });
  assert.deepEqual(JSON.parse(round1.store.bit_sc_cache), { 1: { 1: 9801, 2: 9000 } }, 'round1 status1 handled (not enqueued)');
  assert.deepEqual(JSON.parse(round1.store.bit_sc_signup_list), [], 'round1 not enqueued under category blacklist');

  const store2 = { ...round1.store, bit_sc_pickup_mode: 'true' };
  delete store2.bit_sc_auto_blacklist_categories;
  const round2 = await runCheckCourses({
    store: store2,
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: () => { throw new Error('detail offline'); },
    }),
  });
  assert.deepEqual(round2.signedUp, [], 'transient status2 must not signup');
  const cache2 = JSON.parse(round2.store.bit_sc_cache);
  assert.ok(cache2['1'][2] < 9801, `cross-status transient must not advance water2 past id: ${JSON.stringify(cache2)}`);
  const unv2 = JSON.parse(round2.store.bit_sc_unverified || '{}');
  assert.ok((unv2.p || []).some((e) => Number(e.id) === 9801 && Number(e.st) === 2), 'transient entered pending at status2');
  assert.match(round2.notices.join('\n'), /待下轮复查/);

  const round3 = await runCheckCourses({
    store: round2.store,
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: { id: 9801, title: '跨状态待核实', approval_status: 1, body: '<p>正常内容</p>' },
    }),
  });
  assert.deepEqual(round3.signedUp, [9801], 'recovered detail signs up next round');
  assert.equal(JSON.parse(round3.store.bit_sc_cache)['1'][2], 9801);
  const unv3 = JSON.parse(round3.store.bit_sc_unverified || '{}');
  assert.ok(!(unv3.p || []).some((e) => Number(e.id) === 9801), 'pending cleared after recovery');
});

test('H2-1 terminal handled marker rebuilt on load: transient does not requeue and water crosses', async () => {
  const row = courseRow(9901, { title: '终局活动', surplus: 3 });
  const result = await runCheckCourses({
    store: {
      bit_sc_cache: '{"1":{"1":9800,"2":9800}}',
      bit_sc_pickup_mode: 'true',
      bit_sc_unverified: JSON.stringify({
        p: [],
        h: [{ id: 9901, cat: 1, st: 1, title: '终局活动', t: FIXED_NOW - 60000, terminal: true }],
      }),
    },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: () => { throw new Error('still offline'); },
    }),
  });
  assert.deepEqual(result.signedUp, []);
  assert.deepEqual(JSON.parse(result.store.bit_sc_cache), { 1: { 1: 9800, 2: 9901 } }, 'terminal id is crossed, not requeued');
  const unv = JSON.parse(result.store.bit_sc_unverified || '{}');
  assert.ok(!(unv.p || []).some((e) => Number(e.id) === 9901), 'terminal transient must not re-enter pending');
  assert.doesNotMatch(result.notices.join('\n'), /待下轮复查/);
});

test('H2-2 hold blocks POST without advancing water, including after it ages out', async () => {
  const holdKey = 'bit_sc_apply_hold_123_9802';
  const row = courseRow(9802, { title: '鲜锁活动', surplus: 3 });
  const autoSignupImpl = async (id, signedUp, token, headers, beforePost) => {
    const release = beforePost();
    if (!release) return { success: false, skipped: true, message: '账号、队列或安全设置变化，或上次提交待核实；未发起报名' };
    signedUp.push(id);
    return { success: true, message: 'ok', release };
  };
  const httpOk = listThenDetailHttp({
    ongoing: [row],
    detail: { id: 9802, title: '鲜锁活动', approval_status: 1, body: '<p>正常内容</p>' },
  });
  const round1 = await runCheckCourses({
    store: {
      bit_sc_cache: '{"1":9000}', bit_sc_pickup_mode: 'true',
      [holdKey]: `${FIXED_NOW - 60000}:fresh`,
    },
    httpGet: httpOk,
    autoSignupImpl,
  });
  assert.deepEqual(round1.signedUp, [], 'fresh hold must block POST');
  assert.equal(round1.store[holdKey], `${FIXED_NOW - 60000}:fresh`, 'fresh hold untouched');
  assert.ok(JSON.parse(round1.store.bit_sc_cache)['1'][2] < 9802, 'hold-blocked skipped must not advance water');
  const unv1 = JSON.parse(round1.store.bit_sc_unverified || '{}');
  assert.ok((unv1.p || []).some((e) => Number(e.id) === 9802), 'hold-blocked entered pending for recheck');
  assert.match(round1.notices.join('\n'), /bit_sc_apply_hold_123_9802/, 'visible notice names the hold key');

  const round2 = await runCheckCourses({
    store: round1.store,
    httpGet: httpOk,
    autoSignupImpl,
    nowMs: FIXED_NOW + 11 * 60 * 1000,
  });
  assert.deepEqual(round2.signedUp, [], 'aged-out hold must still block POST');
  assert.equal(round2.store[holdKey], `${FIXED_NOW - 60000}:fresh`, 'aged hold is not deleted');
  assert.ok(JSON.parse(round2.store.bit_sc_cache)['1'][2] < 9802, 'blocked retry must not advance water');
});

test('H2-2 enrollment unknown (skipped, enrollment===null) enters pending without advancing water', async () => {
  const row = courseRow(9803, { title: '状态未知活动', surplus: 3 });
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":9000}', bit_sc_pickup_mode: 'true' },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: { id: 9803, title: '状态未知活动', approval_status: 1, body: '<p>正常内容</p>' },
    }),
    autoSignupImpl: async () => ({ success: false, skipped: true, message: '无法确认个人报名状态' }),
  });
  assert.deepEqual(result.signedUp, []);
  assert.ok(JSON.parse(result.store.bit_sc_cache)['1'][2] < 9803, 'unknown enrollment must not advance water');
  const unv = JSON.parse(result.store.bit_sc_unverified || '{}');
  assert.ok((unv.p || []).some((e) => Number(e.id) === 9803), 'unknown enrollment entered pending');
  assert.match(result.notices.join('\n'), /待下轮复查/);
});

test('S1 direct path: confirmed already-enrolled clears own hold and advances water', async () => {
  const holdKey = 'bit_sc_apply_hold_123_9804';
  const row = courseRow(9804, { title: '已报名直报活动', surplus: 3 });
  const result = await runCheckCourses({
    store: {
      bit_sc_cache: '{"1":9000}', bit_sc_pickup_mode: 'true',
      [holdKey]: `${FIXED_NOW - 60000}:old`,
    },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: { id: 9804, title: '已报名直报活动', approval_status: 1, body: '<p>正常内容</p>' },
    }),
    autoSignupImpl: async () => ({ success: false, skipped: true, alreadyEnrolled: true, message: '已报名' }),
  });
  assert.deepEqual(result.signedUp, []);
  assert.equal(result.store.bit_sc_blacklist, '9804');
  const next = await runCheckCourses({
    store: result.store,
    httpGet: listThenDetailHttp({ ongoing: [row], detail: row }),
  });
  assert.equal(next.logs.some(line => line.includes('尝试自动报名')), false);
  assert.deepEqual(next.signedUp, []);
  assert.equal(result.store[holdKey], '', 'own hold cleared after confirmed enrollment');
  assert.equal(JSON.parse(result.store.bit_sc_cache)['1'][2], 9804, 'already-enrolled is terminal and advances water');
});

test('S3 status1 enqueue verifies detail unconditionally: approval=0 detail is not enqueued', async () => {
  let infoCalls = 0;
  const row = courseRow(9701, { title: '待入列活动' });
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":9000}' },
    httpGet: async (url) => {
      if (url.includes('/api/course/info/')) {
        infoCalls++;
        return { code: 200, data: { id: 9701, title: '待入列活动', approval_status: 0, body: '<p>正常内容</p>' } };
      }
      const u = new URL(url);
      const status = Number(u.searchParams.get('sign_status'));
      const items = status === 1 ? [row] : [];
      return { code: 200, data: { total: items.length, items } };
    },
  });
  assert.equal(infoCalls, 1, 'exactly one unconditional detail fetch before enqueue');
  assert.deepEqual(JSON.parse(result.store.bit_sc_signup_list), [], 'revoked-approval detail must not be enqueued');
  assert.doesNotMatch(result.notices.join('\n'), /已加入待报名列表/);
  assert.equal(JSON.parse(result.store.bit_sc_cache)['1'][1], 9701, 'approval terminal advances status1 water');
});

test('S3 status1 transient detail does not enqueue and blocks water1 until recovery', async () => {
  const row = courseRow(9702, { title: '待入列瞬时活动' });
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":9000}' },
    httpGet: async (url) => {
      if (url.includes('/api/course/info/')) throw new Error('detail offline');
      const u = new URL(url);
      const status = Number(u.searchParams.get('sign_status'));
      const items = status === 1 ? [row] : [];
      return { code: 200, data: { total: items.length, items } };
    },
  });
  assert.deepEqual(JSON.parse(result.store.bit_sc_signup_list), [], 'transient detail must not enqueue');
  assert.ok(JSON.parse(result.store.bit_sc_cache)['1'][1] < 9702, 'status1 water blocked by pending');
  const unv = JSON.parse(result.store.bit_sc_unverified || '{}');
  assert.ok((unv.p || []).some((e) => Number(e.id) === 9702 && Number(e.st) === 1), 'pending entry at status1');
});

test('S5a envelope msg=Unauthenticated. on detail is token expiry, not structural', async () => {
  const row = courseRow(6007, { title: '信封msg失效活动' });
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":5000}', bit_sc_blacklist_body_keywords: '研讨会' },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: { code: 200, msg: 'Unauthenticated.' },
    }),
  });
  assert.deepEqual(result.signedUp, []);
  assert.match(result.notices.join('\n'), /Token 已失效/);
  assert.doesNotMatch(result.notices.join('\n'), /详情待核实/);
  assert.equal(JSON.parse(result.store.bit_sc_cache)['1'][2], 5000, 'token-expiry abort must not advance water');
});

test('S5a envelope msg=记录不存在 on detail is structural (terminal), not transient', async () => {
  const row = courseRow(6008, { title: '信封msg不存在活动' });
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":5000}', bit_sc_blacklist_body_keywords: '研讨会' },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: { code: 404, msg: '记录不存在' },
    }),
  });
  assert.deepEqual(result.signedUp, []);
  assert.match(result.notices.join('\n'), /无法核实/);
  assert.equal(JSON.parse(result.store.bit_sc_cache)['1'][2], 6008, 'structural via msg advances water');
  const unv = JSON.parse(result.store.bit_sc_unverified || '{}');
  assert.ok(!(unv.p || []).some((e) => Number(e.id) === 6008), 'structural via msg is not kept pending');
});

test('S5a envelope msg=Unauthenticated. on precheck and POST is token expiry', async () => {
  // 预检
  let posts = 0;
  let beforePostCalls = 0;
  const autoSignupPre = loadAutoSignupUnit({
    httpGet: async () => ({ code: 200, msg: 'Unauthenticated.', data: { course_id: '42', is_apply: false } }),
    httpPost: async () => { posts++; return { code: 200 }; },
  });
  const resPre = await autoSignupPre(42, 'fixture', {}, () => { beforePostCalls++; return () => {}; });
  assert.equal(resPre.tokenExpired, true, 'precheck msg=Unauthenticated. must be token expiry');
  assert.equal(beforePostCalls, 0);
  assert.equal(posts, 0);

  // POST 信封
  let released = 0;
  const autoSignupPost = loadAutoSignupUnit({
    httpGet: async () => NOT_ENROLLED,
    httpPost: async () => ({ code: 200, msg: 'Unauthenticated.' }),
  });
  const resPost = await autoSignupPost(42, 'fixture', {}, () => () => { released++; });
  assert.equal(resPost.tokenExpired, true, 'POST msg=Unauthenticated. must be token expiry');
  assert.equal(released, 1);
});

test('S5b direct success releases hold unconditionally (even when blacklist write does not register)', async () => {
  const holdKey = 'bit_sc_apply_hold_123_9805';
  const row = courseRow(9805, { title: '成功释放活动', surplus: 3 });
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":9000}', bit_sc_pickup_mode: 'true' },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: { id: 9805, title: '成功释放活动', approval_status: 1, body: '<p>正常内容</p>' },
    }),
    autoSignupImpl: async (id, signedUp, token, headers, beforePost) => {
      const release = beforePost();
      assert.ok(release, 'hold claimed via beforePost');
      signedUp.push(id);
      return { success: true, message: 'ok', release };
    },
  });
  assert.deepEqual(result.signedUp, [9805]);
  assert.deepEqual(result.blacklistAdded, [9805]);
  assert.equal(result.store[holdKey], '', 'POST success must release hold regardless of blacklist outcome');
});

test('S5c addPending self-eviction under cap emits only the terminal notice, not also a pending notice', async () => {
  const seeded = Array.from({ length: 50 }, (_, i) => ({
    id: 9601 + i, cat: 1, st: 2, title: `种子待核实${9601 + i}`, t: FIXED_NOW + 60000,
  }));
  const row = courseRow(9701, { title: '活动9701', surplus: 3 });
  const result = await runCheckCourses({
    store: {
      bit_sc_cache: '{"1":9000}', bit_sc_pickup_mode: 'true',
      bit_sc_unverified: JSON.stringify({ p: seeded, h: [] }),
    },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: () => { throw new Error('detail offline'); },
    }),
  });
  assert.deepEqual(result.signedUp, []);
  const joined = result.notices.join('\n');
  assert.match(joined, /待核实超限/);
  assert.equal(joined.split('活动9701').length - 1, 1, 'same entry appears in exactly one notice bucket');
  assert.doesNotMatch(joined, /待下轮复查/, 'evicted entry must not also promise next-round recheck');
  const unv = JSON.parse(result.store.bit_sc_unverified || '{}');
  assert.ok(!(unv.p || []).some((e) => Number(e.id) === 9701), 'self-evicted entry is not pending');
});

function loadMonitorSignupChain({ store, notices, posts, isApply }) {
  const scope = {
    CONFIG: {
      tokenKey: 'bit_sc_token', signupListKey: 'bit_sc_signup_list',
      lastSignupKey: 'bit_sc_last_signup', blacklistKey: 'bit_sc_blacklist',
      blacklistKeywordsKey: 'bit_sc_blacklist_keywords',
      blacklistBodyKeywordsKey: 'bit_sc_blacklist_body_keywords',
      blacklistPlaceKeywordsKey: 'bit_sc_blacklist_place_keywords',
      applyUrl: 'https://fixture.invalid/apply', templateId: 'test', requestTimeoutMs: 50,
    },
    Date: createFakeDate(FIXED_NOW),
    console: { log() {}, error() {} },
    setTimeout: (fn) => { fn(); return 0; },
    $: {
      getdata: (k) => store[k],
      setdata: (v, k) => { store[k] = v; return true; },
      msg: (...a) => notices.push(a.join(' ')),
    },
    async httpGet(url) {
      if (url.includes('/api/course/status')) {
        const id = new URL(url).searchParams.get('course_id');
        return { code: 200, data: { course_id: id, is_apply: isApply } };
      }
      const id = Number(url.split('/').pop());
      return { code: 200, data: { id, title: '普通标题', body: '<p>正常</p>', time_place: '体育场', approval_status: 1 } };
    },
    async httpPost(options) {
      posts.push(JSON.parse(options.body));
      return { code: 200, message: 'ok' };
    },
    getDurationByIdIfTime: async () => null,
    addToBlacklist: () => '',
  };
  vm.runInNewContext(monitor.slice(monitor.indexOf('function addToBlacklist'), monitor.indexOf('// --- Env Polyfill ---')), scope);
  const guards = monitor.slice(monitor.indexOf('function readSignupQueue'), monitor.indexOf('function normalizeFilterList'));
  vm.runInNewContext(guards, scope);
  const region = monitor.slice(monitor.indexOf('function stripHtmlToText'), monitor.indexOf('function parseDurationMinutes'));
  vm.runInNewContext(region, scope);
  const recovery = monitor.slice(monitor.indexOf('function parseSignupHoldTimestamp'), monitor.indexOf('function matchesCourseFilters'));
  vm.runInNewContext(recovery, scope);
  const autoSignupRegion = monitor.slice(monitor.indexOf('async function getPersonalEnrollment'), monitor.indexOf('async function checkSignupList'));
  vm.runInNewContext(autoSignupRegion, scope);
  return helpers(monitor, 'async function checkSignupList', 'function httpGet', scope, 'checkSignupList');
}

test('S1/S2 checkSignupList: fresh hold blocks POST, retains row, and notifies with hold key and guidance', async () => {
  const freshValue = `${FIXED_NOW - 60000}:fresh`;
  const queued = [{ user_id: '123', id: 7101, title: '普通标题', time: '2020-01-01 00:00:00' }];
  const store = {
    bit_sc_token: 'fixture', bit_sc_signup_list: JSON.stringify(queued), bit_sc_blacklist: '',
    bit_sc_apply_hold_123_7101: freshValue,
  };
  const notices = [];
  const posts = [];
  const checkSignupList = loadMonitorSignupChain({ store, notices, posts, isApply: false });
  await checkSignupList('fixture', {}, '123');
  assert.equal(posts.length, 0, 'fresh hold must block repost');
  assert.equal(store.bit_sc_apply_hold_123_7101, freshValue, 'fresh hold untouched');
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), queued, 'row retained for next round');
  const joined = notices.join('\n');
  assert.match(joined, /bit_sc_apply_hold_123_7101/, 'notification names the hold key');
  assert.match(joined, /7101/, 'notification names the course');
});

test('S1 checkSignupList: confirmed already-enrolled clears own hold and removes row', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_signup_list: JSON.stringify([{ user_id: '123', id: 7101, title: '普通标题', time: '2020-01-01 00:00:00' }]),
    bit_sc_blacklist: '',
    bit_sc_apply_hold_123_7101: `${FIXED_NOW - 60000}:old`,
  };
  const notices = [];
  const posts = [];
  const checkSignupList = loadMonitorSignupChain({ store, notices, posts, isApply: true });
  await checkSignupList('fixture', {}, '123');
  assert.equal(posts.length, 0);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), [], 'already-enrolled row removed');
  assert.equal(store.bit_sc_blacklist, '7101');
  assert.equal(store.bit_sc_apply_hold_123_7101, '', 'own hold cleared after confirmed enrollment');
});

test('S5b checkSignupList success releases hold unconditionally', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_signup_list: JSON.stringify([{ user_id: '123', id: 7101, title: '普通标题', time: '2020-01-01 00:00:00' }]),
    bit_sc_blacklist: '',
  };
  const notices = [];
  const posts = [];
  const checkSignupList = loadMonitorSignupChain({ store, notices, posts, isApply: false });
  await checkSignupList('fixture', {}, '123');
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), []);
  assert.equal(store.bit_sc_apply_hold_123_7101, '', 'success must release claimed hold regardless of blacklist outcome');
});

// 第3轮确认复审建议补的边角回归：认领因队列变化失败（无 holdBlocked）走终局推进，不得误入 pending。
test('H2-2b claim failure from queue change (no holdBlocked) is terminal: water advances, no pending', async () => {
  const row = courseRow(9805, { title: '队列变化活动', surplus: 3 });
  const autoSignupImpl = async (id, signedUp, token, headers, beforePost) => {
    const release = beforePost();
    if (!release) return { success: false, skipped: true, message: '账号、队列或安全设置变化，或上次提交待核实；未发起报名' };
    signedUp.push(id);
    return { success: true, message: 'ok', release };
  };
  const result = await runCheckCourses({
    store: {
      bit_sc_cache: '{"1":9000}', bit_sc_pickup_mode: 'true',
      // 直报认领时队列里已有同 id 行 → claimSignup current() 复核失败返回 null（非占位锁原因）
      bit_sc_signup_list: JSON.stringify([{ user_id: '123', id: 9805, title: '队列变化活动', time: '2020-01-01 00:00:00' }]),
    },
    httpGet: listThenDetailHttp({
      ongoing: [row],
      detail: { id: 9805, title: '队列变化活动', approval_status: 1, body: '<p>正常内容</p>' },
    }),
    autoSignupImpl,
  });
  assert.deepEqual(result.signedUp, [], 'queue-changed claim must not POST');
  assert.equal(JSON.parse(result.store.bit_sc_cache)['1'][2], 9805, 'queue-changed skipped is terminal and advances water');
  const unv = JSON.parse(result.store.bit_sc_unverified || '{}');
  assert.ok(!(unv.p || []).some((e) => Number(e.id) === 9805), 'queue-changed skipped must not enter pending');
});

// 第3轮确认复审建议补的边角回归：处理中 token 被更换后，确证已报名也不得删除原账号占位锁。
// 用真实到点链（loadDueSignupChecker，store 为同一引用），在假报名返回前拟态预检后令牌变更。
test('S1b token changed mid-round: confirmed-enrolled path must not clear the previous account hold', async () => {
  const holdKey = 'bit_sc_apply_hold_123_7101';
  const holdValue = `${FIXED_NOW - 60000}:old`;
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_signup_list: JSON.stringify([{ user_id: '123', id: 7101, title: '普通标题', time: '2020-01-01 00:00:00' }]),
    bit_sc_blacklist: '',
    [holdKey]: holdValue,
  };
  const checkSignupList = loadDueSignupChecker({
    store, notices: [],
    httpGet: async () => ({ code: 200, data: { id: 7101, title: '普通标题', body: '<p>正常</p>', time_place: '体育场' } }),
    autoSignup: async () => {
      store.bit_sc_token = 'other';
      return { success: false, skipped: true, alreadyEnrolled: true, message: '已报名' };
    },
  });
  await checkSignupList('fixture', {}, '123');
  assert.equal(store[holdKey], holdValue, 'hold of previous account must survive token change');
});



test('monitor retries status reads before and after an ambiguous submission without repeating POST', async () => {
  const calls = [];
  const responses = [new Error('offline'), {code: 503}, NOT_ENROLLED, null,
    {code: 200, data: {course_id: 42, is_apply: true}}];
  const signup = loadAutoSignupUnit({
    async httpGet(url, headers, timeout, retries) {
      calls.push(['GET', retries]);
      const value = responses.shift();
      if (value instanceof Error) throw value;
      return value;
    },
    async httpPost(options, timeout, retries) {
      calls.push(['POST', retries]);
      throw new Error('timeout');
    },
  });
  const result = await signup(42, 'fixture', {}, () => () => {});
  assert.equal(result.success, true);
  assert.match(result.message, /复查确认已报名/);
  assert.deepEqual(calls, ['GET','GET','GET','POST','GET','GET'].map(method => [method, 0]));
});

function loadTimePlaceParser() {
  return helpers(
    monitor,
    'function stripHtmlToText',
    'function parseDurationMinutes',
    {},
    '({ formatCourseActivityTime, formatCoursePlace, formatCourseSignupTime, collectCourseTextFields, findKeywordInFields })',
  );
}

test('time/place parser resolves real activity time from Chinese free text (not signup or check-in window)', () => {
  const p = loadTimePlaceParser();
  const now = FIXED_NOW;
  assert.equal(p.formatCourseActivityTime({
    time_place: '11月28日15:00-17:00\n徐特立图书馆626会议室',
    sign_start_time: '2026-11-26 12:00',
    sign_in_start_time: '2026-11-28 14:30:00',
    sign_out_end_time: '2026-11-29 06:00:00',
    created_at: '2026-11-20T10:00:00+08:00',
    activity_start_time: '2026-11-28 14:57:00',
  }, now), '2026-11-28 15:00-17:00');
  assert.equal(p.formatCourseActivityTime({
    time_place: '一、决赛时间\n2026年12月13日（周日）下午14：30\n二、决赛地点\n良乡校区文博中心音乐厅',
  }, now), '2026-12-13 14:30');
  assert.equal(p.formatCourseActivityTime({
    time_place: '活动时间：2026年4月20日（谷雨）上午11点-下午2点\n活动地点：北京理工大学良乡校区北校区行政楼前广场',
  }, now), '2026-04-20 11:00-14:00');
  assert.equal(p.formatCourseActivityTime({
    time_place: '时间：报名截止后的一周时间内。\n地点：线上。',
    sign_start_time: '2026-12-01 10:00',
  }, now), '');
  assert.equal(p.formatCourseSignupTime('0'), '已开放');
  assert.equal(p.formatCourseSignupTime(0), '已开放');
  assert.equal(p.formatCourseSignupTime(undefined), '未知');
});

test('place parser extracts clean venue from structured fields, mixed time_place text, and fences', () => {
  const p = loadTimePlaceParser();
  assert.equal(p.formatCoursePlace({ activity_address: '良乡校区文博中心大剧场', time_place: '其它地点' }), '文博中心大剧场');
  assert.equal(p.formatCoursePlace({ time_place: '时间：2026年12月11日 9:00-12:00\n地点：良乡北校区综合教学楼B109演艺厅' }), '综合教学楼B109演艺厅');
  assert.equal(p.formatCoursePlace({ time_place: '一、决赛时间\n2026年12月13日（周日）下午14：30\n二、决赛地点\n良乡校区文博中心音乐厅' }), '文博中心音乐厅');
  assert.equal(p.formatCoursePlace({ time_place: '11月28日15:00-17:00\n徐特立图书馆626会议室' }), '徐特立图书馆626会议室');
  assert.equal(p.formatCoursePlace({ time_place: '9.28晚理教' }), '理教');
  assert.equal(p.formatCoursePlace({ time_place: '线上' }), '线上');
  assert.equal(p.formatCoursePlace({ time_place: '略', sign_in_address: [{ address: '北京理工大学(良乡校区)徐特立图书馆', range: 3000 }] }), '徐特立图书馆');
  assert.equal(p.formatCoursePlace({ time_place: '1', sign_in_address: [] }), '');
});

test('place blacklist can match fence address from sign_in_address array objects', () => {
  const p = loadTimePlaceParser();
  const course = {
    id: 7001,
    title: '普通讲座',
    time_place: '时间：11月27日（周五）14:30-16:30\n地点：良乡校区东区文萃楼圆形报告厅一层',
    sign_in_address: [{ address: '北京理工大学(良乡校区)徐特立图书馆', range: 3000 }],
  };
  const hit = p.findKeywordInFields(p.collectCourseTextFields(course, 'place'), ['徐特立图书馆']);
  assert.deepEqual({ ...hit }, { keyword: '徐特立图书馆', field: 'sign_in_address' });
  const cleaned = p.findKeywordInFields(p.collectCourseTextFields(course, 'place'), ['东区文萃楼圆形报告厅一层']);
  assert.deepEqual({ ...cleaned }, { keyword: '东区文萃楼圆形报告厅一层', field: 'time_place' });
});

test('monitor notice renders parsed activity time and clean place instead of raw time_place blob', async () => {
  const course = {
    id: 7001,
    title: ' parsed 课程 ',
    sign_start_time: '2026-12-15 11:00',
    time_place: '11月28日15:00-17:00\n徐特立图书馆626会议室',
    activity_start_time: '2026-11-28 14:57:00',
    college: '[]', grade: '[]', student_type: '[]',
  };
  const result = await runCheckCourses({
    store: { bit_sc_cache: '{"1":7000}' },
    httpGet: async (url) => {
      if (url.includes('/api/course/info/')) return { code: 200, data: { id: 7001, title: 'parsed 课程', approval_status: 1 } };
      return { code: 200, data: { total: 1, items: [course] } };
    },
  });
  const notice = result.notices.join('\n');
  assert.match(notice, /🕒 活动时间: 2026-11-28 15:00-17:00/);
  assert.match(notice, /⏰ 报名时间: 2026-12-15 11:00/);
  assert.match(notice, /📍 活动地点: 徐特立图书馆626会议室/);
  assert.doesNotMatch(notice, /11月28日15:00-17:00\n/);
});
