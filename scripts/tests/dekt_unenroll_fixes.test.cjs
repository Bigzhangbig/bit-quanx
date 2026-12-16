const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../dekt_unenroll.js'), 'utf8');
const row = (id, user_id = '123') => ({ id, title: '活动' + id, time: '2026-12-15T08:00:00.000Z', user_id });
const jsonReply = (code, data, statusCode = 200, message) => ({
  statusCode,
  body: JSON.stringify({ code, ...(message ? { message } : {}), data }),
});

// 运行完整 QX 脚本（vm 沙箱），mock $prefs/$task.fetch/$notify/$done；不访问真实网络。
async function runUnenroll(store, hooks = {}) {
  const posts = [], notices = [], requests = [], logs = [];
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const scope = {
    console: { log: (...args) => logs.push(args.join(' ')), error: (...args) => logs.push(args.join(' ')) },
    setTimeout(fn) { queueMicrotask(fn); return 1; },
    clearTimeout() {},
    $prefs: {
      valueForKey: (key) => store[key],
      setValueForKey: (value, key) => {
        if (hooks.persist?.(key, value) === false) return false;
        store[key] = value;
        return true;
      },
    },
    $notify: (...args) => notices.push(args.slice(0, 3).join(' ')),
    $done: (arg) => resolveDone(arg),
    $task: {
      async fetch(req) {
        const url = new URL(req.url);
        const pathname = url.pathname;
        requests.push({ method: req.method, pathname, timeout: req.timeout });
        if (req.method === 'POST') {
          posts.push({ pathname, body: req.body, timeout: req.timeout });
          if (hooks.post) return hooks.post(req);
          return jsonReply(200, null, 200, '取消成功');
        }
        if (pathname === '/api/user/info') return hooks.profile?.() || jsonReply(200, { id: 123 });
        if (pathname === '/api/course/status') {
          const id = Number(url.searchParams.get('course_id'));
          return hooks.status?.(req) || jsonReply(200, { course_id: id, is_apply: true });
        }
        throw new Error('unmocked request: ' + req.method + ' ' + pathname);
      },
    },
  };
  vm.runInNewContext(SOURCE, scope, { timeout: 2000 });
  const timer = new Promise((_, fail) => setTimeout(() => fail(new Error('missing QX completion')), 1500));
  const result = await Promise.race([done, timer]);
  await new Promise((resolve) => setImmediate(resolve));
  return { posts, notices, requests, result, logs };
}

test('explicit cancel success clears same-value explicit keys and removes only own signup-list rows', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_unenroll_course_id: '42',
    dekt_unenroll_course_id: '42',
    bit_sc_signup_list: JSON.stringify([
      row(42),                       // 本账号目标行：应移除
      row(43),                       // 本账号其他活动：保留
      { id: 42, title: '旧行', time: '0' }, // 无 user_id 的旧行：按归属语义保留
      row(42, '999'),                // 其他账号行：保留
    ]),
  };
  const concurrent = row(44);
  const { posts, notices, requests, result } = await runUnenroll(store, {
    post() {
      // 取消请求发出后、清理前并发新增的一行必须保留（清理须重读最新列表）
      const latest = JSON.parse(store.bit_sc_signup_list);
      store.bit_sc_signup_list = JSON.stringify([...latest, concurrent]);
      return jsonReply(200, null, 200, '取消成功');
    },
  });
  assert.equal(result.ret, true);
  assert.deepEqual(posts.map((p) => p.pathname), ['/api/course/cancelApply']);
  assert.deepEqual(JSON.parse(posts[0].body), { course_id: 42 });
  // U2：两键同值时两键都清空（修复前只清首键）
  assert.equal(store.bit_sc_unenroll_course_id, '');
  assert.equal(store.dekt_unenroll_course_id, '');
  const after = JSON.parse(store.bit_sc_signup_list);
  assert.ok(!after.some((r) => r.id === 42 && r.user_id === '123'), 'own target row removed');
  assert.deepEqual(after.map((r) => r.id).sort(), [42, 42, 43, 44]);
  assert.ok(after.some((r) => r.id === 42 && r.user_id === '999'), 'other account row kept');
  assert.ok(after.some((r) => r.id === 42 && !('user_id' in r)), 'legacy row kept');
  assert.ok(after.some((r) => r.id === 44), 'concurrently added row kept');
  assert.equal(store.bit_sc_blacklist, '42');
  assert.match(notices.join(' '), /已从待报名列表移除/);
  assert.ok(requests.every((r) => r.timeout === 15000), 'every request sets timeout=15000');
});

test('malformed signup list is preserved and reported; explicit key still cleared', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_unenroll_course_id: '42',
    bit_sc_signup_list: '{坏的JSON',
  };
  const { notices, result } = await runUnenroll(store);
  assert.equal(result.ret, true);
  assert.equal(store.bit_sc_signup_list, '{坏的JSON', 'malformed list untouched');
  assert.equal(store.bit_sc_unenroll_course_id, '', 'used explicit key cleared');
  assert.match(notices.join(' '), /待报名列表格式异常，未自动清理/);
});

test('signup list write failure preserves original value and is reported', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_unenroll_course_id: '42',
    bit_sc_signup_list: JSON.stringify([row(42), row(43)]),
  };
  const original = store.bit_sc_signup_list;
  const { notices, result } = await runUnenroll(store, {
    persist: (key) => key !== 'bit_sc_signup_list',
  });
  assert.equal(result.ret, true);
  assert.equal(store.bit_sc_signup_list, original, 'list unchanged when write fails');
  assert.match(notices.join(' '), /待报名列表更新失败/);
});

test('fallback cancel success cleans the signup list without touching explicit keys', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_last_signup: JSON.stringify(row(42)),
    bit_sc_signup_list: JSON.stringify([row(42), row(43)]),
  };
  const { posts, result } = await runUnenroll(store);
  assert.equal(result.ret, true);
  assert.deepEqual(posts.map((p) => p.pathname), ['/api/course/cancelApply']);
  assert.equal(store.bit_sc_unenroll_course_id, undefined);
  assert.equal(store.dekt_unenroll_course_id, undefined);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list).map((r) => r.id), [43]);
  assert.equal(store.bit_sc_blacklist, '42');
});

test('failed cancel clears nothing, keeps the signup list and adds no blacklist entry', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_unenroll_course_id: '42',
    bit_sc_signup_list: JSON.stringify([row(42)]),
  };
  const original = store.bit_sc_signup_list;
  const { result } = await runUnenroll(store, {
    post: () => jsonReply(500, null, 200, '服务端失败'),
  });
  assert.equal(result.ret, false);
  assert.equal(store.bit_sc_unenroll_course_id, '42');
  assert.equal(store.bit_sc_signup_list, original);
  assert.equal(store.bit_sc_blacklist, undefined);
});

test('string network rejection reason is surfaced verbatim instead of the generic fallback', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_unenroll_course_id: '42',
    bit_sc_signup_list: JSON.stringify([row(42)]),
  };
  const { notices, result } = await runUnenroll(store, {
    post: () => { throw 'fixture-net-down'; },
  });
  assert.equal(result.ret, false);
  const text = notices.join(' ');
  assert.match(text, /fixture-net-down/);
  assert.ok(!text.includes('网络请求未完成'));
  assert.equal(store.bit_sc_unenroll_course_id, '42', 'key kept on network failure');
});

test('clear failure (setdata false) is warned in notice and logged (U1)', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_unenroll_course_id: '42',
    dekt_unenroll_course_id: '42',
  };
  const { notices, logs, result } = await runUnenroll(store, {
    // 首键写入被拒（setdata 返回 false），第二键可正常清除
    persist: (key) => key !== 'bit_sc_unenroll_course_id',
  });
  assert.equal(result.ret, true, 'cancel itself still succeeds');
  assert.equal(store.bit_sc_unenroll_course_id, '42', 'failed key retained');
  assert.equal(store.dekt_unenroll_course_id, '', 'other same-value key still cleared');
  assert.match(notices.join(' '), /取消课程 ID 未清除，请手动检查 BoxJS/);
  assert.match(logs.join('\n'), /清除取消课程 ID 失败/);
});

test('only explicit keys still holding the target value are cleared (U2)', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_unenroll_course_id: '42',
    dekt_unenroll_course_id: '42',
  };
  const { result } = await runUnenroll(store, {
    post() {
      // 取消期间第二键被改成新意图 99，清理时必须重读比对、不得抹掉
      store.dekt_unenroll_course_id = '99';
      return jsonReply(200, null, 200, '取消成功');
    },
  });
  assert.equal(result.ret, true);
  assert.equal(store.bit_sc_unenroll_course_id, '');
  assert.equal(store.dekt_unenroll_course_id, '99', 'changed key untouched');
});

test('empty network error reason is normalized to UndefinedError (U3)', async () => {
  for (const reason of ['', { error: '' }]) {
    const store = {
      bit_sc_token: 'fixture',
      bit_sc_unenroll_course_id: '42',
      bit_sc_signup_list: JSON.stringify([row(42)]),
    };
    const { notices, result } = await runUnenroll(store, {
      post: () => { throw reason; },
    });
    assert.equal(result.ret, false);
    assert.match(notices.join(' '), /UndefinedError/, `reason=${JSON.stringify(reason)} normalized`);
    assert.equal(store.bit_sc_unenroll_course_id, '42', 'key kept on network failure');
  }
});

test('not-applied run clears residual explicit key and reports cleanup (U1 residual)', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_unenroll_course_id: '42',
    dekt_unenroll_course_id: '42',
  };
  const { posts, result } = await runUnenroll(store, {
    status: () => jsonReply(200, { course_id: 42, is_apply: false }),
  });
  assert.equal(result.ret, false);
  assert.deepEqual(posts, [], 'no cancel request when not applied');
  assert.equal(store.bit_sc_unenroll_course_id, '', 'residual first key cleared');
  assert.equal(store.dekt_unenroll_course_id, '', 'residual second key cleared');
  assert.equal(store.bit_sc_blacklist, undefined, 'no blacklist entry without a successful cancel');
  assert.match(result.msg, /该活动未报名/);
  assert.match(result.msg, /已清除残留的取消课程 ID/);
});

test('not-applied residual clear leaves a different-value key untouched (U1 residual)', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_unenroll_course_id: '42',
    dekt_unenroll_course_id: '42',
  };
  const { result } = await runUnenroll(store, {
    status() {
      // 状态查询期间第二键被改成新意图 99，残留清理不得抹掉它
      store.dekt_unenroll_course_id = '99';
      return jsonReply(200, { course_id: 42, is_apply: false });
    },
  });
  assert.equal(store.bit_sc_unenroll_course_id, '', 'same-value residual key cleared');
  assert.equal(store.dekt_unenroll_course_id, '99', 'changed key untouched');
  assert.match(result.msg, /已清除残留的取消课程 ID/);
});

test('not-applied residual clear failure is warned in the returned message (U1 residual)', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_unenroll_course_id: '42',
  };
  const { posts, logs, result } = await runUnenroll(store, {
    status: () => jsonReply(200, { course_id: 42, is_apply: false }),
    persist: (key) => key !== 'bit_sc_unenroll_course_id',
  });
  assert.equal(result.ret, false);
  assert.deepEqual(posts, [], 'no cancel request when not applied');
  assert.equal(store.bit_sc_unenroll_course_id, '42', 'failed key retained');
  assert.match(result.msg, /该活动未报名/);
  assert.match(result.msg, /取消课程 ID 未清除，请手动检查 BoxJS/);
  assert.ok(!/已清除残留的取消课程 ID/.test(result.msg), 'failure must not report success cleanup');
  assert.match(logs.join('\n'), /清除取消课程 ID 失败/);
});

test('not-applied fallback target keeps the plain not-applied message (U1 residual)', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_last_signup: JSON.stringify(row(42)),
  };
  const { posts, result } = await runUnenroll(store, {
    status: () => jsonReply(200, { course_id: 42, is_apply: false }),
  });
  assert.equal(result.ret, false);
  assert.deepEqual(posts, [], 'no cancel request when not applied');
  assert.equal(result.msg, '该活动未报名', 'fallback path unchanged');
  assert.equal(store.bit_sc_unenroll_course_id, undefined);
  assert.equal(store.dekt_unenroll_course_id, undefined);
});

test('blacklist write failure (setdata false) is reported as failure, not success (U4 attached)', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_unenroll_course_id: '42',
  };
  const { notices, logs, result } = await runUnenroll(store, {
    persist: (key) => key !== 'bit_sc_blacklist',
  });
  assert.equal(result.ret, true, 'cancel itself still succeeds');
  assert.equal(store.bit_sc_blacklist, undefined, 'failed blacklist write not persisted');
  assert.equal(store.bit_sc_unenroll_course_id, '', 'explicit key still cleared');
  const text = notices.join(' ');
  assert.match(text, /添加黑名单失败，请手动检查/);
  assert.ok(!text.includes('已自动添加到黑名单'), 'must not claim blacklist success');
  assert.match(logs.join('\n'), /添加黑名单失败/);
});

test('second blank run does not cancel a different last signup', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_unenroll_course_id: '42',
    bit_sc_last_signup: JSON.stringify(row(99)),
  };
  const first = await runUnenroll(store, {
    status(req) {
      const id = Number(new URL(req.url).searchParams.get('course_id'));
      return jsonReply(200, { course_id: id, is_apply: true });
    },
  });
  assert.equal(first.result.ret, true);
  assert.equal(first.posts.length, 1);
  assert.equal(store.bit_sc_unenroll_course_id, '');

  const second = await runUnenroll(store);
  assert.equal(second.result.ret, false);
  assert.deepEqual(second.posts, []);
  assert.match(second.result.msg, /不会自动改取消另一门课/);
});

// --- dekt_cookie.js syncToGist Gist 读取失败守卫（U4） ---
const COOKIE_SOURCE = fs.readFileSync(path.join(__dirname, '../dekt_cookie.js'), 'utf8');

async function runCookie(store, gistGetResponse, request, patchStatus = 200) {
  const fetches = [], logs = [];
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const scope = {
    console: { log: (...args) => logs.push(args.join(' ')), error: (...args) => logs.push(args.join(' ')) },
    setTimeout(fn) { queueMicrotask(fn); return 1; },
    clearTimeout() {},
    $prefs: {
      valueForKey: (key) => store[key],
      setValueForKey: (value, key) => { store[key] = value; return true; },
    },
    $request: request || {
      url: 'https://xsshsj.bit.edu.cn/some/path',
      headers: { Cookie: 'JSESSIONID=new-session' },
    },
    $notify: () => {},
    $done: (arg) => resolveDone(arg),
    $task: {
      async fetch(req) {
        fetches.push(req);
        if (req.method === 'GET') return gistGetResponse;
        if (req.method === 'PATCH') return { statusCode: patchStatus, body: '{}' };
        throw new Error('unmocked fetch: ' + req.method);
      },
    },
  };
  vm.runInNewContext(COOKIE_SOURCE, scope, { timeout: 2000 });
  const timer = new Promise((_, fail) => setTimeout(() => fail(new Error('missing QX completion')), 1500));
  await Promise.race([done, timer]);
  await new Promise((resolve) => setImmediate(resolve));
  return { fetches, logs };
}

function cookieStore() {
  return {
    bit_sc_token: 'fixture',
    bit_sc_user_id: '123',
    social_jsessionid: 'old-session',
    '@gist.token': 'gh-token',
    bit_sc_gist_id: 'gist123',
    bit_sc_gist_filename: 'bit_cookies.json',
  };
}

test('cookie syncToGist abandons PATCH when gist read fails (U4)', async () => {
  const { fetches, logs } = await runCookie(cookieStore(), { statusCode: 500, body: 'Server Error' });
  assert.deepEqual(fetches.map((f) => f.method), ['GET'], 'no PATCH after failed gist read');
  assert.match(logs.join('\n'), /Gist 读取失败，放弃本次同步/);
});

test('cookie syncToGist still syncs when gist file is missing (U4)', async () => {
  const gistGet = { statusCode: 200, body: JSON.stringify({ files: {} }) };
  const { fetches } = await runCookie(cookieStore(), gistGet);
  assert.deepEqual(fetches.map((f) => f.method), ['GET', 'PATCH']);
  const patched = JSON.parse(JSON.parse(fetches[1].body).files['bit_cookies.json'].content);
  assert.equal(patched.social_jsessionid, 'new-session');
});

test('same token syncs changed settings, retries failures and skips identical snapshots', async () => {
  const store = { ...cookieStore(), bit_sc_blacklist_keywords: '讲座', bit_sc_min_score: '4',
    bit_sc_auto_blacklist_categories: '1,3', bit_sc_unenroll_course_id: '123' };
  const request = { url: 'https://qcbldekt.bit.edu.cn/api/user/info',
    headers: { Authorization: 'fixture', Referer: 'fixture' } };
  const content = JSON.stringify({ token: 'remote', extra: 42, boxjs: { other: true } });
  const get = { statusCode: 200, body: JSON.stringify({ files: { 'bit_cookies.json': { content } } }) };
  const run = async (status = 200) => (await runCookie(store, get, request, status)).fetches;
  const payload = calls => JSON.parse(JSON.parse(calls[1].body).files['bit_cookies.json'].content);
  const first = payload(await run());
  assert.equal(first.token, 'remote');
  assert.equal(first.extra, 42);
  assert.deepEqual(first.boxjs, { other: true, blacklist_keywords: '讲座', min_score: '4', auto_blacklist_categories: '1,3' });
  assert.equal((await run()).length, 0);
  store.bit_sc_blacklist_keywords = '';
  assert.equal(payload(await run(503)).boxjs.blacklist_keywords, '');
  assert.equal(payload(await run()).boxjs.blacklist_keywords, '');
  assert.equal((await run()).length, 0);
});
