'use strict';

// Run the shipped UIAction as a script, with no Node globals or real QX installation.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = file => readFileSync(path.join(__dirname, '../..', file), 'utf8');
const script = new vm.Script(read('scripts/card_sso.js'), { filename: 'card_sso.js' });
const entry = 'https://dkykt.info.bit.edu.cn/home/openHomePageByCas';

function tap({ notification = 'available', ...extra } = {}) {
  const notices = [];
  const results = [];
  const accessed = [];
  const sandbox = { $done: result => results.push(result), ...extra };
  if (notification !== 'missing') {
    sandbox.$notify = (...args) => {
      if (notification === 'throws') throw new Error('private-error-marker');
      notices.push(args);
    };
  }
  // Deliberately no HTTP client, prefs, server tag, cookies, timers or console.
  for (const key of ['$task', '$prefs', '$configuration', '$environment', 'fetch',
    'XMLHttpRequest', 'console', 'require', 'setTimeout', 'localStorage', 'WebSocket']) {
    Object.defineProperty(sandbox, key, {
      get() {
        accessed.push(key);
        throw new Error('unexpected API');
      },
    });
  }
  script.runInNewContext(sandbox, {
    timeout: 1000, contextCodeGeneration: { strings: false, wasm: false },
  });
  assert.deepEqual(accessed, []);
  assert.equal(results.length, 1);
  // Serialize cross-realm plain objects the same way the host observes them.
  return JSON.parse(JSON.stringify({ notices, result: results[0] }));
}

test('manual action offers only the fixed HTTPS service entry, never a CAS callback', () => {
  const { notices, result } = tap();
  assert.equal(notices.length, 1);
  assert.equal(notices[0][0], '校园卡 SSO');
  assert.deepEqual(notices[0][3], { 'open-url': entry });
  assert.deepEqual(Object.keys(result).sort(), ['htmlMessage', 'message', 'title']);
  assert.equal(result.title, '校园卡 SSO');
  assert.deepEqual(result.message.match(/https?:\/\/\S+/g), [entry]);
  assert.match(result.message, /浏览器/);
  assert.match(result.message, /不会同步给 QX/);
  assert.deepEqual([...result.htmlMessage.matchAll(/href="([^"]+)"/g)].map(match => match[1]), [entry]);
  assert.match(result.htmlMessage, /<a href="[^"]+">打开校园卡<\/a>/);
  assert.match(result.htmlMessage, /不会同步给 QX/);
  assert.doesNotMatch(JSON.stringify({ notices, result }), /已登录|认证成功|已同步|已连接/);
});

for (const notification of ['missing', 'throws']) {
  test('no notification (' + notification + ') still yields a private, visible handoff', () => {
    const { notices, result } = tap({ notification });
    assert.equal(notices.length, 0);
    assert.ok(result.message.includes(entry));
    assert.ok(result.htmlMessage.includes(`<a href="${entry}">打开校园卡</a>`));
    assert.doesNotMatch(JSON.stringify(result), /private-error-marker|轻点通知/);
  });
}

for (const key of ['$request', '$response']) {
  test('cannot process ' + key + ' as a rewrite', () => {
    const value = new Proxy({}, { get() { assert.fail('inspected intercepted data'); } });
    assert.deepEqual(tap({ [key]: value }), { notices: [], result: {} });
  });
}

test('existing automatic tasks, BoxJS and rewrites do not run this helper', () => {
  for (const file of ['task.json', 'boxjs.json', 'card_rewrite.snippet', 'dekt_rewrite.snippet']) {
    assert.doesNotMatch(read(file), /card_sso\.js/i);
  }
  const config = 'event-interaction card_sso.js, tag=校园卡 SSO, enabled=true';
  const readme = read('README.md');
  assert.ok(readme.split('\n').includes(config));
  assert.ok(read('scripts/card_sso.js').split('\n').includes(` * ${config}`));
  assert.match(readme, /策略组页面[^\n]*长按[^\n]*策略/);
});
