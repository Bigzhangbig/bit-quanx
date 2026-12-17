const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const signup = fs.readFileSync(path.join(__dirname, '../dekt_signup.js'), 'utf8');

function slice(source, start, end, required = true) {
  const a = source.indexOf(start);
  if (a < 0) {
    if (required) assert.fail(`anchor not found: ${start}`);
    return '';
  }
  const b = source.indexOf(end, a);
  assert.ok(b > a, `end anchor not found: ${end} after ${start}`);
  return source.slice(a, b);
}

const DEFAULT_CONFIG = {
  tokenKey: 'bit_sc_token',
  signupListKey: 'bit_sc_signup_list',
  notifyNoUpdateKey: 'bit_sc_notify_no_update',
  lastSignupKey: 'bit_sc_last_signup',
  blacklistKey: 'bit_sc_blacklist',
  blacklistKeywordsKey: 'bit_sc_blacklist_keywords',
  blacklistBodyKeywordsKey: 'bit_sc_blacklist_body_keywords',
  blacklistPlaceKeywordsKey: 'bit_sc_blacklist_place_keywords',
  applyUrl: 'https://fixture.invalid/api/course/apply',
  myListUrl: 'https://fixture.invalid/api/course/list/my?page=1&limit=20&check_status=0',
  infoUrl: 'https://fixture.invalid/api/course/info',
  templateId: 'test-template',
  maxWaitTime: 20 * 60 * 1000,
  checkInterval: 5000,
  requestTimeoutMs: 50,
  requestRetries: 0,
  preambleBudgetMs: 5 * 60 * 1000,
  batchBudgetMsPerTask: 120 * 1000,
  watchdogBufferMs: 60 * 1000,
  holdRecoveryMs: 10 * 60 * 1000,
  maxTotalWaitMs: 40 * 60 * 1000,
};

const SLICES = [
  ['function normalizeAuthToken', '(async () => {'],
  ['function readSignupQueue', 'async function main'],
  ['async function main', 'async function waitAndLog'],
  ['async function waitAndLog', 'async function getMyCourses'],
  ['async function getMyCourses', '// 将富文本'],
  ['function stripHtmlToText', '// 接口只读；确认不到状态时不提交报名。'],
  ['async function getPersonalEnrollment', 'function httpGet'],
  ['function httpRequestWithRetry', 'function computeCourseInfoMessage'],
  ['function computeCourseInfoMessage', 'async function getUserIdFromApi'],
];

function loadSignup(scope) {
  const code = SLICES.map(([s, e, req]) => slice(signup, s, e, req !== false)).join('\n') +
    '\n;globalThis.__exports = {' +
    'main: typeof main === "function" ? main : null,' +
    'parseSignupTimeMs: typeof parseSignupTimeMs === "function" ? parseSignupTimeMs : null,' +
    'mergeSignupListForWriteback: typeof mergeSignupListForWriteback === "function" ? mergeSignupListForWriteback : null,' +
    'isCourseApproved: typeof isCourseApproved === "function" ? isCourseApproved : null,' +
    'getMyCourses, getCourseInfo, computeCourseInfoMessage,' +
    'shouldSkipBlacklistedSignup, getPersonalEnrollment, autoSignup, httpRequestWithRetry, waitAndLog,' +
    'CONFIG: typeof CONFIG === "object" && CONFIG ? CONFIG : null' +
    '};';
  vm.runInNewContext(signup.slice(signup.indexOf('function addToBlacklist')), scope);
  vm.runInNewContext(code, scope);
  return scope.__exports;
}

function unitScope(overrides = {}) {
  return {
    CONFIG: { ...DEFAULT_CONFIG },
    console: { log() {}, error() {} },
    log() {},
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout() {},
    $: { name: 'fixture', getdata: () => '', setdata() {}, msg() {}, done() {} },
    httpGet: async () => { throw new Error('unexpected httpGet'); },
    httpPost: async () => { throw new Error('unexpected httpPost'); },
    getWechatJumpLink: async () => null,
    getUserIdFromApi: async () => '',
    addToBlacklist: () => '',
    ...overrides,
  };
}

const err401 = () => {
  const e = new Error('HTTP 401');
  e.status = 401;
  e.body = 'unauthorized';
  return e;
};

// 北京时间 2026-12-15 12:00:00
const START_MS = Date.UTC(2026, 11, 15, 4, 0, 0);

function createVirtualClock(startMs) {
  let now = startMs;
  let seq = 0;
  const timers = new Map();
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const fakeSetTimeout = (fn, ms = 0) => {
    const id = ++seq;
    timers.set(id, { fireAt: now + Math.max(0, Number(ms) || 0), fn });
    return id;
  };
  const fakeClearTimeout = (id) => { timers.delete(id); };
  async function flush() {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  }
  async function runUntilIdle(maxSteps = 5000) {
    await flush();
    let steps = 0;
    while (timers.size > 0 && steps++ < maxSteps) {
      let next = Infinity;
      for (const t of timers.values()) next = Math.min(next, t.fireAt);
      if (next > now) now = next;
      const due = [...timers.entries()]
        .filter(([, t]) => t.fireAt <= now)
        .sort((a, b) => a[1].fireAt - b[1].fireAt || a[0] - b[0]);
      for (const [id, t] of due) { timers.delete(id); t.fn(); }
      await flush();
    }
    await flush();
  }
  return { FakeDate, setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout, runUntilIdle, now: () => now };
}

function createHttpMocks({ clock, myList, status, detail, post, onPost } = {}) {
  const calls = { get: [], post: [] };
  const httpGet = async (url) => {
    calls.get.push(url);
    if (url.includes('/api/course/list/my')) {
      const page = Number(new URL(url).searchParams.get('page') || 1);
      if (typeof myList === 'function') return myList(page, url);
      const items = (myList && myList.items) || [];
      return { code: 200, data: { items, total: myList && myList.total != null ? myList.total : items.length } };
    }
    if (url.includes('/api/course/status')) {
      const id = new URL(url).searchParams.get('course_id');
      if (status) return status(id, url);
      return { code: 200, data: { course_id: id, is_apply: false } };
    }
    if (url.includes('/api/course/info/')) {
      const id = url.split('/').pop();
      if (detail) return detail(id, url);
      return { code: 200, data: { id: Number(id), sign_status: 2 } };
    }
    throw new Error('unexpected GET: ' + url);
  };
  const httpPost = async (options) => {
    const body = JSON.parse(options.body);
    calls.post.push({ id: body.course_id, at: clock ? clock.now() : 0, url: options.url });
    if (onPost) onPost(body.course_id);
    if (post) return post(body.course_id, options);
    return { code: 200, message: '报名成功' };
  };
  return { httpGet, httpPost, calls };
}

function baseStore(items) {
  return {
    bit_sc_token: 'fixture',
    bit_sc_signup_list: JSON.stringify(items.map(row => row && ({ user_id: '123', ...row }))),
    bit_sc_blacklist: '',
    bit_sc_blacklist_keywords: '',
    bit_sc_blacklist_body_keywords: '',
    bit_sc_blacklist_place_keywords: '',
  };
}

function loadMain({ store, clock, httpGet, httpPost, notices, getUserIdFromApi }) {
  const scope = unitScope({
    Date: clock.FakeDate,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    $: {
      name: 'fixture',
      getdata: (k) => store[k],
      setdata: (v, k) => { store[k] = v; },
      msg: (...args) => notices.push(args.join(' ')),
      done() {},
    },
    getUserIdFromApi: getUserIdFromApi || (async () => '123'),
    httpGet, httpPost,
  });
  return loadSignup(scope);
}

async function settleMain(running) {
  let timer;
  try {
    await Promise.race([
      running,
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('main() did not settle')), 3000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const idsOf = (list) => list.map((x) => (x && x.id != null ? x.id : null));

// vm 沙箱内构造的对象/数组与测试 realm 原型不同，deepEqual 前经 JSON 归一化
const plain = (v) => JSON.parse(JSON.stringify(v));

// ---------------------------------------------------------------- merge 写回

test('mergeSignupListForWriteback drops only completed versions and never restores deleted rows', () => {
  const { mergeSignupListForWriteback } = loadSignup(unitScope());
  const latest = [{ id: 1, t: 'a' }, { id: 2, t: 'b' }, { id: '3', t: 'c-new' }];
  const finished = [{ id: 2, t: 'b' }, { id: 4, t: 'deleted' }, { id: '3', t: 'c-old' }];
  assert.deepEqual(plain(mergeSignupListForWriteback(latest, finished)), [latest[0], latest[2]]);
  assert.deepEqual(plain(mergeSignupListForWriteback(latest, [])), latest);
  assert.deepEqual(plain(mergeSignupListForWriteback([], finished)), []);
});

// ---------------------------------------------------------------- 时间解析

test('parseSignupTimeMs: zero means immediate, numeric seconds convert, bare time is UTC+8, junk is null', () => {
  const { parseSignupTimeMs } = loadSignup(unitScope());
  assert.equal(typeof parseSignupTimeMs, 'function');

  assert.equal(parseSignupTimeMs('0'), 0);
  assert.equal(parseSignupTimeMs(0), 0);

  // 秒级数值转毫秒（数值本身不崩溃）
  assert.equal(parseSignupTimeMs(1765785600), 1765785600000);
  assert.equal(parseSignupTimeMs('1765785600'), 1765785600000);
  // 毫秒级原样
  assert.equal(parseSignupTimeMs(1765785600000), 1765785600000);
  assert.equal(parseSignupTimeMs('1765785600000'), 1765785600000);

  // 裸时间按 UTC+8：2026-12-15 12:00:00(北京) = UTC 04:00
  assert.equal(parseSignupTimeMs('2026-12-15 12:00:00'), Date.UTC(2026, 11, 15, 4, 0, 0));
  assert.equal(parseSignupTimeMs('2026-12-15 12:00'), Date.UTC(2026, 11, 15, 4, 0, 0));
  assert.equal(parseSignupTimeMs('2026/12/15 12:00:00'), Date.UTC(2026, 11, 15, 4, 0, 0));
  // 带时区 ISO 按真实时区
  assert.equal(parseSignupTimeMs('2026-12-15T04:00:00Z'), Date.UTC(2026, 11, 15, 4, 0, 0));

  // 空/缺失/非法 → null，绝不等于 0
  for (const v of ['', '   ', null, undefined, 'not-a-date', '2026-13-01 10:00:00', '2026-02-30 10:00:00', '2026-12-15 25:00:00', NaN]) {
    assert.equal(parseSignupTimeMs(v), null, `expected null for ${String(v)}`);
  }
});

// ---------------------------------------------------------------- main 两阶段

test('main two-phase: due tasks run before future head; loops to later future tasks within budget', async () => {
  const clock = createVirtualClock(START_MS);
  const items = [
    { id: 101, title: '未来课程', time: '2026-12-15 12:10:00' },
    { id: 102, title: '立即课程', time: '0' },
    { id: 103, title: '更晚课程', time: '2026-12-15 12:15:00' },
  ];
  const store = baseStore(items);
  const notices = [];
  const { httpGet, httpPost, calls } = createHttpMocks({ clock });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });

  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post.map((p) => p.id), [102, 101, 103], 'immediate task posts before future head, later future also awaited in budget');
  assert.equal(calls.post[0].at, START_MS, 'due task processed without waiting');
  assert.equal(calls.post[1].at, START_MS + 10 * 60 * 1000, 'nearest future processed at its time');
  assert.equal(calls.post[2].at, START_MS + 15 * 60 * 1000, 'second future processed at its time without waiting for next cron');
  assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [], 'all in-budget tasks finished');
});

test('main: future task beyond maxWaitTime is retained without waiting', async () => {
  const clock = createVirtualClock(START_MS);
  const items = [
    { id: 201, title: '远期课程', time: '2026-12-15 12:30:00' },
    { id: 202, title: '立即课程', time: '0' },
  ];
  const store = baseStore(items);
  const notices = [];
  const { httpGet, httpPost, calls } = createHttpMocks({ clock });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });

  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post.map((p) => p.id), [202]);
  assert.ok(clock.now() < START_MS + 60 * 1000, `should not wait 30min, virtual now advanced to ${clock.now() - START_MS}ms`);
  assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [201]);
});

test('main: numeric time does not crash, empty/illegal time retained unattempted, one failure does not block batch', async () => {
  const clock = createVirtualClock(START_MS);
  const items = [
    { id: 301, title: '秒级数值时间', time: Math.floor(START_MS / 1000) - 3600 },
    null,
    { id: 302, title: '空时间', time: '' },
    { id: 303, title: '非法时间', time: 'not-a-date' },
    { id: 305, title: '会网络失败的课程', time: '0' },
    { id: 304, title: '立即课程', time: '0' },
  ];
  const store = baseStore(items);
  const notices = [];
  const statusCalls = [];
  const { httpGet, httpPost, calls } = createHttpMocks({
    clock,
    status: async (id) => {
      statusCalls.push(Number(id));
      if (id === '301') throw new Error('offline');
      return { code: 200, data: { course_id: id, is_apply: false } };
    },
    post: async (id) => {
      if (id === 305) throw new Error('ETIMEDOUT');
      return { code: 200, message: '报名成功' };
    },
  });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });

  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.ok(statusCalls.includes(301), 'numeric-time task was attempted (due)');
  assert.ok(!statusCalls.includes(302) && !statusCalls.includes(303), 'empty/illegal time never attempted');
  assert.deepEqual(calls.post.map((p) => p.id), [305, 304], 'failed POST does not block later tasks');
  assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [301, null, 302, 303, 305],
    'only the truly finished task (304) is removed');
  assert.ok(!notices.some((n) => n.includes('报名失败')), 'network failure sends no terminal failure notice');
});

test('main merge writeback preserves tasks added by monitor during the run', async () => {
  const clock = createVirtualClock(START_MS);
  const items = [
    { id: 401, title: '立即课程', time: '0' },
    { id: 402, title: '明日课程', time: '2026-12-16 12:00:00' },
  ];
  const store = baseStore(items);
  const notices = [];
  const { httpGet, httpPost } = createHttpMocks({
    clock,
    onPost: () => {
      // 模拟运行期间监控脚本向同一列表新增任务
      store.bit_sc_signup_list = JSON.stringify([...JSON.parse(store.bit_sc_signup_list), { id: 999, title: '期间新增', time: '0' }]);
    },
  });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });

  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [402, 999],
    'finished 401 removed, concurrent addition 999 preserved');
});

test('main: server explicit rejection removes task and notifies failure', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([{ id: 601, title: '已满课程', time: '0' }]);
  const notices = [];
  const { httpGet, httpPost } = createHttpMocks({
    clock,
    post: async () => ({ code: 400, message: '名额已满' }),
  });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });

  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), []);
  assert.ok(notices.some((n) => n.includes('报名失败') && n.includes('名额已满')));
});

test('main: blacklisted task is removed without posting', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([{ id: 701, title: '拉黑课程', time: '0' }]);
  store.bit_sc_blacklist = '701';
  const notices = [];
  const { httpGet, httpPost, calls } = createHttpMocks({ clock });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });

  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post, []);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), []);
  assert.ok(notices.some((n) => n.includes('黑名单')));
});

test('scenario S3: 223s preamble + tasks 20min later all succeed and write back (watchdog does not misfire)', async () => {
  const clock = createVirtualClock(START_MS);
  const items = [
    { id: 801, title: '任务一', time: '2026-12-15 12:20:00' },
    { id: 802, title: '任务二', time: '2026-12-15 12:20:00' },
    { id: 803, title: '任务三', time: '2026-12-15 12:20:00' },
  ];
  const store = baseStore(items);
  const notices = [];
  const { httpGet, httpPost, calls } = createHttpMocks({
    clock,
    myList: async () => {
      await new Promise((r) => clock.setTimeout(r, 223 * 1000));
      return { code: 200, data: { items: [], total: 0 } };
    },
  });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });
  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post.map((p) => p.id), [801, 802, 803], 'all three tasks post despite long preamble');
  assert.equal(calls.post[0].at, START_MS + 20 * 60 * 1000, 'first task posts at its target time');
  assert.ok(calls.post.every((p) => p.at >= START_MS + 20 * 60 * 1000 && p.at < START_MS + 21 * 60 * 1000));
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), [], 'finished tasks written back');
  assert.ok(!notices.some((n) => n.includes('脚本超时') || n.includes('脚本异常')), `no timeout/exception notice: ${notices.join(' | ')}`);
});

test('scenario watchdog mid-wait: writesStopped during wait keeps finished writeback, retains future task, sends timeout notice', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([
    { id: 901, title: '立即任务', time: '0' },
    { id: 902, title: '十分钟后任务', time: '2026-12-15 12:10:00' },
  ]);
  const notices = [];
  let exRef = null;
  const { httpGet, httpPost, calls } = createHttpMocks({
    clock,
    onPost: (id) => { if (id === 901 && exRef) exRef.CONFIG.writesStopped = true; },
  });
  exRef = loadMain({ store, clock, httpGet, httpPost, notices });
  const running = exRef.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post.map((p) => p.id), [901], 'future task not executed after watchdog stop');
  assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [902], 'finished 901 written back, 902 retained');
  assert.ok(notices.some((n) => n.includes('脚本超时')), `timeout notice sent: ${notices.join(' | ')}`);
  assert.ok(!notices.some((n) => n.includes('脚本异常')), 'not reported as script exception');
});

test('scenario S5 main: detail timeout retains task with 待核实 notice and never posts', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([{ id: 911, title: '普通活动', time: '0' }]);
  const notices = [];
  const { httpGet, httpPost, calls } = createHttpMocks({
    clock,
    detail: async () => { throw new Error('ETIMEDOUT'); },
  });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });
  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post, []);
  assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [911], 'task retained');
  assert.ok(notices.some((n) => n.includes('详情待核实')), `待核实 notice: ${notices.join(' | ')}`);
});

function retryState(store) {
  return JSON.parse(store.bit_sc_signup_retry || '{}');
}

async function runRetainedDetail(store, notices) {
  const clock = createVirtualClock(START_MS);
  const { httpGet, httpPost, calls } = createHttpMocks({
    clock,
    detail: async () => { throw new Error('ETIMEDOUT'); },
  });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });
  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);
  return calls;
}

test('signup retry: first detail failure is recorded and notified; the same failure stays quiet', async () => {
  const store = baseStore([{ id: 911, title: '普通活动', time: '0' }]);
  const notices = [];
  const first = await runRetainedDetail(store, notices);
  assert.deepEqual(first.post, []);
  assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [911]);
  assert.equal(retryState(store)['123:911:0'].r, 'detail');
  assert.equal(retryState(store)['123:911:0'].t, START_MS);
  assert.equal(notices.filter((n) => n.includes('详情待核实')).length, 1);

  await runRetainedDetail(store, notices);
  assert.equal(notices.filter((n) => n.includes('详情待核实')).length, 1, 'same reason must not notify again');
  assert.equal(retryState(store)['123:911:0'].t, START_MS, 'first-failure time stays');
  assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [911]);
});

test('signup retry: detail failure older than 24h leaves the queue, clears state, and sends one terminal notice', async () => {
  const store = baseStore([{ id: 912, title: '超时活动', time: '0' }]);
  store.bit_sc_signup_retry = JSON.stringify({
    '123:912:0': { t: START_MS - 24 * 60 * 60 * 1000 - 1, r: 'detail', n: 'detail' },
  });
  const notices = [];
  const calls = await runRetainedDetail(store, notices);
  assert.deepEqual(calls.post, []);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), []);
  assert.deepEqual(retryState(store), {});
  assert.equal(notices.filter((n) => n.includes('超过24小时')).length, 1);
  assert.ok(notices.some((n) => n.includes('本次未提交报名')));
  assert.equal(notices.filter((n) => n.includes('详情待核实')).length, 0);
});

test('signup retry: unknown POST is recorded as post and the pending-result notice is sent once', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([{ id: 951, title: '待核实活动', time: '0' }]);
  const notices = [];
  const err = new Error('HTTP 503');
  err.status = 503;
  err.body = { message: '服务不可用' };
  async function once() {
    const { httpGet, httpPost, calls } = createHttpMocks({ clock, post: async () => { throw err; } });
    const ex = loadMain({ store, clock, httpGet, httpPost, notices });
    const running = ex.main();
    await clock.runUntilIdle();
    await settleMain(running);
    return calls;
  }
  const first = await once();
  assert.deepEqual(first.post.map((p) => p.id), [951]);
  assert.equal(retryState(store)['123:951:0'].r, 'post');
  assert.equal(notices.filter((n) => n.includes('报名结果待核实')).length, 1);
  const second = await once();
  assert.deepEqual(second.post, [], 'a fresh hold still blocks a blind resend');
  assert.equal(notices.filter((n) => n.includes('报名结果待核实')).length, 1);
  assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [951]);
});

test('signup retry: deleting a queue row prunes its state and keeps another user', async () => {
  const store = baseStore([{ id: 913, title: '仍在队列', time: '0' }]);
  store.bit_sc_signup_retry = JSON.stringify({
    '123:1:0': { t: START_MS - 1000, r: 'detail', n: 'detail' },
    '999:1:0': { t: 1, r: 'detail', n: 'detail' },
  });
  await runRetainedDetail(store, []);
  const state = retryState(store);
  assert.equal(state['123:1:0'], undefined);
  assert.deepEqual(state['999:1:0'], { t: 1, r: 'detail', n: 'detail' });
  assert.equal(state['123:913:0'].r, 'detail');
});

test('scenario: JSON-array ID blacklist removes due task without posting', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([{ id: 921, title: '拉黑活动', time: '0' }]);
  store.bit_sc_blacklist = '["921"]';
  const notices = [];
  const { httpGet, httpPost, calls } = createHttpMocks({ clock });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });
  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post, []);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), []);
  assert.ok(notices.some((n) => n.includes('ID黑名单')), `ID blacklist notice: ${notices.join(' | ')}`);
});

test('queued course in a later-blacklisted category is removed without posting', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([{ id: 922, title: '健康活动', time: '0' }]);
  store.bit_sc_auto_blacklist_categories = '["6"]';
  const notices = [];
  const { httpGet, httpPost, calls } = createHttpMocks({
    clock,
    detail: async () => ({ code: 200, data: { id: 922, title: '健康活动', approval_status: 1, status: 1, transcript_index_id: 6 } }),
  });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });
  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post, []);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), []);
  assert.ok(notices.some((n) => n.includes('栏目黑名单') && n.includes('健康生活')), `category notice: ${notices.join(' | ')}`);
});

test('scenario: two future times +5min and +25min both post on time when budget allows', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([
    { id: 931, title: '五分钟任务', time: '2026-12-15 12:05:00' },
    { id: 932, title: '二十五分钟任务', time: '2026-12-15 12:25:00' },
  ]);
  const notices = [];
  const { httpGet, httpPost, calls } = createHttpMocks({ clock });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });
  ex.CONFIG.maxWaitTime = 30 * 60 * 1000;
  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post.map((p) => p.id), [931, 932]);
  assert.equal(calls.post[0].at, START_MS + 5 * 60 * 1000);
  assert.equal(calls.post[1].at, START_MS + 25 * 60 * 1000, 'second task awaited in same run, not left to next cron');
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), []);
});

test('scenario S4 main: POST HTTP 422 releases hold, removes task, notice carries status and backend message', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([{ id: 941, title: '满员活动', time: '0' }]);
  const notices = [];
  const err = new Error('HTTP 422');
  err.status = 422;
  err.body = '{"message":"名额已满"}';
  const { httpGet, httpPost, calls } = createHttpMocks({
    clock,
    post: async () => { throw err; },
  });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });
  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post.map((p) => p.id), [941]);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), [], 'definitive rejection removed from list');
  assert.equal(store['bit_sc_apply_hold_123_941'], '', 'hold released on definitive rejection');
  assert.ok(notices.some((n) => n.includes('422') && n.includes('名额已满')), `notice carries status+message: ${notices.join(' | ')}`);
});

test('scenario S4 main: POST HTTP 503 retains task and hold, notice carries status and no-retry warning', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([{ id: 951, title: '待核实活动', time: '0' }]);
  const notices = [];
  const err = new Error('HTTP 503');
  err.status = 503;
  err.body = { message: '服务不可用' };
  const { httpGet, httpPost, calls } = createHttpMocks({
    clock,
    post: async () => { throw err; },
  });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });
  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post.map((p) => p.id), [951]);
  assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [951], 'unknown outcome retained for manual check');
  assert.ok(store['bit_sc_apply_hold_123_951'], 'hold retained so no blind resend');
  assert.ok(notices.some((n) => n.includes('503') && n.includes('不会自动重发')), `notice: ${notices.join(' | ')}`);
});

test('scenario: POST envelope code 401 stops the round and retains all remaining tasks', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([
    { id: 961, title: '任务一', time: '0' },
    { id: 962, title: '任务二', time: '0' },
  ]);
  const notices = [];
  const { httpGet, httpPost, calls } = createHttpMocks({
    clock,
    post: async (id) => (id === 961 ? { code: 401, message: '登录失效' } : { code: 200, message: '报名成功' }),
  });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });
  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post.map((p) => p.id), [961], 'round stops at 401, second task never posts');
  assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [961, 962], 'both tasks retained');
  assert.ok(notices.some((n) => n.includes('Token 已失效')));
});

// ---------------------------------------------------------------- 401

test('main: mid-loop 401 keeps remaining tasks, sends token notice, merges out only finished', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([
    { id: 501, title: '课程一', time: '0' },
    { id: 502, title: '课程二', time: '0' },
  ]);
  const notices = [];
  const { httpGet, httpPost, calls } = createHttpMocks({
    clock,
    status: async (id) => {
      if (id === '502') throw err401();
      return { code: 200, data: { course_id: id, is_apply: false } };
    },
  });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });

  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post.map((p) => p.id), [501]);
  assert.ok(notices.some((n) => n.includes('Token 已失效')), 'token-expired notice sent');
  assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [502], 'unfinished task retained, finished merged out');
});

test('main: getMyCourses 401 sends token notice and leaves stored list untouched', async () => {
  const clock = createVirtualClock(START_MS);
  const items = [{ id: 511, title: '课程', time: '0' }];
  const store = baseStore(items);
  const original = store.bit_sc_signup_list;
  const notices = [];
  const { httpGet, httpPost, calls } = createHttpMocks({
    clock,
    myList: async () => { throw err401(); },
  });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });

  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post, []);
  assert.equal(store.bit_sc_signup_list, original, 'list not cleared or rewritten');
  assert.ok(notices.some((n) => n.includes('Token 已失效')));
});

// ---------------------------------------------------------------- autoSignup 分类

function loadAutoSignup({ httpGet, httpPost }) {
  const scope = unitScope({ httpGet, httpPost });
  scope.CONFIG = { applyUrl: 'https://fixture.invalid/apply', templateId: 'tpl', requestTimeoutMs: 50 };
  return loadSignup(scope);
}

test('autoSignup: POST throw is networkError (retain), explicit 400 is a rejection', async () => {
  const okStatus = async (url) => {
    assert.ok(url.endsWith('/api/course/status?course_id=42'));
    return { code: 200, data: { course_id: '42', is_apply: false } };
  };

  const net = loadAutoSignup({
    httpGet: okStatus,
    httpPost: async () => { throw new Error('ETIMEDOUT'); },
  });
  const netResult = await net.autoSignup(42, {}, () => () => {});
  assert.equal(netResult.success, false);
  assert.equal(netResult.networkError, true);

  const rejected = loadAutoSignup({
    httpGet: okStatus,
    httpPost: async () => ({ code: 400, message: '名额已满' }),
  });
  const rejResult = await rejected.autoSignup(42, {}, () => () => {});
  assert.equal(rejResult.success, false);
  assert.ok(!rejResult.networkError, 'explicit server rejection is not networkError');
  assert.equal(rejResult.status, 400);
  assert.ok(rejResult.message.includes('400') && rejResult.message.includes('名额已满'), `rejection carries status+message: ${rejResult.message}`);

  const ok = loadAutoSignup({
    httpGet: okStatus,
    httpPost: async (options) => {
      assert.equal(JSON.parse(options.body).course_id, 42);
      return { code: 200, message: '报名成功' };
    },
  });
  assert.equal((await ok.autoSignup(42, {}, () => () => {})).success, true);
});

test('autoSignup HTTP classification: 422/400 release+terminal with status/message, 503/network retain hold, 401 stops', async () => {
  const okStatus = async () => ({ code: 200, data: { course_id: '42', is_apply: false } });
  const httpErr = (status, body) => { const e = new Error(`HTTP ${status}`); e.status = status; e.body = body; return e; };

  // HTTP 422（body 为 JSON 字符串）→ release + 终局拒绝，message 带状态码与后端文案
  {
    let releases = 0;
    const ex = loadAutoSignup({
      httpGet: okStatus,
      httpPost: async () => { throw httpErr(422, '{"code":422,"message":"名额已满"}'); },
    });
    const r = await ex.autoSignup(42, {}, () => () => { releases++; });
    assert.equal(r.success, false);
    assert.ok(!r.networkError);
    assert.equal(r.status, 422);
    assert.ok(r.message.includes('422') && r.message.includes('名额已满'), r.message);
    assert.equal(releases, 1, 'definitive 4xx releases hold');
  }

  // HTTP 400（body 为对象）→ 同上
  {
    let releases = 0;
    const ex = loadAutoSignup({
      httpGet: okStatus,
      httpPost: async () => { throw httpErr(400, { code: 400, message: '参数不正确' }); },
    });
    const r = await ex.autoSignup(42, {}, () => () => { releases++; });
    assert.equal(r.status, 400);
    assert.ok(r.message.includes('参数不正确'), r.message);
    assert.equal(releases, 1);
  }

  // HTTP 503 → 结果未知：不 release、不重发语义，message 带状态码
  {
    let releases = 0;
    const ex = loadAutoSignup({
      httpGet: okStatus,
      httpPost: async () => { throw httpErr(503, '{"message":"服务不可用"}'); },
    });
    const r = await ex.autoSignup(42, {}, () => () => { releases++; });
    assert.equal(r.networkError, true);
    assert.equal(r.status, 503);
    assert.ok(r.message.includes('503'), r.message);
    assert.equal(releases, 0, 'unknown outcome retains hold');
  }

  // 传输层断开 → 结果未知，不 release
  {
    let releases = 0;
    const ex = loadAutoSignup({
      httpGet: okStatus,
      httpPost: async () => { throw new Error('socket hangup'); },
    });
    const r = await ex.autoSignup(42, {}, () => () => { releases++; });
    assert.equal(r.networkError, true);
    assert.equal(releases, 0);
  }

  // HTTP 401 → release + 上抛（由外层整轮停止）
  {
    let releases = 0;
    const ex = loadAutoSignup({
      httpGet: okStatus,
      httpPost: async () => { throw err401(); },
    });
    await assert.rejects(ex.autoSignup(42, {}, () => () => { releases++; }), (e) => e.status === 401);
    assert.equal(releases, 1);
  }

  // HTTP 200 信封 code 401 → release + 上抛
  {
    let releases = 0;
    const ex = loadAutoSignup({
      httpGet: okStatus,
      httpPost: async () => ({ code: 401, message: '登录失效' }),
    });
    await assert.rejects(ex.autoSignup(42, {}, () => () => { releases++; }), (e) => e.status === 401);
    assert.equal(releases, 1);
  }
});

test('401 is distinguishable: getPersonalEnrollment/autoSignup propagate Error.status===401, other errors stay skipped', async () => {
  let posts = 0;
  const expired = loadAutoSignup({
    httpGet: async () => { throw err401(); },
    httpPost: async () => { posts++; return { code: 200 }; },
  });
  await assert.rejects(expired.autoSignup(42, {}, () => () => {}), (e) => e.status === 401);
  await assert.rejects(expired.getPersonalEnrollment(42, {}), (e) => e.status === 401);
  assert.equal(posts, 0);

  const offline = loadAutoSignup({
    httpGet: async () => { throw new Error('offline'); },
    httpPost: async () => { posts++; return { code: 200 }; },
  });
  assert.equal(await offline.getPersonalEnrollment(42, {}), null);
  assert.equal((await offline.autoSignup(42, {}, () => () => {})).skipped, true);
  assert.equal(posts, 0);
});

// ---------------------------------------------------------------- httpRequestWithRetry

function loadRetry($stub) {
  const scope = {
    console: { log() {}, error() {} },
    log() {},
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout() {},
    $: $stub,
  };
  vm.runInNewContext(
    slice(signup, 'function httpRequestWithRetry', 'function computeCourseInfoMessage') +
    '\n;globalThis.httpRequestWithRetry = httpRequestWithRetry;',
    scope,
  );
  return scope.httpRequestWithRetry;
}

test('httpRequestWithRetry: non-2xx rejects with .status/.body and only GET network errors retry', async () => {
  let getCalls = 0;
  const httpRequestWithRetry = loadRetry({
    get(req, cb) { getCalls++; cb(null, { statusCode: 401 }, 'token invalid'); },
    post() { throw new Error('unused'); },
  });
  await assert.rejects(
    httpRequestWithRetry('GET', { url: 'https://fixture.invalid/x' }, 50, 3),
    (e) => e.status === 401 && e.body === 'token invalid',
  );
  assert.equal(getCalls, 1, '401 is not retried');

  let postCalls = 0;
  const retry500 = loadRetry({
    get() { throw new Error('unused'); },
    post(req, cb) { postCalls++; cb(null, { statusCode: 500 }, 'server boom'); },
  });
  await assert.rejects(
    retry500('POST', { url: 'https://fixture.invalid/x' }, 50, 3),
    (e) => e.status === 500 && e.body === 'server boom',
  );
  assert.equal(postCalls, 1);

  let netCalls = 0;
  const retryNet = loadRetry({
    get(req, cb) { netCalls++; cb(new Error('socket hangup'), null, null); },
    post(req, cb) { netCalls++; cb(new Error('socket hangup'), null, null); },
  });
  await assert.rejects(retryNet('POST', { url: 'https://fixture.invalid/x' }, 50, 2), /socket hangup/);
  assert.equal(netCalls, 1, 'POST must not retry even with a nonzero retry budget');
  netCalls = 0;
  await assert.rejects(retryNet('GET', { url: 'https://fixture.invalid/x' }, 50, 2), /socket hangup/);
  assert.equal(netCalls, 3, 'GET retries up to retries+1 attempts');

  const okRetry = loadRetry({
    get(req, cb) { cb(null, { statusCode: 200 }, '{"code":200,"data":{"x":1}}'); },
    post() { throw new Error('unused'); },
  });
  assert.deepEqual(plain(await okRetry('GET', { url: 'https://fixture.invalid/x' }, 50, 0)), { code: 200, data: { x: 1 } });
});

test('httpRequestWithRetry: GET 502/503/429/408 retry at most once, POST and other 4xx never retry', async () => {
  // 503 后成功：共 2 次
  let calls = 0;
  const flaky = loadRetry({
    get(req, cb) { calls++; if (calls === 1) cb(null, { statusCode: 503 }, 'busy'); else cb(null, { statusCode: 200 }, '{"code":200,"data":{"x":1}}'); },
    post() { throw new Error('unused'); },
  });
  assert.deepEqual(plain(await flaky('GET', { url: 'https://fixture.invalid/x' }, 50, 3)), { code: 200, data: { x: 1 } });
  assert.equal(calls, 2, 'one status retry');

  // 持续 503：状态重试最多 1 次（总 2 次），不按 retries 多次重试
  let calls503 = 0;
  const always503 = loadRetry({
    get(req, cb) { calls503++; cb(null, { statusCode: 503 }, '{"message":"busy"}'); },
    post() { throw new Error('unused'); },
  });
  await assert.rejects(always503('GET', { url: 'https://fixture.invalid/x' }, 50, 3),
    (e) => e.status === 503);
  assert.equal(calls503, 2, 'status retry capped at one');

  // 422 不重试；POST 503 不重试
  let calls422 = 0;
  const unprocessable = loadRetry({
    get(req, cb) { calls422++; cb(null, { statusCode: 422 }, '{"message":"bad"}'); },
    post() { throw new Error('unused'); },
  });
  await assert.rejects(unprocessable('GET', { url: 'https://fixture.invalid/x' }, 50, 3), (e) => e.status === 422);
  assert.equal(calls422, 1);

  let post503 = 0;
  const postBusy = loadRetry({
    get() { throw new Error('unused'); },
    post(req, cb) { post503++; cb(null, { statusCode: 503 }, 'busy'); },
  });
  await assert.rejects(postBusy('POST', { url: 'https://fixture.invalid/x' }, 50, 3), (e) => e.status === 503);
  assert.equal(post503, 1, 'POST never retries');
});

// ---------------------------------------------------------------- getCourseInfo / computeCourseInfoMessage

test('getCourseInfo requests GET /api/course/info/{id} and tolerates failures as null', async () => {
  const urls = [];
  const ex = loadSignup(unitScope({
    httpGet: async (url) => {
      urls.push(url);
      return { code: 200, data: { id: 42, sign_status: 2 } };
    },
  }));
  const info = await ex.getCourseInfo(42, {});
  assert.deepEqual(urls, ['https://fixture.invalid/api/course/info/42']);
  assert.deepEqual(info, { id: 42, sign_status: 2 });

  const failing = loadSignup(unitScope({ httpGet: async () => { throw new Error('offline'); } }));
  assert.equal(await failing.getCourseInfo(42, {}), null);
  const coded = loadSignup(unitScope({ httpGet: async () => ({ code: 404, data: null }) }));
  assert.equal(await coded.getCourseInfo(42, {}), null);

  const mismatched = loadSignup(unitScope({ httpGet: async () => ({ code: 200, data: { id: 43, sign_status: 2 } }) }));
  assert.equal(await mismatched.getCourseInfo(42, {}), null, 'detail id mismatch rejected');

  const byCourseId = loadSignup(unitScope({ httpGet: async () => ({ code: 200, data: { course_id: 42, sign_status: 2 } }) }));
  assert.deepEqual(await byCourseId.getCourseInfo(42, {}), { course_id: 42, sign_status: 2 });
});

test('computeCourseInfoMessage maps real detail fields and never fabricates windows', () => {
  const { computeCourseInfoMessage } = loadSignup(unitScope());

  assert.deepEqual(plain(computeCourseInfoMessage(null, 't', 1)), { statusMsg: '报名成功', subMsg: '' });
  assert.equal(computeCourseInfoMessage({}, 't', 1).statusMsg, '报名成功');
  assert.equal(computeCourseInfoMessage({ sign_status: 1 }, 't', 1).statusMsg, '报名成功（未开始）');
  assert.equal(computeCourseInfoMessage({ sign_status: 2 }, 't', 1).statusMsg, '报名成功（进行中）');
  assert.equal(computeCourseInfoMessage({ sign_status: '3' }, 't', 1).statusMsg, '报名成功（已结束）');
  assert.equal(computeCourseInfoMessage({ status_label: '自定义状态' }, 't', 1).statusMsg, '报名成功（自定义状态）', 'status_label fallback keeps 报名成功 prefix');
  assert.equal(computeCourseInfoMessage({ sign_status_label: '报名进行中' }, 't', 1).statusMsg, '报名成功（报名进行中）', 'sign_status_label preferred over status_label');
  assert.equal(computeCourseInfoMessage({ sign_status_label: '报名进行中', status_label: '已发布' }, 't', 1).statusMsg, '报名成功（报名进行中）');
  assert.equal(computeCourseInfoMessage({ sign_status: 2, sign_status_label: '报名进行中' }, 't', 1).statusMsg, '报名成功（进行中）', 'sign_status mapping wins');

  const both = computeCourseInfoMessage(
    { sign_status: 2, sign_in_start_time: '10:00', sign_in_end_time: '11:00' }, 't', 1,
  );
  assert.ok(both.subMsg.includes('10:00 - 11:00'));

  const partial = computeCourseInfoMessage({ sign_in_start_time: '10:00' }, 't', 1);
  assert.equal(partial.subMsg, '', 'partial window fields are not fabricated');
});

// ---------------------------------------------------------------- getMyCourses 分页

test('getMyCourses pages by data.total with check_status=0 and dedupes by id/course_id', async () => {
  const urls = [];
  const ex = loadSignup(unitScope({
    httpGet: async (url) => {
      urls.push(url);
      const u = new URL(url);
      assert.equal(u.searchParams.get('check_status'), '0');
      assert.equal(u.searchParams.get('limit'), '20');
      const page = Number(u.searchParams.get('page'));
      if (page === 1) {
        return { code: 200, data: { total: 25, items: Array.from({ length: 20 }, (_, i) => (i % 2 ? { course_id: i + 1 } : { id: i + 1 })) } };
      }
      if (page === 2) {
        return { code: 200, data: { total: 25, items: [{ id: 20 }, { course_id: 21 }, { id: 22 }, { id: 23 }, { id: 24 }, { id: 25 }] } };
      }
      return { code: 200, data: { total: 25, items: [] } };
    },
  }));

  const courses = await ex.getMyCourses({});
  assert.equal(urls.length, 2, 'two pages for total=25');
  assert.equal(courses.length, 25, 'duplicate across pages removed');
  assert.deepEqual(
    plain(courses.map((c) => String(c.course_id != null ? c.course_id : c.id))),
    Array.from({ length: 25 }, (_, i) => String(i + 1)),
  );
});

test('getMyCourses: server clamps limit to 10 while total=56 fetches all 56 by raw count', async () => {
  const all = Array.from({ length: 56 }, (_, i) => ({ id: i + 1 }));
  let calls = 0;
  const ex = loadSignup(unitScope({
    httpGet: async (url) => {
      calls++;
      const page = Number(new URL(url).searchParams.get('page'));
      // 服务端无视 limit=20，每页只给 10 条
      return { code: 200, data: { total: 56, items: all.slice((page - 1) * 10, page * 10) } };
    },
  }));
  const courses = await ex.getMyCourses({});
  assert.equal(courses.length, 56, 'raw-count termination fetches clamped pages fully');
  assert.equal(calls, 6, '56 items at 10/page = 6 pages');
  assert.deepEqual(plain(courses.map((c) => c.id)), all.map((c) => c.id));
});

test('getMyCourses: 401 propagates, missing total falls back to short-page stop, page cap holds', async () => {
  const expired = loadSignup(unitScope({ httpGet: async () => { throw err401(); } }));
  await assert.rejects(expired.getMyCourses({}), (e) => e.status === 401);

  let calls = 0;
  const noTotal = loadSignup(unitScope({
    httpGet: async (url) => {
      calls++;
      const page = Number(new URL(url).searchParams.get('page'));
      const n = page === 1 ? 20 : 3;
      return { code: 200, data: { items: Array.from({ length: n }, (_, i) => ({ id: (page - 1) * 20 + i + 1 })) } };
    },
  }));
  assert.equal((await noTotal.getMyCourses({})).length, 23);
  assert.equal(calls, 2);

  let capCalls = 0;
  const huge = loadSignup(unitScope({
    httpGet: async (url) => {
      capCalls++;
      const page = Number(new URL(url).searchParams.get('page'));
      return { code: 200, data: { total: 100000, items: Array.from({ length: 20 }, (_, i) => ({ id: (page - 1) * 20 + i + 1 })) } };
    },
  }));
  assert.equal((await huge.getMyCourses({})).length, 400);
  assert.equal(capCalls, 20, 'page cap prevents runaway paging');
});

// ---------------------------------------------------------------- 到点黑名单复检

function loadBlacklist(httpGet, store = {}) {
  const scope = unitScope({
    httpGet,
    $: { name: 'fixture', getdata: (k) => store[k], setdata() {}, msg() {}, done() {} },
  });
  return loadSignup(scope);
}

test('shouldSkip unconditional detail verification: renamed-title hit, unapproved without keywords, transient/structural failures, JSON ID blacklist', async () => {
  const headers = { Authorization: 'Bearer fixture' };

  // JSON 数组格式 ID 黑名单：直接命中，不拉详情
  {
    let calls = 0;
    const ex = loadBlacklist(async () => { calls++; return { code: 200, data: { id: 42 } }; }, { bit_sc_blacklist: '["42"]' });
    assert.equal(await ex.shouldSkipBlacklistedSignup(42, '普通活动', headers), 'ID黑名单');
    assert.equal(calls, 0);
  }

  // 只配标题关键词、本地标题未命中；详情改名后命中 → 拦截（此前会漏检）
  {
    const urls = [];
    const ex = loadBlacklist(async (url) => {
      urls.push(url);
      return { code: 200, data: { id: 601, title: '活动奖励大礼包', approval_status: 1, status: 1 } };
    }, { bit_sc_blacklist_keywords: '奖励' });
    assert.equal(await ex.shouldSkipBlacklistedSignup(601, '普通活动', headers), '标题黑名单[奖励]');
    assert.equal(urls.length, 1, 'detail fetched even when local title present and keywords are title-only');
  }

  // 不配任何关键词，详情 approval_status=0 → 未审核拦截（审批校验不依赖关键词配置）
  {
    const ex = loadBlacklist(async () => ({ code: 200, data: { id: 602, title: '普通活动', approval_status: 0, status: 1 } }), {});
    assert.match(await ex.shouldSkipBlacklistedSignup(602, '普通活动', headers), /未审核/);
  }

  // 详情瞬时失败 → 待核实（保留，不报名）
  {
    const ex = loadBlacklist(async () => { throw new Error('ETIMEDOUT'); }, {});
    assert.equal(await ex.shouldSkipBlacklistedSignup(603, '普通活动', headers), '详情待核实');
  }

  // 记录不存在（信封 code -1）→ 结构性终局分类（详情无法核实），不再是“详情待核实”保留
  {
    const ex = loadBlacklist(async () => ({ code: -1, message: '记录不存在' }), {});
    const reason = await ex.shouldSkipBlacklistedSignup(604, '普通活动', headers);
    assert.match(reason, /详情无法核实/);
    assert.match(reason, /不存在/);
  }

  // 详情 id 与请求不一致 → 结构性终局分类
  {
    const ex = loadBlacklist(async () => ({ code: 200, data: { id: 999, title: '普通活动', approval_status: 1 } }), {});
    const reason = await ex.shouldSkipBlacklistedSignup(605, '普通活动', headers);
    assert.match(reason, /详情无法核实/);
    assert.match(reason, /不匹配/);
  }

  // 无关键词 + 详情正常（已审核）→ 放行 null，且确实拉过详情
  {
    let calls = 0;
    const ex = loadBlacklist(async () => { calls++; return { code: 200, data: { id: 606, title: '普通活动', approval_status: 1, status: 1 } }; }, {});
    assert.equal(await ex.shouldSkipBlacklistedSignup(606, '普通活动', headers), null);
    assert.equal(calls, 1, 'approval verified via unconditional detail fetch');
  }
});

// ---------------------------------------------------------------- 看门狗

async function flushMicrotasks() {
  for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r));
}

function loadIife(mainImpl) {
  const timers = [];
  const cleared = [];
  const msgs = [];
  let finished = 0;
  const scope = {
    CONFIG: { ...DEFAULT_CONFIG },
    console: { log() {}, error() {} },
    log() {},
    main: () => mainImpl(scope.CONFIG),
    getWechatJumpLink: async () => null,
    setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms }); return id; },
    clearTimeout: (id) => cleared.push(id),
    finishOnce: () => { finished++; },
    $: { name: 'fixture', msg: (...a) => msgs.push(a.join(' ')) },
  };
  const code = slice(signup, '(async () => {', '\n})();') + '\n})();';
  vm.runInNewContext(code, scope);
  return { timers, cleared, msgs, finishedCount: () => finished };
}

test('watchdog: initial preamble budget, reschedulable by main, flush-on-fire sends timeout (not script exception)', async () => {
  // 超时：main 永不返回且登记了同步写回回调 → 看门狗先同步写回再报超时
  let flushed = 0;
  const hung = loadIife((cfg) => {
    cfg._flushFinishedRows = () => { flushed++; };
    return new Promise(() => {});
  });
  await flushMicrotasks();
  assert.equal(hung.timers.length, 1);
  assert.equal(hung.timers[0].ms, DEFAULT_CONFIG.preambleBudgetMs, 'initial watchdog is the preamble budget, not maxWaitTime+120s');
  hung.timers[0].fn();
  assert.equal(flushed, 1, 'completed rows flushed synchronously when watchdog fires');
  await flushMicrotasks();
  assert.ok(hung.msgs.some((m) => m.includes('脚本超时')), `timeout notice sent: ${hung.msgs.join(' | ')}`);
  assert.ok(!hung.msgs.some((m) => m.includes('脚本异常')), 'timeout is not reported as script exception');
  assert.equal(hung.finishedCount(), 1);
  assert.ok(hung.cleared.includes(hung.timers[0].id));

  // 主流程在前置完成后重设看门狗：旧定时被清，新定时按新时长
  const rescheduled = loadIife(async (cfg) => {
    await Promise.resolve();
    cfg._scheduleWatchdog(42 * 1000);
    await new Promise(() => {});
  });
  await flushMicrotasks();
  assert.equal(rescheduled.timers.length, 2);
  assert.equal(rescheduled.timers[1].ms, 42 * 1000);
  assert.ok(rescheduled.cleared.includes(rescheduled.timers[0].id), 'preamble timer cleared on reschedule');

  // 正常完成：clearTimeout 被调用且不发通知
  const done = loadIife(async () => {});
  await flushMicrotasks();
  assert.equal(done.timers.length, 1);
  assert.ok(done.cleared.includes(done.timers[0].id));
  assert.equal(done.finishedCount(), 1);
  assert.deepEqual(done.msgs, []);
});

// ---------------------------------------------------------------- Env 错误守卫

test('Env fetch error guard: object takes .error, string passes through, others become UndefinedError', async () => {
  const state = { mode: 'reject', current: null };
  const scope = {
    console: { log() {}, error() {} },
    $task: {
      fetch: () => (state.mode === 'resolve' ? Promise.resolve(state.current) : Promise.reject(state.current)),
    },
    $prefs: { valueForKey: () => null, setValueForKey: () => true },
  };
  vm.runInNewContext(
    slice(signup, '// Env Polyfill', '// 将课程ID添加到黑名单') + '\n;globalThis.EnvCtor = Env;',
    scope,
  );
  const env = new scope.EnvCtor('fixture');

  async function callGet() {
    return Promise.race([
      new Promise((res) => env.get({ url: 'https://fixture.invalid/x' }, (err, resp, data) => res({ err, resp, data }))),
      new Promise((res) => setTimeout(() => res({ err: '__timeout__' }), 300)),
    ]);
  }

  state.current = { error: { code: 'E1' } };
  assert.deepEqual((await callGet()).err, { code: 'E1' });

  state.current = 'plain failure';
  assert.equal((await callGet()).err, 'plain failure');

  state.current = '';
  assert.equal((await callGet()).err, 'UndefinedError', 'empty string error normalized like monitor');

  state.current = 42;
  assert.equal((await callGet()).err, 'UndefinedError');

  state.current = {};
  assert.equal((await callGet()).err, 'UndefinedError');

  state.current = null;
  assert.equal((await callGet()).err, 'UndefinedError');

  state.mode = 'resolve';
  state.current = { statusCode: 200, body: 'ok' };
  const ok = await callGet();
  assert.equal(ok.err, null);
  assert.equal(ok.resp.body, 'ok');
});

// ---------------------------------------------------------------- S-A~S-G 新修复

test('shouldSkip structural terminal vs transient, renamed-clean title passes, string code normalized', async () => {
  const headers = { Authorization: 'Bearer fixture' };

  // 反向回归锁：队列旧标题命中标题关键词，但详情已改名干净且审核通过 → 放行 null（删除短路后必须拉详情）
  {
    const ex = loadBlacklist(async () => ({ code: 200, data: { id: 610, title: '普通活动', approval_status: 1, status: 1 } }), { bit_sc_blacklist_keywords: '奖励' });
    assert.equal(await ex.shouldSkipBlacklistedSignup(610, '活动奖励大礼包', headers), null, 'renamed-clean detail title passes despite old queued title hit');
  }

  // 配置了正文关键词但详情缺少可校验正文字段（只有 summary）→ 结构性终局
  {
    const ex = loadBlacklist(async () => ({ code: 200, data: { id: 611, title: '普通活动', approval_status: 1, summary: '<p>只有摘要</p>' } }), { bit_sc_blacklist_body_keywords: '正文词' });
    const reason = await ex.shouldSkipBlacklistedSignup(611, '普通活动', headers);
    assert.match(reason, /详情无法核实/);
    assert.match(reason, /缺少正文字段/);
  }

  // HTTP 200 信封但无 data → 结构性终局
  {
    const ex = loadBlacklist(async () => ({ code: 200, data: null }), {});
    assert.match(await ex.shouldSkipBlacklistedSignup(612, '普通活动', headers), /详情无法核实/);
  }

  // 信封 503 → 瞬时，保留复查
  {
    const ex = loadBlacklist(async () => ({ code: 503, message: '服务不可用' }), {});
    assert.equal(await ex.shouldSkipBlacklistedSignup(613, '普通活动', headers), '详情待核实');
  }

  // 字符串 code 归一： "200" 放行、"401" 与 Unauthenticated 上抛 401
  {
    const ex = loadBlacklist(async () => ({ code: '200', data: { id: 614, title: '普通活动', approval_status: 1 } }), {});
    assert.equal(await ex.shouldSkipBlacklistedSignup(614, '普通活动', headers), null);
  }
  {
    const ex = loadBlacklist(async () => ({ code: '401', message: '登录失效' }), {});
    await assert.rejects(ex.shouldSkipBlacklistedSignup(615, '普通活动', headers), (e) => e.status === 401);
  }
  {
    const ex = loadBlacklist(async () => ({ code: 200, message: 'Unauthenticated.', data: { id: 616 } }), {});
    await assert.rejects(ex.shouldSkipBlacklistedSignup(616, '普通活动', headers), (e) => e.status === 401);
  }
});

test('scenario S-A: any existing hold blocks repost, already-enrolled clears hold', async () => {
  async function runOnce(id, holdValue, statusFn) {
    const clock = createVirtualClock(START_MS);
    const store = baseStore([{ id, title: '待核实活动', time: '0' }]);
    if (holdValue != null) store[`bit_sc_apply_hold_123_${id}`] = holdValue;
    const notices = [];
    const opts = { clock };
    if (statusFn) opts.status = statusFn;
    const { httpGet, httpPost, calls } = createHttpMocks(opts);
    const ex = loadMain({ store, clock, httpGet, httpPost, notices });
    const running = ex.main();
    await clock.runUntilIdle();
    await settleMain(running);
    return { store, notices, calls };
  }

  // 阈值内（1 分钟前旧锁）+ is_apply=false → 不重发、保留任务、发可见占位锁通知
  {
    const { store, notices, calls } = await runOnce(991, `${START_MS - 60 * 1000}:abc`);
    assert.deepEqual(calls.post, [], 'within holdRecoveryMs the stale hold still blocks re-post');
    assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [991], 'task retained');
    assert.ok(notices.some((n) => n.includes('报名被占位锁拦下')), `hold notice: ${notices.join(' | ')}`);
    assert.ok(notices.some((n) => n.includes('请先到我的活动确认') && n.includes('bit_sc_apply_hold_123_991')), `hold notice body: ${notices.join(' | ')}`);
  }

  // 超过旧阈值、JSON 锁、无时间戳旧锁都不再回收重发
  for (const [id, holdValue] of [
    [992, `${START_MS - 11 * 60 * 1000}:abc`],
    [993, JSON.stringify({ t: START_MS - 11 * 60 * 1000 })],
    [994, 'legacy-lock'],
  ]) {
    const { store, calls } = await runOnce(id, holdValue);
    assert.deepEqual(calls.post, [], `hold ${holdValue} must not be recovered into a POST`);
    assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [id], 'task retained');
    assert.equal(store[`bit_sc_apply_hold_123_${id}`], holdValue, 'unknown-result hold is never auto-deleted');
  }

  // is_apply=true 确证本人已报名 → 行移出且顺手清掉自己的占位锁，不发 POST
  {
    const { store, calls } = await runOnce(995, `${START_MS - 60 * 1000}:abc`,
      async (id) => ({ code: 200, data: { course_id: id, is_apply: true } }));
    assert.deepEqual(calls.post, []);
    assert.deepEqual(JSON.parse(store.bit_sc_signup_list), [], 'already-enrolled row removed');
    assert.equal(store.bit_sc_blacklist, '995');
    assert.equal(store['bit_sc_apply_hold_123_995'], '', 'already-enrolled clears own hold');
  }
});

test('scenario S-C: chained 19min hops stop at maxTotalWaitMs cap, tasks beyond cap retained for next cron', async () => {
  const clock = createVirtualClock(START_MS);
  const items = [
    { id: 1111, title: '一跳', time: '2026-12-15 12:19:00' },
    { id: 1112, title: '二跳', time: '2026-12-15 12:38:00' },
    { id: 1113, title: '三跳', time: '2026-12-15 12:57:00' },
    { id: 1114, title: '四跳', time: '2026-12-15 13:16:00' },
    { id: 1115, title: '五跳', time: '2026-12-15 13:35:00' },
  ];
  const store = baseStore(items);
  const notices = [];
  const { httpGet, httpPost, calls } = createHttpMocks({ clock });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });
  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post.map((p) => p.id), [1111, 1112], 'only tasks within the 40min total cap are served');
  assert.equal(calls.post[0].at, START_MS + 19 * 60 * 1000);
  assert.equal(calls.post[1].at, START_MS + 38 * 60 * 1000);
  assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [1113, 1114, 1115], 'beyond-cap tasks retained for next cron, not dropped');
  assert.ok(clock.now() < START_MS + 50 * 60 * 1000, `run bounded by total cap, virtual now=${clock.now() - START_MS}ms`);
});

test('scenario S-D main: structural detail (code -1) removes row with terminal notice and never posts', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([{ id: 1161, title: '已删除活动', time: '0' }]);
  const notices = [];
  const { httpGet, httpPost, calls } = createHttpMocks({
    clock,
    detail: async () => ({ code: -1, message: '记录不存在' }),
  });
  const ex = loadMain({ store, clock, httpGet, httpPost, notices });
  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post, []);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), [], 'structural detail is terminal: row removed');
  assert.ok(notices.some((n) => n.includes('详情无法核实，未报名')), `terminal notice: ${notices.join(' | ')}`);
});

test('scenario S-E: watchdog fired during post-success wait suppresses late success notice but keeps finished row', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([{ id: 1211, title: '迟到成功活动', time: '0' }]);
  const notices = [];
  let exRef = null;
  const { httpGet, httpPost, calls } = createHttpMocks({
    clock,
    onPost: () => { clock.setTimeout(() => { if (exRef) exRef.CONFIG._watchdogFired = true; }, 1000); },
  });
  exRef = loadMain({ store, clock, httpGet, httpPost, notices });
  const running = exRef.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post.map((p) => p.id), [1211]);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), [], 'finished row still registered for flush writeback');
  assert.ok(!notices.some((n) => n.includes('报名成功')), `no late success notice after watchdog: ${notices.join(' | ')}`);
});

test('scenario S4: real watchdog timer fires during post-success getCourseInfo -> only timeout notice, no late success (full IIFE)', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([{ id: 1501, title: '迟到详情活动', time: '0' }]);
  const notices = [];
  const posts = [];
  let infoCalls = 0;
  let watchdogFiredWhenDetailReturned = null;
  const delay = (ms) => new Promise((r) => clock.setTimeout(r, ms));
  const detailPayload = { id: 1501, title: '迟到详情活动', approval_status: 1, status: 1, sign_status: 2 };
  const httpGet = async (url) => {
    if (url.includes('/api/course/list/my')) {
      return { code: 200, data: { items: [], total: 0 } };
    }
    if (url.includes('/api/course/status')) {
      return { code: 200, data: { course_id: '1501', is_apply: false } };
    }
    if (url.includes('/api/course/info/')) {
      infoCalls++;
      if (infoCalls === 1) return { code: 200, data: detailPayload }; // shouldSkip 预检，瞬间返回
      await delay(5000); // 成功后取详情期间看门狗触发
      watchdogFiredWhenDetailReturned = !!scope.CONFIG._watchdogFired;
      return { code: 200, data: detailPayload };
    }
    throw new Error('unexpected GET: ' + url);
  };
  const httpPost = async (options) => {
    posts.push(JSON.parse(options.body).course_id);
    return { code: 200, message: '报名成功' };
  };
  const scope = {
    // 分类 deadline = nowAtStart + 3s(单任务预算) + 1s(缓冲) = START+4s；
    // 成功后先睡 2s 再取详情（5s），看门狗在取详情的第 2s 处真实触发（START+4s）
    CONFIG: { ...DEFAULT_CONFIG, batchBudgetMsPerTask: 3000, watchdogBufferMs: 1000 },
    console: { log() {}, error() {} },
    log() {},
    Date: clock.FakeDate,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    $: {
      name: 'fixture',
      getdata: (k) => store[k],
      setdata: (v, k) => { store[k] = v; return true; },
      msg: (...a) => notices.push(a.join(' ')),
      done() {},
    },
    httpGet, httpPost,
    getUserIdFromApi: async () => '123',
    getWechatJumpLink: async () => null,
    finishOnce: () => {},
    addToBlacklist: () => '',
  };
  const iife = slice(signup, '(async () => {', '\n})();') + '\n})();';
  const code = iife + '\n' + SLICES.map(([s, e]) => slice(signup, s, e)).join('\n');
  vm.runInNewContext(code, scope);
  await clock.runUntilIdle();
  await flushMicrotasks();

  assert.deepEqual(posts, [1501]);
  assert.equal(infoCalls, 2, 'post-success detail fetch was in flight when watchdog fired');
  assert.equal(watchdogFiredWhenDetailReturned, true, 'real watchdog timer fired before getCourseInfo returned');
  assert.equal(scope.CONFIG._watchdogFired, true);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), [], 'finished row still written back despite suppressed notice');
  assert.equal(notices.filter((n) => n.includes('脚本超时')).length, 1, `exactly one timeout notice: ${notices.join(' | ')}`);
  assert.equal(notices.filter((n) => n.includes('报名成功')).length, 0, `no late success notice after watchdog during getCourseInfo: ${notices.join(' | ')}`);
});

test('scenario S6: chained 19min hops beyond maxTotalWaitMs send exactly one retained-for-next-round notice; normal finish sends none', async () => {
  // 超上限截断：+19/+38 在 40min 上限内，+57/+76/+95 被截断保留到下轮
  {
    const clock = createVirtualClock(START_MS);
    const items = [
      { id: 1611, title: '一跳', time: '2026-12-15 12:19:00' },
      { id: 1612, title: '二跳', time: '2026-12-15 12:38:00' },
      { id: 1613, title: '三跳', time: '2026-12-15 12:57:00' },
      { id: 1614, title: '四跳', time: '2026-12-15 13:16:00' },
      { id: 1615, title: '五跳', time: '2026-12-15 13:35:00' },
    ];
    const store = baseStore(items);
    const notices = [];
    const { httpGet, httpPost, calls } = createHttpMocks({ clock });
    const ex = loadMain({ store, clock, httpGet, httpPost, notices });
    const running = ex.main();
    await clock.runUntilIdle();
    await settleMain(running);

    assert.deepEqual(calls.post.map((p) => p.id), [1611, 1612]);
    assert.deepEqual(idsOf(JSON.parse(store.bit_sc_signup_list)), [1613, 1614, 1615], 'beyond-cap tasks retained');
    const trunc = notices.filter((n) => n.includes('部分任务留待下轮'));
    assert.equal(trunc.length, 1, `exactly one truncation notice: ${notices.join(' | ')}`);
    assert.ok(trunc[0].includes('3'), `notice carries retained count: ${trunc[0]}`);
    assert.ok(trunc[0].includes('三跳') && trunc[0].includes('四跳') && trunc[0].includes('五跳'), `notice lists retained titles: ${trunc[0]}`);
    assert.ok(trunc[0].includes('将在下一轮定时') && trunc[0].includes('约30分钟内'), `notice explains next-round retry: ${trunc[0]}`);
  }

  // 正常收尾（全部在上限内完成）不发截断通知
  {
    const clock = createVirtualClock(START_MS);
    const store = baseStore([
      { id: 1621, title: '五分钟任务', time: '2026-12-15 12:05:00' },
      { id: 1622, title: '十分钟任务', time: '2026-12-15 12:10:00' },
    ]);
    const notices = [];
    const { httpGet, httpPost, calls } = createHttpMocks({ clock });
    const ex = loadMain({ store, clock, httpGet, httpPost, notices });
    const running = ex.main();
    await clock.runUntilIdle();
    await settleMain(running);

    assert.deepEqual(calls.post.map((p) => p.id), [1621, 1622]);
    assert.deepEqual(JSON.parse(store.bit_sc_signup_list), []);
    assert.equal(notices.filter((n) => n.includes('部分任务留待下轮')).length, 0, `no truncation notice on normal finish: ${notices.join(' | ')}`);
  }
});

test('autoSignup envelope normalization (S-F) + success releases hold immediately (S-G)', async () => {
  const okStatus = async () => ({ code: 200, data: { course_id: '42', is_apply: false } });

  // 字符串 "200" 按数值成功，且拿到成功后立即 release（不依赖调用方后续黑名单逻辑）
  {
    let releases = 0;
    const ex = loadAutoSignup({ httpGet: okStatus, httpPost: async () => ({ code: '200', message: '报名成功' }) });
    const r = await ex.autoSignup(42, {}, () => () => { releases++; });
    assert.equal(r.success, true);
    assert.equal(releases, 1, 'success releases hold immediately inside autoSignup');
  }

  // 字符串 "401" 与 message Unauthenticated. 都识别为 401 上抛并 release
  {
    let releases = 0;
    const ex = loadAutoSignup({ httpGet: okStatus, httpPost: async () => ({ code: '401', message: '登录失效' }) });
    await assert.rejects(ex.autoSignup(42, {}, () => () => { releases++; }), (e) => e.status === 401);
    assert.equal(releases, 1);
  }
  {
    let releases = 0;
    const ex = loadAutoSignup({ httpGet: okStatus, httpPost: async () => ({ code: 200, message: 'Unauthenticated.' }) });
    await assert.rejects(ex.autoSignup(42, {}, () => () => { releases++; }), (e) => e.status === 401);
    assert.equal(releases, 1);
  }

  // msg 字段提供后端文案；字符串 code "422" 归一为终局拒绝带状态码
  {
    let releases = 0;
    const ex = loadAutoSignup({ httpGet: okStatus, httpPost: async () => ({ code: '422', msg: '名额已满' }) });
    const r = await ex.autoSignup(42, {}, () => () => { releases++; });
    assert.equal(r.status, 422);
    assert.ok(r.message.includes('422') && r.message.includes('名额已满'), r.message);
    assert.equal(releases, 1);
  }

  // message 为对象时 String 化后进文案，不崩溃
  {
    const ex = loadAutoSignup({ httpGet: okStatus, httpPost: async () => ({ code: 400, message: { toString: () => '对象错误文案' } }) });
    const r = await ex.autoSignup(42, {}, () => () => {});
    assert.equal(r.status, 400);
    assert.ok(r.message.includes('对象错误文案'), r.message);
  }

  // 纯文本响应体（HTTP 400 抛出、body 为纯文本）原样进文案
  {
    const err = new Error('HTTP 400'); err.status = 400; err.body = '纯文本拒绝原因';
    const ex = loadAutoSignup({ httpGet: okStatus, httpPost: async () => { throw err; } });
    const r = await ex.autoSignup(42, {}, () => () => {});
    assert.ok(r.message.includes('纯文本拒绝原因'), r.message);
  }

  // 信封 503（字符串码）→ 结果未知，status 填 code 数值使通知带状态码，不 release
  {
    let releases = 0;
    const ex = loadAutoSignup({ httpGet: okStatus, httpPost: async () => ({ code: '503', message: '服务不可用' }) });
    const r = await ex.autoSignup(42, {}, () => () => { releases++; });
    assert.equal(r.networkError, true);
    assert.equal(r.status, 503, 'envelope 503 fills numeric status');
    assert.ok(r.message.includes('503'), r.message);
    assert.equal(releases, 0);
  }

  // getPersonalEnrollment 同步归一：字符串 "401" / Unauthenticated. 都上抛
  {
    const ex = loadAutoSignup({ httpGet: async () => ({ code: '401', message: '登录失效' }), httpPost: async () => ({ code: 200 }) });
    await assert.rejects(ex.getPersonalEnrollment(42, {}), (e) => e.status === 401);
  }
  {
    const ex = loadAutoSignup({ httpGet: async () => ({ code: 200, message: 'Unauthenticated.', data: { course_id: '42', is_apply: false } }), httpPost: async () => ({ code: 200 }) });
    await assert.rejects(ex.getPersonalEnrollment(42, {}), (e) => e.status === 401);
  }
});

test('main: getUserIdFromApi 401 sends token notice and retains all tasks', async () => {
  const clock = createVirtualClock(START_MS);
  const items = [{ id: 1311, title: '课程', time: '0' }];
  const store = baseStore(items);
  const original = store.bit_sc_signup_list;
  const notices = [];
  const { httpGet, httpPost, calls } = createHttpMocks({ clock });
  const ex = loadMain({
    store, clock, httpGet, httpPost, notices,
    getUserIdFromApi: async () => { throw err401(); },
  });
  const running = ex.main();
  await clock.runUntilIdle();
  await settleMain(running);

  assert.deepEqual(calls.post, []);
  assert.equal(store.bit_sc_signup_list, original, 'list untouched on token expiry at user-id step');
  assert.ok(notices.some((n) => n.includes('Token 已失效')), `token notice: ${notices.join(' | ')}`);
});

test('scenario S-B full IIFE: preamble elapsed >300s with per-step renewal is not misfired, classification deadline correct', async () => {
  const clock = createVirtualClock(START_MS);
  const store = baseStore([{ id: 1401, title: '立即课程', time: '0' }]);
  const notices = [];
  const posts = [];
  let myListCalls = 0;
  const delay = (ms) => new Promise((r) => clock.setTimeout(r, ms));
  const httpGet = async (url) => {
    if (url.includes('/api/course/list/my')) {
      myListCalls++;
      await delay(180 * 1000);
      const page = Number(new URL(url).searchParams.get('page') || 1);
      if (page === 1) return { code: 200, data: { total: 21, items: Array.from({ length: 20 }, (_, i) => ({ id: 9000 + i })) } };
      return { code: 200, data: { total: 21, items: [{ id: 9020 }] } };
    }
    if (url.includes('/api/course/info/')) return { code: 200, data: { id: 1401, title: '立即课程', approval_status: 1, status: 1 } };
    if (url.includes('/api/course/status')) return { code: 200, data: { course_id: '1401', is_apply: false } };
    throw new Error('unexpected GET: ' + url);
  };
  const httpPost = async (options) => {
    posts.push(JSON.parse(options.body).course_id);
    return { code: 200, message: '报名成功' };
  };
  const scope = {
    CONFIG: { ...DEFAULT_CONFIG },
    console: { log() {}, error() {} },
    log() {},
    Date: clock.FakeDate,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    $: {
      name: 'fixture',
      getdata: (k) => store[k],
      setdata: (v, k) => { store[k] = v; return true; },
      msg: (...a) => notices.push(a.join(' ')),
      done() {},
    },
    httpGet, httpPost,
    getUserIdFromApi: async () => { await delay(180 * 1000); return '123'; },
    getWechatJumpLink: async () => null,
    finishOnce: () => {},
    addToBlacklist: () => '',
  };
  const iife = slice(signup, '(async () => {', '\n})();') + '\n})();';
  const code = iife + '\n' + SLICES.map(([s, e]) => slice(signup, s, e)).join('\n');
  vm.runInNewContext(code, scope);
  await clock.runUntilIdle();
  await flushMicrotasks();

  // 前置总耗时 180s(user) + 180s + 180s(两页) = 540s > 初始 300s 预备预算；每步续期后全程未被误杀
  assert.equal(myListCalls, 2);
  assert.deepEqual(posts, [1401], 'due task posted after >300s preamble');
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), [], 'finished task written back');
  assert.ok(!notices.some((n) => n.includes('脚本超时') || n.includes('脚本异常')), `no misfire notice: ${notices.join(' | ')}`);
  // 分类时刻 = START+540s；统一 deadline = 分类时刻 + 1 任务预算(120s) + 缓冲(60s)
  assert.equal(scope.CONFIG.runDeadlineMs, START_MS + 540 * 1000 + 120 * 1000 + 60 * 1000, 'classification deadline set from classification time');
});

// ---------------------------------------------------------------- 静态契约

test('header cron aligns with task.json; CONFIG urls use checked endpoints', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const taskJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'task.json'), 'utf8'));
  const signupTask = taskJson.task.find((t) => t.includes('dekt_signup.js'));
  const taskCron = signupTask.trim().split(/\s+/).slice(0, 5);
  const header = signup.slice(0, signup.indexOf('*/') + 2);
  const taskLine = header.split('\n').find((l) => l.includes('dekt_signup.js'));
  assert.ok(taskLine, 'header contains a task_local line for dekt_signup.js');
  const headerCron = taskLine.replace(/^\s*\*?\s*/, '').trim().split(/\s+/).slice(0, 5);
  // task.json 写 */30；其 */ 在 JS 块注释内会提前结束注释（node --check 可证），
  // 头部用语义等价的 0,30 表达同一频率，因此比较展开后的触发分钟集合而非字面量
  const minuteSet = (field) => {
    const set = new Set();
    for (const part of field.split(',')) {
      const step = part.match(/^\*\/(\d+)$/);
      if (step) { for (let m = 0; m < 60; m += Number(step[1])) set.add(m); }
      else if (/^\d+$/.test(part)) set.add(Number(part));
      else return null;
    }
    return set;
  };
  assert.deepEqual(minuteSet(headerCron[0]), minuteSet(taskCron[0]),
    `header minute field ${headerCron[0]} must trigger at the same minutes as task.json ${taskCron[0]}`);
  assert.deepEqual(headerCron.slice(1), taskCron.slice(1), 'remaining cron fields align with task.json');
  assert.ok(!header.includes('0 0-23/1'), 'stale hourly cron removed from header');

  assert.match(signup, /myListUrl:[^\n]*check_status=0/);
  assert.match(signup, /infoUrl:[^\n]*\/api\/course\/info[",]/);
  assert.ok(!signup.includes('transcript/checkIn/info'), 'no evidence-free checkIn info endpoint');
  assert.ok(!signup.includes('burstSignup'), 'no burst path reintroduced');
});

for (const clearTimeout of [undefined, () => {}, () => { throw Error('unsupported'); }]) {
  test('356s wait survives stale watchdog with clearTimeout=' + String(clearTimeout), async () => {
    const clock = createVirtualClock(START_MS);
    const store = baseStore([{ id: 1502, title: '等待报名', time: '2026-12-15 12:05:56' }]);
    const { httpGet, httpPost, calls } = createHttpMocks({ clock });
    let finished = 0;
    const scope = unitScope({
      Date: clock.FakeDate, setTimeout: clock.setTimeout, clearTimeout,
      httpGet, httpPost, getUserIdFromApi: async () => '123',
      finishOnce: () => { finished++; },
      $: { name: 'fixture', getdata: k => store[k], setdata: (v, k) => { store[k] = v; }, msg() {} },
    });
    loadSignup(scope);
    const run = vm.runInNewContext(slice(signup, '(async () => {', '\n})();') + '\n})();', scope);
    run.catch(() => {});
    await clock.runUntilIdle();
    await run;
    assert.deepEqual(calls.post.map(p => [p.id, p.at - START_MS]), [[1502, 356000]]);
    assert.equal(finished, 1);
    assert.ok(!scope.CONFIG._watchdogFired);
  });
}
