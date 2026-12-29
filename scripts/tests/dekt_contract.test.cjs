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
    const result = await fixture.autoSignup(42, 'fixture', {}, () => () => {});
    assert.equal(result.skipped, true);
    assert.equal(fixture.readCount(), response.data?.is_apply === true || response.code === 403 ? 1 : 3);
    assert.equal(fixture.writes.length, 0);
  }
});

test('an explicitly unregistered course sends the existing action once', async () => {
  const fixture = mockMonitor({code: 200, data: {course_id: '42', is_apply: false}});
  assert.equal((await fixture.autoSignup(42, 'fixture', {}, () => () => {})).success, true);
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
  assert.equal((await signup(42, {}, () => () => {})).alreadyEnrolled, true);
  reply.data.is_apply = null;
  assert.equal((await signup(42, {}, () => () => {})).skipped, true);
  assert.equal(writes, 0);
  reply.data.is_apply = false;
  assert.equal((await signup(42, {}, () => () => {})).success, true);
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

function loadBlacklistMatcher(httpGet) {
  return helpers(
    monitor,
    'function stripHtmlToText',
    'function parseDurationMinutes',
    {httpGet, console: {log() {}}},
    '({ stripHtmlToText, matchCourseBlacklist, isCourseApproved })',
  );
}

test('title, body, and place blacklists match only their own scopes', async () => {
  const urls = [];
  const {matchCourseBlacklist} = loadBlacklistMatcher(async (url) => {
    urls.push(url);
    const id = url.split('/').pop();
    const bodies = {
      101: '<p>本次<span>研讨</span>会&nbsp;欢迎参加</p>',
      2982: '<p>本次团体采用巴林特小组方式，要求在做心理委员或助人实践等方面有过实践经验。</p>',
      1553: '<p>以西部计划志愿者扎根边疆为原型，演出结束后发放志愿时长。</p>',
      1664: '<p>欢迎中关村校区同学报名，活动地点：良乡校区文萃楼</p>',
    };
    return {code: 200, data: {
      id: Number(id),
      body: bodies[id] || '',
      time_place: id === '1664' ? '良乡校区文萃楼' : (id === '2996' ? '中关村校区研教楼101报告厅' : '正常地点'),
    }};
  });
  const headers = {Authorization: 'Bearer fixture'};

  const seminar = await matchCourseBlacklist({id: 101, title: '普通文化活动'}, [], ['研讨会'], [], headers, new Map());
  assert.deepEqual({...seminar}, {keyword: '研讨会', field: 'body', scope: 'body'});

  const balint = await matchCourseBlacklist({id: 2982, title: '团体辅导 | 助人者的自我关怀小组'}, [], ['巴林特'], [], headers, new Map());
  assert.equal(balint.keyword, '巴林特');
  assert.equal(balint.scope, 'body');

  // 标题黑名单配“志愿”时，正文里的“志愿者/志愿时长”不应误伤
  const play = await matchCourseBlacklist({id: 1553, title: '青春戍边舞台剧观演'}, ['志愿'], [], [], headers, new Map());
  assert.equal(play, null);

  // 地点黑名单只查地点字段，不查正文里提到的“中关村”
  const liangxiang = await matchCourseBlacklist({id: 1664, title: '绿色发展宣讲'}, [], [], ['中关村'], headers, new Map());
  assert.equal(liangxiang, null);
  const zgc = await matchCourseBlacklist({id: 2996, title: '百家大讲堂'}, [], [], ['中关村'], headers, new Map());
  assert.deepEqual({...zgc}, {keyword: '中关村', field: 'time_place', scope: 'place'});
  assert.equal(urls.length, 4);
});

test('embedded fields avoid extra requests and title words do not hit place/body', async () => {
  let calls = 0;
  const {matchCourseBlacklist} = loadBlacklistMatcher(async () => {
    calls++;
    return {code: 200, data: {}};
  });
  const headers = {Authorization: 'Bearer fixture'};
  // 标题黑名单中的“报告”不应匹配地点里的“报告厅”
  const hall = await matchCourseBlacklist({id: 102, title: '学术前沿分享', time_place: '良乡校区报告厅'}, ['报告'], [], [], headers, new Map());
  assert.equal(hall, null);
  // 标题命中
  const reward = await matchCourseBlacklist({id: 2891, title: '单词打卡活动奖励'}, ['活动奖励'], [], [], headers, new Map());
  assert.deepEqual({...reward}, {keyword: '活动奖励', field: 'title', scope: 'title'});
  // 本地正文与地点命中
  const embedded = await matchCourseBlacklist({id: 103, title: '体验活动', body: '<p>学术&nbsp;讲座</p>'}, [], ['讲座'], [], headers, new Map());
  assert.deepEqual({...embedded}, {keyword: '讲座', field: 'body', scope: 'body'});
  const place = await matchCourseBlacklist({id: 104, title: '例会', time_place: '中关村校区'}, [], [], ['中关村'], headers, new Map());
  assert.deepEqual({...place}, {keyword: '中关村', field: 'time_place', scope: 'place'});
  assert.equal(calls, 0);
});

test('blacklist skips detail request when no keywords or no match, blocks unverifiable details, and checks approval', async () => {
  const urls = [];
  const {matchCourseBlacklist, stripHtmlToText, isCourseApproved} = loadBlacklistMatcher(async (url) => {
    urls.push(url);
    if (url.endsWith('/105')) throw new Error('offline');
    return {code: 200, data: {id: 106, body: '<p><img src="https://example.invalid/a.jpg"></p>'}};
  });
  const headers = {Authorization: 'Bearer fixture'};
  assert.equal(await matchCourseBlacklist({id: 100, title: '任意'}, [], [], [], headers, new Map()), null);
  assert.equal(urls.length, 0);

  assert.equal((await matchCourseBlacklist({id: 105, title: '普通活动'}, [], ['研讨会'], [], headers, new Map())).scope, 'unverified');
  assert.equal((await matchCourseBlacklist({id: 106, title: '海报活动'}, [], [], ['中关村'], headers, new Map())).scope, 'unverified');
  assert.equal(stripHtmlToText('<style>p{color:red}</style><p>第一段</p><p>第二&amp;第三</p>'), '第一段\n第二&第三');
  assert.deepEqual(urls, [
    'https://qcbldekt.bit.edu.cn/api/course/info/105',
    'https://qcbldekt.bit.edu.cn/api/course/info/106',
  ]);

  assert.equal(isCourseApproved({approval_status: 1, status: 2}), true);
  assert.equal(isCourseApproved({approval_status: 0, status: 0}), false);
  assert.equal(isCourseApproved({approval_status: '0'}), false);
  assert.equal(isCourseApproved({approval_status: 2}), false);
  assert.equal(isCourseApproved({status: 0}), false);
  assert.equal(isCourseApproved({}), true);
});

test('monitor checkCourses skips unapproved, title-blacklisted, and body-blacklisted courses', async () => {
  const store = {
    bit_sc_token: 'fixture',
    bit_sc_cache: '{"1": 200}',
    bit_sc_pickup_mode: 'true',
    bit_sc_blacklist_keywords: '活动奖励',
    bit_sc_blacklist_body_keywords: '研讨会',
    bit_sc_blacklist_place_keywords: '沙河',
    bit_sc_signup_list: '[]',
  };
  const notices = [];
  const infoUrls = [];
  const signedUp = [];
  const CONFIG = {
    tokenKey: 'bit_sc_token', cacheKey: 'bit_sc_cache', debugKey: 'bit_sc_debug',
    pickupKey: 'bit_sc_pickup_mode', notifyNoUpdateKey: 'bit_sc_notify_no_update',
    delayKey: 'bit_sc_random_delay', signupListKey: 'bit_sc_signup_list',
    filterCollegeKey: 'bit_sc_filter_college', filterGradeKey: 'bit_sc_filter_grade',
    filterTypeKey: 'bit_sc_filter_type', filterAutoBlacklistCategoriesKey: 'bit_sc_auto_blacklist_categories',
    blacklistKey: 'bit_sc_blacklist', blacklistKeywordsKey: 'bit_sc_blacklist_keywords',
    blacklistBodyKeywordsKey: 'bit_sc_blacklist_body_keywords',
    blacklistPlaceKeywordsKey: 'bit_sc_blacklist_place_keywords',
    categories: [{id: 1, name: '理想信念'}], statusMap: {1: '未开始', 2: '进行中'},
    requestTimeoutMs: 50,
  };
  const ongoing = [
    {id: 201, title: '单词打卡活动奖励', college: '[]', grade: '[]', student_type: '[]'},
    {id: 202, title: '普通标题甲', sign_start_time: '2026-12-15 11:00', college: '[]', grade: '[]', student_type: '[]'},
    {id: 203, title: '正常活动', sign_start_time: '2026-12-15 11:00', college: '[]', grade: '[]', student_type: '[]'},
    {id: 205, title: '未审核班级活动', approval_status: 0, status: 0, college: '[]', grade: '[]', student_type: '[]'},
  ];
  const upcoming = [
    {id: 204, title: '普通标题乙', sign_start_time: '2026-12-20 10:00:00', college: '[]', grade: '[]', student_type: '[]'},
    {id: 206, title: '沙河校区活动', time_place: '沙河校区教学楼', sign_start_time: '2026-12-21 10:00:00', college: '[]', grade: '[]', student_type: '[]'},
  ];
  const scope = {
    CONFIG,
    Date: createFakeDate(FIXED_NOW),
    console: {log() {}, error() {}},
    setTimeout: (fn) => { fn(); return 0; },
    $: {
      getdata: (key) => store[key],
      setdata: (val, key) => { store[key] = val; },
      msg: (...args) => notices.push(args.join(' ')),
      done() {},
    },
    getWechatJumpLink: async () => 'weixin://',
    getUserIdFromApi: async () => '123',
    checkSignupList: async () => {},
    autoSignup: async (id) => { signedUp.push(id); return {success: true, message: '报名成功'}; },
    getDurationIfTime: () => null,
    addToBlacklist: () => '',
    finishOnce() {},
    async httpGet(url) {
      if (url.includes('/api/course/list?')) {
        const status = Number(new URL(url).searchParams.get('sign_status'));
        return {code: 200, data: {items: status === 1 ? upcoming : ongoing}};
      }
      infoUrls.push(url);
      const id = url.split('/').pop();
      const bodies = {202: '<p>欢迎参加研讨会</p>', 203: '<p>正常内容</p>', 204: '<p>内部研讨会记录</p>'};
      const titles = {201: '单词打卡活动奖励', 202: '普通标题甲', 203: '正常活动', 204: '普通标题乙', 205: '未审核班级活动', 206: '沙河校区活动'};
      return {code: 200, data: {id: Number(id), title: titles[id] || '普通活动', body: bodies[id] || '', time_place: '正常地点'}};
    },
  };
  // 将真实的筛选、黑名单匹配函数与 checkCourses 放进同一沙箱执行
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

  assert.deepEqual(signedUp, [203]);
  assert.deepEqual(JSON.parse(store.bit_sc_signup_list), []);
  assert.deepEqual(JSON.parse(store.bit_sc_cache), {'1': {'1': 206, '2': 205}});
  assert.deepEqual(infoUrls, [
    'https://qcbldekt.bit.edu.cn/api/course/info/204',
    'https://qcbldekt.bit.edu.cn/api/course/info/202',
    'https://qcbldekt.bit.edu.cn/api/course/info/203',
  ]);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /正常活动/);
  assert.doesNotMatch(notices[0], /研讨会|活动奖励|未审核/);
});

test('scheduled signup re-checks ID, title, and body blacklists before submitting queued tasks', async () => {
  const scheduled = fs.readFileSync(path.join(__dirname, '../dekt_signup.js'), 'utf8');
  const writes = [];
  const removedNotices = [];
  const store = {
    bit_sc_blacklist: '206',
    bit_sc_blacklist_keywords: '加分统计',
    bit_sc_blacklist_body_keywords: '巴林特',
    bit_sc_blacklist_place_keywords: '中关村',
  };
  const CONFIG = {
    blacklistKey: 'bit_sc_blacklist',
    blacklistKeywordsKey: 'bit_sc_blacklist_keywords',
    blacklistBodyKeywordsKey: 'bit_sc_blacklist_body_keywords',
    blacklistPlaceKeywordsKey: 'bit_sc_blacklist_place_keywords',
  };
  const scope = {
    CONFIG,
    console: {log() {}},
    log() {},
    $: {getdata: (k) => store[k], msg: (...a) => removedNotices.push(a.join(' '))},
    async httpGet(url) {
      if (url.endsWith('/209')) return {code: 200, data: {id: 209, title: '正常讲座', body: '普通内容', time_place: '正常地点'}};
      if (url.endsWith('/207')) return {code: 200, data: {id: 207, title: '工数期中模考_监考&改卷人员活动加分统计', body: '普通内容'}};
      assert.ok(url.endsWith('/api/course/info/208') || url.endsWith('/api/course/info/210'));
      if (url.endsWith('/210')) {
        return {code: 200, data: {id: 210, title: '百家大讲堂', body: '<p>前沿讲座</p>', activity_address: '中关村校区研教楼101'}};
      }
      return {code: 200, data: {id: 208, title: '团体辅导', body: '<p>采用巴林特小组方式</p>'}};
    },
    async httpPost(options) {
      writes.push(JSON.parse(options.body));
      return {code: 200};
    },
  };
  const a = scheduled.indexOf('function signupIdBlocked');
  const b = scheduled.indexOf('// 接口只读；确认不到状态时不提交报名。', a);
  const c = scheduled.indexOf('async function autoSignup');
  const d = scheduled.indexOf('function httpGet', c);
  assert.ok(a >= 0 && b > a && c >= 0 && d > c);
  vm.runInNewContext(
    scheduled.slice(a, b) + '\n' + scheduled.slice(c, d) + '\nthis.shouldSkip = shouldSkipBlacklistedSignup;',
    scope,
  );
  assert.equal(await scope.shouldSkip(206, '任意标题', {}), 'ID黑名单');
  assert.equal(await scope.shouldSkip(207, '工数期中模考_监考&改卷人员活动加分统计', {}), '标题黑名单[加分统计]');
  assert.equal(await scope.shouldSkip(208, '团体辅导 | 助人者的自我关怀小组', {}), '正文黑名单[巴林特]');
  assert.equal(await scope.shouldSkip(210, '百家大讲堂', {}), '地点黑名单[中关村]');
  assert.equal(await scope.shouldSkip(209, '正常讲座', {}), null);
  assert.deepEqual(writes, []);
});

test('BoxJS, task.json, and QX header URLs point to existing repo files (no 404: Not Found)', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const repoUrlPattern = /https:\/\/(?:raw\.githubusercontent\.com|github\.com)\/Bigzhangbig\/(?:bit-dekt-quanx|bit-quanx)\/(?:raw\/refs\/heads\/)?main\/([^\s",;)\\]+)/g;
  const checkText = (text, origin) => {
    let decoded = text;
    try { decoded = decodeURIComponent(text); } catch (_) {}
    for (const match of decoded.matchAll(repoUrlPattern)) {
      const relPath = match[1];
      assert.ok(
        fs.existsSync(path.join(repoRoot, relPath)) && fs.statSync(path.join(repoRoot, relPath)).isFile(),
        `${origin} points to missing repo file: ${relPath} (QX would execute "404: Not Found" and throw SyntaxError: Unexpected token ':')`,
      );
    }
  };
  const walkStrings = (value, origin) => {
    if (typeof value === 'string') return checkText(value, origin);
    if (Array.isArray(value)) return value.forEach((item, i) => walkStrings(item, `${origin}[${i}]`));
    if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walkStrings(v, `${origin}.${k}`);
    }
  };

  walkStrings(JSON.parse(fs.readFileSync(path.join(repoRoot, 'boxjs.json'), 'utf8')), 'boxjs.json');
  walkStrings(JSON.parse(fs.readFileSync(path.join(repoRoot, 'task.json'), 'utf8')), 'task.json');

  for (const file of fs.readdirSync(path.join(repoRoot, 'scripts'))) {
    if (!file.endsWith('.js')) continue;
    const source = fs.readFileSync(path.join(repoRoot, 'scripts', file), 'utf8');
    checkText(source.slice(0, source.indexOf('*/') + 2), `scripts/${file} header`);
  }
});

const FIXED_NOW = new Date('2026-12-15T12:00:00+08:00').getTime();

function createFakeDate(nowMs) {
  return class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [nowMs]));
    }
    static now() { return nowMs; }
  };
}

function loadMonitorScope(extraScope = {}) {
  const fnStart = monitor.indexOf('function readSignupQueue');
  const fnEnd = monitor.indexOf('function parseDurationMinutes', fnStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart);
  const scope = {Date: createFakeDate(FIXED_NOW), ...extraScope};
  vm.runInNewContext(
    monitor.slice(fnStart, fnEnd) + '\nthis.isRecentlyStartedSignup = isRecentlyStartedSignup;',
    scope,
  );
  return scope;
}

async function runMonitorCheckCourses({signupResult, store = {}, ongoing = [], upcoming = [], nowMs = FIXED_NOW} = {}) {
  const fullStore = {bit_sc_token: 'fixture', bit_sc_signup_list: '[]', ...store};
  const notices = [];
  const signedUp = [];
  const logs = [];
  const CONFIG = {
    tokenKey: 'bit_sc_token', cacheKey: 'bit_sc_cache', debugKey: 'bit_sc_debug',
    pickupKey: 'bit_sc_pickup_mode', notifyNoUpdateKey: 'bit_sc_notify_no_update',
    delayKey: 'bit_sc_random_delay', signupListKey: 'bit_sc_signup_list',
    filterCollegeKey: 'bit_sc_filter_college', filterGradeKey: 'bit_sc_filter_grade',
    filterTypeKey: 'bit_sc_filter_type', filterAutoBlacklistCategoriesKey: 'bit_sc_auto_blacklist_categories',
    blacklistKey: 'bit_sc_blacklist', blacklistKeywordsKey: 'bit_sc_blacklist_keywords',
    blacklistBodyKeywordsKey: 'bit_sc_blacklist_body_keywords',
    blacklistPlaceKeywordsKey: 'bit_sc_blacklist_place_keywords',
    categories: [{id: 1, name: '理想信念'}], statusMap: {1: '未开始', 2: '进行中'},
    requestTimeoutMs: 50,
  };
  const scope = {
    CONFIG,
    Date: createFakeDate(nowMs),
    console: {log: (...a) => logs.push(a.join(' ')), error() {}},
    setTimeout: (fn) => { fn(); return 0; },
    $: {
      getdata: (key) => fullStore[key],
      setdata: (val, key) => { fullStore[key] = val; },
      msg: (...args) => notices.push(args.join(' ')),
      done() {},
    },
    getWechatJumpLink: async () => 'weixin://',
    getUserIdFromApi: async () => '123',
    checkSignupList: async () => {},
    autoSignup: async (id) => { signedUp.push(id); return signupResult || {success: true, message: '报名成功'}; },
    getDurationIfTime: () => null,
    addToBlacklist: () => '',
    finishOnce() {},
    async httpGet(url) {
      if (url.includes('/api/course/list?')) {
        const status = Number(new URL(url).searchParams.get('sign_status'));
        return {code: 200, data: {items: status === 1 ? upcoming : ongoing}};
      }
      const detailId = Number(url.split('/').pop());
      const detailRow = [...ongoing, ...upcoming].find(c => c.id === detailId);
      return {code: 200, data: {id: detailId, title: detailRow?.title || '夹具活动', body: detailRow?.body || ''}};
    },
  };
  const fnStart = monitor.indexOf('function readSignupQueue');
  const fnEnd = monitor.indexOf('function parseDurationMinutes', fnStart);
  const mainStart = monitor.indexOf('async function checkCourses');
  const mainEnd = monitor.indexOf('// 接口只读；确认不到状态时不提交报名。', mainStart);
  vm.runInNewContext(
    monitor.slice(fnStart, fnEnd) + '\n' + monitor.slice(mainStart, mainEnd) + '\nthis.checkCourses = checkCourses;',
    scope,
  );
  await scope.checkCourses();
  return {store: fullStore, notices, signedUp, logs};
}

test('isRecentlyStartedSignup accepts only courses whose signup opened within 24 hours', () => {
  const {isRecentlyStartedSignup} = loadMonitorScope();
  assert.equal(isRecentlyStartedSignup({sign_start_time: '2026-12-15 11:30'}, FIXED_NOW), true);
  assert.equal(isRecentlyStartedSignup({sign_start_time: '2026-12-14 12:00:00'}, FIXED_NOW), true);
  assert.equal(isRecentlyStartedSignup({sign_start_time: '2026-12-14 11:59'}, FIXED_NOW), false);
  assert.equal(isRecentlyStartedSignup({sign_start_time: '2026-10-20 12:00'}, FIXED_NOW), false);
  assert.equal(isRecentlyStartedSignup({sign_start_time: '2026-12-15 14:00'}, FIXED_NOW), false);
  assert.equal(isRecentlyStartedSignup({sign_start_time: 'not-a-date'}, FIXED_NOW), false);
  assert.equal(isRecentlyStartedSignup({}, FIXED_NOW), false);
});

test('with pickup disabled, monitor never auto-signs ongoing courses (including newly opened ones)', async () => {
  const fresh = {id: 3010, title: '刚开放报名', sign_start_time: '2026-12-15 11:00', college: '[]', grade: '[]', student_type: '[]'};
  const dayOld = {id: 3011, title: '昨天已开放', sign_start_time: '2026-12-14 10:00', college: '[]', grade: '[]', student_type: '[]'};
  const longRunning = {id: 2182, title: '红色传承·烽火宣行', sign_start_time: '2026-10-20 12:00', college: '[]', grade: '[]', student_type: '[]'};

  // 首次运行（无缓存）：不自动报名存量活动，但要建立缓存并通知
  const firstRun = await runMonitorCheckCourses({ongoing: [fresh]});
  assert.deepEqual(firstRun.signedUp, []);
  assert.deepEqual(JSON.parse(firstRun.store.bit_sc_cache), {'1': {'1': 0, '2': 3010}});
  assert.match(firstRun.notices.join('\n'), /刚开放报名/);

  // 已有缓存 + 关闭捡漏（缺省或 false）：即使是 24h 内新开放的活动也绝不自动报名，仅通知并推进缓存
  for (const mode of [undefined, 'false']) {
    const store = {bit_sc_cache: '{"1": 3000}'};
    if (mode !== undefined) store.bit_sc_pickup_mode = mode;
    const normal = await runMonitorCheckCourses({
      store,
      ongoing: [fresh, dayOld, {...longRunning, id: 3012}],
    });
    assert.deepEqual(normal.signedUp, []);
    assert.ok(!normal.logs.some(l => l.includes('尝试自动报名(新发布活动)')));
    assert.match(normal.notices.join('\n'), /刚开放报名/);
    assert.match(normal.notices.join('\n'), /昨天已开放/);
    assert.match(normal.notices.join('\n'), /红色传承/);
    assert.match(normal.notices.join('\n'), /未开启捡漏模式，跳过自动报名/);
    assert.deepEqual(JSON.parse(normal.store.bit_sc_cache), {'1': {'1': 3000, '2': 3012}});
  }

  // 缓存停在 2100 时遇到长期活动 2182：不自动报名，但仍推进缓存
  const staleCache = await runMonitorCheckCourses({
    store: {bit_sc_cache: '{"1": 2100}'},
    ongoing: [longRunning],
  });
  assert.deepEqual(staleCache.signedUp, []);
  assert.match(staleCache.notices.join('\n'), /红色传承/);
  assert.deepEqual(JSON.parse(staleCache.store.bit_sc_cache), {'1': {'1': 2100, '2': 2182}});

  // 已有缓存 + 开启捡漏：24h 内新开放活动按新发布活动自动报名
  const freshPickup = await runMonitorCheckCourses({
    store: {bit_sc_cache: '{"1": 3000}', bit_sc_pickup_mode: 'true'},
    ongoing: [fresh],
  });
  assert.deepEqual(freshPickup.signedUp, [3010]);
  assert.ok(freshPickup.logs.some(l => l.includes('尝试自动报名(新发布活动)')));

  // 已有缓存 + 开启捡漏：进行中有名额的老活动仍按捡漏自动报名
  const pickup = await runMonitorCheckCourses({
    store: {bit_sc_cache: '{"1": 3000}', bit_sc_pickup_mode: 'true'},
    ongoing: [{...longRunning, surplus: 2}],
  });
  assert.deepEqual(pickup.signedUp, [2182]);
  assert.ok(pickup.logs.some(l => l.includes('尝试自动报名(捡漏模式)')));
  assert.match(pickup.logs.join('\n'), /ID:2182.*自动报名成功/);
  for (const [signupResult, expected] of [
    [{skipped: true, alreadyEnrolled: true, message: '已报名'}, '跳过报名：已报名'],
    [{businessRejected: true, message: '名额已满'}, '报名被拒绝：名额已满'],
    [{networkError: true, message: '请求超时'}, '报名结果待核实：请求超时'],
    [{skipped: true, message: '无法确认个人报名状态'}, '跳过报名：无法确认个人报名状态'],
  ]) {
    const run = await runMonitorCheckCourses({
      store: {bit_sc_cache: '{"1": 3000}', bit_sc_pickup_mode: 'true'},
      ongoing: [{...longRunning, surplus: 2}], signupResult,
    });
    assert.equal(run.logs.filter(line => line.includes('[ID:2182] ' + expected)).length, 1);
  }
});

test('ID-blacklisted courses still advance and persist cache even without update notifications', async () => {
  const result = await runMonitorCheckCourses({
    store: {bit_sc_cache: '{"1": 3000}', bit_sc_blacklist: '3010'},
    upcoming: [{id: 3010, title: '已拉黑活动', sign_start_time: '2026-12-16 10:00'}],
  });
  assert.deepEqual(result.signedUp, []);
  assert.deepEqual(result.notices, []);
  assert.deepEqual(JSON.parse(result.store.bit_sc_cache), {'1': {'1': 3010, '2': 3000}});
});
