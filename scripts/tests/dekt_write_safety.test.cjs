const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const NOW = Date.UTC(2026, 11, 15, 4);
const row = (id = 42, time = '0') => ({ id, title: '示例活动', time, user_id: '123' });
const prefs = (rows = [row()]) => ({ bit_sc_token: 'fixture', bit_sc_signup_list: JSON.stringify(rows) });
const reply = (data, statusCode = 200) => ({ statusCode, body: JSON.stringify({ code: 200, data }) });
const source = name => fs.readFileSync(path.join(__dirname, '../dekt_' + name + '.js'), 'utf8');

// 运行完整 QX 文件，不导出内部函数。假时间、偏好和回执；会话中未提供真实 fetch。
async function run(name, store, hooks = {}) {
  const posts = [], notices = [], unexpected = [], reads = [];
  let now = NOW, watchdog, finish, doneCount = 0;
  const done = new Promise(resolve => { finish = resolve; });
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const scope = {
    Date: Clock,
    console: { log() {}, error() {} },
    setTimeout(fn, ms) {
      if (ms >= 60000) { watchdog = fn; return 1; }
      queueMicrotask(() => { hooks.wait?.(ms); now += ms; fn(); });
      return 2;
    },
    clearTimeout() {},
    $prefs: {
      valueForKey: key => store[key],
      setValueForKey: (value, key) => {
        if (hooks.persist?.(key, value) === false) return false;
        store[key] = value;
        return true;
      },
    },
    $notify: (...args) => notices.push(args.slice(0, 3).join(' ')),
    $done: result => { doneCount++; finish(result); },
    $task: {
      async fetch(req) {
        const url = new URL(req.url);
        const pathname = url.pathname;
        if (req.method === 'POST') {
          const id = JSON.parse(req.body).course_id;
          posts.push({ pathname, id, now });
          if (hooks.post) return hooks.post(id);
          return reply({});
        }
        reads.push(pathname);
        if (pathname === '/api/generatescheme') return reply('weixin://');
        if (pathname === '/api/user/info') return hooks.profile?.() || reply({ id: 123 });
        if (pathname === '/api/course/list/my') return reply({ items: [], total: 0 });
        if (pathname === '/api/course/status') {
          const id = Number(url.searchParams.get('course_id'));
          return hooks.status?.(id, watchdog) || reply({ course_id: id, is_apply: name === 'unenroll' });
        }
        if (pathname.startsWith('/api/course/info/')) {
          const id = Number(pathname.split('/').pop());
          return hooks.detail?.(id) || reply({ id, body: '测试详情', sign_status: 2 });
        }
        if (pathname === '/api/course/list') {
          const available = url.searchParams.get('transcript_index_id') === '1';
          const items = available ? hooks.list?.(Number(url.searchParams.get('sign_status'))) || [] : [];
          return reply({ items, total: items.length });
        }
        unexpected.push(pathname);
        throw new Error('unmocked request');
      },
    },
  };
  vm.runInNewContext(source(name), scope, { timeout: 1000 });
  let timer;
  try {
    const result = await Promise.race([done, new Promise((_, fail) => {
      timer = setTimeout(() => fail(new Error('missing QX completion: ' + name)), 1000);
    })]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unexpected, []);
    assert.equal(doneCount, 1);
    return { posts, notices, reads, result };
  } finally { clearTimeout(timer); }
}

const monitorList = stage => [{ ...row(), sign_start_time: NOW + 60000, surplus: 1 }];
const ongoing = stage => stage === 2 ? monitorList(stage) : [];
const upcoming = stage => stage === 1 ? monitorList(stage) : [];

test('standalone monitor and signup have identical write guards', () => {
  const guards = (name, end) => {
    const script = source(name);
    const start = script.indexOf('function readSignupQueue');
    assert.ok(start >= 0 && script.indexOf(end, start) > start);
    return script.slice(start, script.indexOf(end, start)).trim();
  };
  assert.equal(guards('signup', 'async function main()'), guards('monitor', 'function normalizeFilterList'));
});

test('BoxJS exposes a 0–8 minimum score slider, defaulting to no restriction', () => {
  const box = JSON.parse(fs.readFileSync(path.join(__dirname, '../../boxjs.json'), 'utf8'));
  const app = box.apps.find(app => app.id === 'bit_dekt');
  assert.ok(app.keys.includes('bit_sc_min_score'));
  const setting = app.settings.find(s => s.id === 'bit_sc_min_score');
  assert.equal(setting.type, 'slider');
  assert.deepEqual([setting.min, setting.max, setting.step, setting.val], [0, 8, 1, 0]);
  assert.match(setting.desc, /0\s*表示不限制/);
  assert.match(setting.name, /最低分值/);
});

test('slider endpoints allow every score at 0 and include exactly 8 at the maximum', async () => {
  for (const min of [0, '0', 8, '8']) {
    const store = { ...prefs([]), bit_sc_min_score: min };
    const activities = [0, '7.99', '8', 9].map((score, i) => ({ id: 41 + i, score, sign_start_time: NOW + 30000 }));
    const expected = Number(min) === 0 ? [41, 42, 43, 44] : [43, 44];
    await run('monitor', store, { list: stage => stage === 1 ? activities : [] });
    assert.deepEqual(JSON.parse(store.bit_sc_signup_list).map(item => item.id), expected);
    const { posts } = await run('signup', store);
    assert.deepEqual(posts.map(post => post.id), expected);
  }
});

test('minimum score filters new and previously seen upcoming activities without permanently blocking IDs', async () => {
  const store = { ...prefs([]), bit_sc_min_score: ' 4.5 ', bit_sc_cache: '{"1":41}', bit_sc_blacklist: '90' };
  const scores = { 40: '3', 41: 0, 42: '4.50', 43: '10', 44: '4.49', 45: 5, 46: null };
  const { posts, reads } = await run('monitor', store, {
    list: stage => stage === 1 ? Object.keys(scores).map(key => ({
      ...row(Number(key)), sign_start_time: NOW + 60000, score: scores[key],
      transcript_index_type: { min_score: '1.00', max_score: '10.00' },
    })) : [],
    detail: id => reply({ id, score: '1' }), // 详情的分值不能覆盖列表
  });
  assert.deepEqual(posts, []);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list).map(r => [r.id, r.score]), [[42, 4.5], [43, 10], [45, 5]]);
  assert.equal(store.bit_sc_blacklist, '90');
  assert.deepEqual(reads.filter(url => url.startsWith('/api/course/info/')),
    ['/api/course/info/42', '/api/course/info/43', '/api/course/info/45']);
  assert.equal(JSON.parse(store.bit_sc_cache)[1][1], 46);
});

test('minimum score gates fresh and pickup attempts using only the public list', async () => {
  const offStore = { ...prefs([]), bit_sc_min_score: '4', bit_sc_pickup_mode: 'false', bit_sc_cache: '{"1":40}' };
  const offRun = await run('monitor', offStore, {
    list: stage => stage === 2 ? ['3', null, '5', '4'].map((score, i) => ({
      id: 41 + i, score, surplus: 1, sign_start_time: NOW - 60000,
    })) : [],
    detail: id => reply({ id, score: '2' }),
  });
  assert.deepEqual(offRun.posts, []);
  assert.deepEqual(offRun.reads.filter(url => url.startsWith('/api/course/info/')), []);
  assert.equal(offRun.reads.filter(url => url === '/api/course/status').length, 0);

  for (const cache of ['{"1":40}', '{"1":50}']) {
    const store = { ...prefs([]), bit_sc_min_score: '4', bit_sc_pickup_mode: 'true', bit_sc_cache: cache };
    const { posts, reads } = await run('monitor', store, {
      list: stage => stage === 2 ? ['3', null, '5', '4'].map((score, i) => ({
        id: 41 + i, score, surplus: 1, sign_start_time: NOW - 60000,
      })) : [],
      detail: id => reply({ id, score: '2' }),
    });
    assert.deepEqual(posts.map(p => p.id), [43, 44]);
    assert.deepEqual(reads.filter(url => url.startsWith('/api/course/info/')),
      ['/api/course/info/43', '/api/course/info/44']);
    assert.equal(reads.filter(url => url === '/api/course/status').length, 2);
  }
});

test('minimum score is rechecked from the saved list score by scheduled and debug signup', async () => {
  for (const name of ['signup', 'monitor']) {
    const other = { ...row(48), user_id: '456' };
    const store = { ...prefs([{ ...row(42), score: '3' }, { ...row(43), score: '4.00' }, { ...row(44), score: 5 }, other]),
      bit_sc_min_score: '4', bit_sc_debug: 'true' };
    const { posts, reads } = await run(name, store, { detail: id => reply({ id, score: '1' }) });
    assert.equal(reads.includes('/api/course/info/42'), false);
    assert.deepEqual(posts.map(p => p.id), [43, 44]);
    assert.deepEqual(JSON.parse(store.bit_sc_signup_list), [other]);
    assert.equal(store.bit_sc_blacklist, '43,44');
  }
});

test('a new threshold applies to previously queued activities and preserves other eligibility checks', async () => {
  const store = prefs([]);
  const list = stage => stage === 1 ? ['4', '6', '5'].map((score, i) => ({
    id: 42 + i, score, sign_start_time: NOW + 30000,
  })) : [];
  await run('monitor', store, { list });
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list).map(item => item.score), [4, 6, 5]);
  store.bit_sc_min_score = '5';
  const { posts, reads } = await run('signup', store, {
    detail: id => reply({ id, approval_status: id === 43 ? 0 : 1 }),
  });
  assert.deepEqual(posts.map(p => p.id), [44]);
  assert.equal(reads.includes('/api/course/info/42'), false);
  assert.equal(store.bit_sc_signup_list, '[]');
  assert.equal(store.bit_sc_blacklist, '44');
});

test('minimum score never falls back to detail for missing or malformed list scores, and can be disabled', async () => {
  for (const name of ['signup', 'monitor']) {
    for (const score of [undefined, null, '', '5分', [5], true]) {
      const store = { ...prefs([{ ...row(), score }]), bit_sc_min_score: '4', bit_sc_debug: 'true' };
      const original = store.bit_sc_signup_list;
      const { posts, reads } = await run(name, store, { detail: id => reply({ id, score: '8' }) });
      assert.deepEqual(posts, []);
      assert.equal(reads.includes('/api/course/info/42'), false);
      assert.equal(store.bit_sc_signup_list, original);
    }
    for (const min of [' ', '0']) {
      const store = { ...prefs(), bit_sc_min_score: min, bit_sc_debug: 'true' };
      assert.deepEqual((await run(name, store)).posts.map(p => p.id), [42]);
    }
  }
  for (const list of [upcoming, ongoing]) {
    const store = { ...prefs([]), bit_sc_min_score: '4', bit_sc_pickup_mode: 'true' };
    const { posts, reads } = await run('monitor', store, { list });
    assert.deepEqual(posts, []);
    assert.equal(reads.includes('/api/course/info/42'), false);
    assert.equal(store.bit_sc_signup_list, '[]');
  }
});

test('monitor refreshes missing or changed queue scores from the list before debug signup', async () => {
  const other = { ...row(44), user_id: '456', score: 7 };
  const store = { ...prefs([row(42), { ...row(43), score: 6 }, other]), bit_sc_min_score: '4',
    bit_sc_cache: '{"1":50}', bit_sc_debug: 'true' };
  const { posts, reads } = await run('monitor', store, {
    list: stage => stage === 2 ? [{ id: 42, score: '5' }, { id: 43, score: '2' }, { id: 44, score: '1' }] : [],
  });
  assert.deepEqual(posts.map(p => p.id), [42]);
  assert.equal(reads.includes('/api/course/info/43'), false);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), [other]);
});

test('failed score persistence cannot let debug signup use a stale higher score', async () => {
  const store = { ...prefs([{ ...row(), score: 8 }]), bit_sc_min_score: '4', bit_sc_debug: 'true' };
  const { posts, reads } = await run('monitor', store, {
    list: stage => stage === 2 ? [{ id: 42, score: '2' }] : [],
    persist: key => key !== 'bit_sc_signup_list',
  });
  assert.deepEqual(posts, []);
  assert.equal(reads.includes('/api/course/info/42'), false);
});

test('scheduled signup honors queue score refreshes during a wait without accepting rescheduled tasks', async () => {
  const future = id => row(id, NOW + 30000);
  const store = { ...prefs([future(42), { ...future(43), score: 6 }, future(44)]), bit_sc_min_score: '4' };
  const changed = { ...row(44, NOW + 3600000), score: 5 };
  const { posts, reads } = await run('signup', store, {
    wait(ms) {
      if (ms === 30000) store.bit_sc_signup_list = JSON.stringify([
        { ...future(42), score: 4 }, { ...future(43), score: 2 }, changed,
      ]);
    },
  });
  assert.deepEqual(posts.map(p => p.id), [42]);
  assert.equal(reads.includes('/api/course/info/43'), false);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), [changed]);
});

test('missing list scores use the existing 24-hour retry limit without fetching details', async () => {
  for (const name of ['monitor', 'signup']) {
    const store = { ...prefs(), bit_sc_min_score: '4', bit_sc_debug: 'true',
      bit_sc_signup_retry: JSON.stringify({ '123:42:0': { t: NOW - 86400000, r: 'score', n: 'score' } }) };
    const { posts, reads, notices } = await run(name, store);
    assert.deepEqual(posts, []);
    assert.equal(reads.includes('/api/course/info/42'), false);
    assert.equal(store.bit_sc_signup_list, '[]');
    assert.deepEqual(JSON.parse(store.bit_sc_signup_retry), {});
    assert.match(notices.join(' '), /超过24小时/);
  }
});

test('invalid minimum score warns and preserves tasks instead of silently disabling the filter', async () => {
  for (const name of ['signup', 'monitor']) {
    for (const min of ['-1', '4分', 'Infinity', '8.1', 9]) {
      const store = { ...prefs(), bit_sc_min_score: min, bit_sc_debug: 'true' };
      const { posts, notices } = await run(name, store, { detail: id => reply({ id, score: '5' }) });
      assert.deepEqual(posts, []);
      assert.equal(store.bit_sc_signup_list, prefs().bit_sc_signup_list);
      assert.match(notices.join(' '), /最低分值/);
    }
  }
});

test('raising the minimum score during a read prevents stale queue and signup writes', async () => {
  for (const name of ['signup', 'monitor']) {
    const store = { ...prefs(name === 'monitor' ? [] : [{ ...row(), score: 3 }]), bit_sc_min_score: '3', bit_sc_pickup_mode: 'true' };
    const { posts } = await run(name, store, {
      list: stage => ongoing(stage).map(r => ({ ...r, score: '3' })),
      status() { store.bit_sc_min_score = '4'; },
    });
    assert.deepEqual(posts, []);
    assert.equal(store.bit_sc_min_score, '4');
  }
  const store = { ...prefs([]), bit_sc_min_score: '3' };
  await run('monitor', store, {
    list: stage => upcoming(stage).map(r => ({ ...r, score: '3' })),
    detail(id) { store.bit_sc_min_score = '4'; return reply({ id, score: '3' }); },
  });
  assert.equal(store.bit_sc_min_score, '4');
  assert.equal(store.bit_sc_signup_list, '[]');
});

test('dedicated cancel ID wins, generic preferences never choose a target or act as a login', async () => {
  const generic = { course_id: '99', bit_sc_course_id: '99', DEKT_COURSE_ID: '99', dekt_course_id: '99' };
  for (const store of [
    { ...prefs(), ...generic },
    { ...generic, bit_sc_unenroll_course_id: '42' },
    { ...prefs(), bit_sc_unenroll_course_id: '42', dekt_unenroll_course_id: '43' },
    { ...prefs(), bit_sc_unenroll_course_id: '042', bit_sc_last_signup: JSON.stringify(row()) },
  ]) {
    const { posts, result } = await run('unenroll', store);
    assert.equal(result.ret, false);
    assert.deepEqual(posts, []);
  }
  const { posts, result } = await run('unenroll', { ...prefs(), ...generic, bit_sc_unenroll_course_id: '42' });
  assert.equal(result.ret, true);
  assert.deepEqual(posts, [{ pathname: '/api/course/cancelApply', id: 42, now: NOW }]);
});

test('cancel fallback requires a verified same-account last success', async () => {
  for (const last of [{ id: 42 }, { id: 42, user_id: 456 }, { id: [42], user_id: 123 }, row()]) {
    const store = { ...prefs(), bit_sc_last_signup: JSON.stringify(last) };
    const { posts } = await run('unenroll', store);
    assert.equal(posts.length, last.user_id === '123' ? 1 : 0);
  }
  for (const profile of [reply({ id: 123 }, 401), reply({ id: [123] }), reply({})]) {
    const store = { ...prefs(), bit_sc_last_signup: JSON.stringify(row()) };
    assert.deepEqual((await run('unenroll', store, { profile: () => profile })).posts, []);
  }
});

test('cancel revalidates login, explicit target and fallback immediately before POST', async () => {
  for (const change of [
    { bit_sc_token: 'other' },
    { bit_sc_unenroll_course_id: '43' },
    { bit_sc_last_signup: JSON.stringify(row(43)) },
  ]) {
    const store = { ...prefs(), bit_sc_last_signup: JSON.stringify(row()) };
    const { posts } = await run('unenroll', store, { status() { Object.assign(store, change); } });
    assert.deepEqual(posts, []);
  }
});

test('legacy rows and other users remain visible and cannot be claimed implicitly', async () => {
  for (const rows of [[{ id: 42, time: '0' }], [{ ...row(), user_id: '999' }]]) {
    const store = { ...prefs(rows), bit_sc_debug: 'true', bit_sc_pickup_mode: 'true' };
    const original = store.bit_sc_signup_list;
    const { posts, notices } = await run('signup', store);
    assert.deepEqual(posts, []);
    assert.match(notices.join(' '), /当前账号.*重新添加/);
    assert.deepEqual((await run('monitor', store, { list: ongoing })).posts, []);
    assert.equal(store.bit_sc_signup_list, original);
  }
});

test('monitor queues only items it can bind to a verified current account', async () => {
  const store = prefs([]);
  await run('monitor', store, { list: upcoming });
  const [item] = JSON.parse(store.bit_sc_signup_list);
  assert.equal(item.id, 42);
  assert.equal(item.user_id, '123');
  for (const profile of [reply({}), reply({ id: [123] }), reply({ id: 123 }, 503)]) {
    const bad = { ...prefs([]), bit_sc_pickup_mode: 'true' };
    const { posts } = await run('monitor', bad, { profile: () => profile, list: monitorList });
    assert.deepEqual(posts, []);
    assert.equal(bad.bit_sc_signup_list, '[]');
  }
});

test('all rows due at the same time run serially after one wait; later rows within budget run in the same round', async () => {
  const later = row(44, NOW + 120000);
  const store = prefs([row(42, NOW + 30000), later, row(43, NOW + 30000)]);
  const { posts } = await run('signup', store);
  assert.deepEqual(posts.map(p => [p.id, p.now]), [[42, NOW + 30000], [43, NOW + 32000], [44, NOW + 120000]]);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), []);
});

test('deleting a task during wait prevents submission and writeback', async () => {
  const store = prefs([row(42, NOW + 30000)]);
  const { posts } = await run('signup', store, { wait() { store.bit_sc_signup_list = '[]'; } });
  assert.deepEqual(posts, []);
  assert.equal(store.bit_sc_signup_list, '[]');
});

test('queue edits, duplicates, auth or filter changes during status read prevent writes', async () => {
  for (const change of [
    { bit_sc_signup_list: '[]' }, { bit_sc_signup_list: '{bad' },
    { bit_sc_signup_list: JSON.stringify([row(42, NOW + 600000)]) },
    { bit_sc_signup_list: JSON.stringify([row(), row()]) },
    { bit_sc_token: 'other' }, { bit_sc_blacklist: '[42]' }, { bit_sc_blacklist_body_keywords: '新增' },
  ]) {
    const store = prefs();
    const { posts } = await run('signup', store, { status() { Object.assign(store, change); } });
    assert.deepEqual(posts, []);
    assert.equal(store.bit_sc_signup_list, change.bit_sc_signup_list || prefs().bit_sc_signup_list);
  }
});

test('completion never clobbers rescheduled, removed, newly added or malformed rows', async () => {
  for (const newest of ['[]', '{bad', JSON.stringify([row(42, NOW + 120000), row(44)])]) {
    const store = prefs([row(), row(43, NOW + 7200000)]);
    const { posts } = await run('signup', store, { post() { store.bit_sc_signup_list = newest; return reply({}); } });
    assert.equal(posts.length, 1);
    assert.equal(store.bit_sc_signup_list, newest);
  }
});

test('ambiguous receipt prevents another write even after stale negative preflight and queue deletion', async () => {
  for (const post of [
    () => { throw new Error('timeout'); }, () => reply({}, 503), () => ({ body: '{"code":200}' }),
    () => ({ statusCode: 200, body: 'broken' }), () => ({ statusCode: 200, body: '{"code":503}' }),
  ]) {
    const store = prefs();
    const { posts, notices } = await run('signup', store, { post });
    assert.equal(posts.length, 1);
    assert.match(notices.join(' '), /不会自动重发/);
    assert.equal(store.bit_sc_signup_list, prefs().bit_sc_signup_list);
    assert.deepEqual((await run('signup', store)).posts, []);
    store.bit_sc_signup_list = '[]';
    store.bit_sc_pickup_mode = 'true';
    assert.deepEqual((await run('monitor', store, { list: ongoing })).posts, []);
  }
});

test('live monitor and scheduled signup sharing a queue do not double-write', async () => {
  const store = { ...prefs(), bit_sc_pickup_mode: 'true', bit_sc_debug: 'true' };
  const results = await Promise.all([run('monitor', store, { list: ongoing }), run('signup', store)]);
  assert.equal(results.flatMap(r => r.posts).length, 1);
  assert.equal(store.bit_sc_signup_list, '[]');
});

test('when hold cannot be saved or the watchdog expires neither entry may send late writes', async () => {
  for (const name of ['monitor', 'signup']) {
    for (const hooks of [
      { persist: key => !key.startsWith('bit_sc_apply_hold_') },
      { status: (id, watchdog) => { watchdog(); } },
    ]) {
      const store = { ...prefs(name === 'monitor' ? [] : [row()]), bit_sc_pickup_mode: 'true' };
      const { posts, reads } = await run(name, store, { ...hooks, list: ongoing });
      assert.ok(reads.includes('/api/course/status'));
      assert.deepEqual(posts, []);
    }
  }
});

test('required detail: transient failures keep the row, structural failures finish it (no POST either way)', async () => {
  for (const {detail, queuedList} of [
    {detail: reply({}, 503), queuedList: prefs().bit_sc_signup_list},
    {detail: reply({ id: 43, body: '不相关' }), queuedList: '[]'},
    {detail: reply({ id: 42, summary: '只有摘要' }), queuedList: '[]'},
  ]) {
    const store = { ...prefs(), bit_sc_blacklist_body_keywords: '过滤词' };
    const hooks = { detail: () => detail, list: monitorList };
    const queued = await run('signup', store, hooks);
    assert.deepEqual(queued.posts, []);
    assert.equal(store.bit_sc_signup_list, queuedList);
    const live = { ...prefs([]), bit_sc_blacklist_body_keywords: '过滤词', bit_sc_pickup_mode: 'true' };
    const observed = await run('monitor', live, hooks);
    assert.ok(observed.reads.includes('/api/course/info/42'));
    assert.deepEqual(observed.posts, []);
    assert.equal(live.bit_sc_signup_list, '[]');
  }
});

test('invalid task times never become immediate writes, including the debug path', async () => {
  for (const name of ['signup', 'monitor']) {
    const times = [false, [0], '2026-02-30T09:00:00Z', '2026-12-15 08:00junk'];
    const store = { ...prefs(times.map((time, i) => row(80 + i, time))), bit_sc_debug: 'true' };
    const original = store.bit_sc_signup_list;
    assert.deepEqual((await run(name, store)).posts, []);
    assert.equal(store.bit_sc_signup_list, original);
  }
});

test('a queue edit during local hold acquisition aborts before the networking boundary', async () => {
  const store = prefs();
  const { posts } = await run('signup', store, {
    persist(key, value) {
      if (key.startsWith('bit_sc_apply_hold_') && value) store.bit_sc_signup_list = '[]';
    },
  });
  assert.deepEqual(posts, []);
  assert.equal(store.bit_sc_signup_list, '[]');
});

test('live monitor protects an ambiguous receipt from subsequent live and scheduled attempts', async () => {
  const store = { ...prefs([]), bit_sc_pickup_mode: 'true' };
  const { posts } = await run('monitor', store, { list: ongoing, post: () => reply({}, 504) });
  assert.equal(posts.length, 1);
  assert.deepEqual((await run('monitor', store, { list: ongoing })).posts, []);
  store.bit_sc_signup_list = JSON.stringify([row()]);
  assert.deepEqual((await run('signup', store)).posts, []);
});

test('ambiguous metadata prevents cancel even if an object or array appears numeric', async () => {
  const store = { ...prefs(), bit_sc_unenroll_course_id: '42' };
  const { posts } = await run('unenroll', store, { status: () => reply({ course_id: [42], is_apply: true }) });
  assert.deepEqual(posts, []);
});
