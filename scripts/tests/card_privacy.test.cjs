'use strict';

// Run the files as shipped. All preferences, files and HTTP responses are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const read = name => fs.readFileSync(path.join(__dirname, '../..', name), 'utf8');
const activityUrl = 'https://qcbldekt.bit.edu.cn/api/user/info';
const socialUrl = 'https://xsshsj.bit.edu.cn/home';
const cardUrl = 'https://dkykt.info.bit.edu.cn/selftrade/queryCardSelfTradeList';
const card = { jsessionid: 'card-private-session', openid: 'card-private-id', idserial: 'card-private-number' };
const prefs = () => ({
  gist: JSON.stringify({ token: 'fixture' }),
  bit_sc_gist_id: 'mock-gist',
  bit_card_jsessionid: card.jsessionid,
  bit_card_openid: card.openid,
  bit_card_gist_filename: 'private-card.json',
  bit_card_pending_payload: JSON.stringify({ current: card }),
});
const request = {
  url: cardUrl + '?openid=card-private-new&idserial=card-private-number',
  headers: { Cookie: 'JSESSIONID=card-private-new-session', Authorization: 'card-private-auth', Referer: cardUrl },
};

async function run(script, vars, store = prefs()) {
  const requests = [], reads = [], writes = [], log = [], results = [];
  const scope = {
    URL, ...vars,
    console: { log: (...args) => log.push(args), error: (...args) => log.push(args) },
    $prefs: {
      valueForKey(key) { reads.push(key); return store[key]; },
      setValueForKey(value, key) { writes.push(key); store[key] = value; return true; },
    },
    $task: { async fetch(req) {
      requests.push(req);
      if (req.url.startsWith('https://api.github.com/gists/')) {
        return { statusCode: 200, body: JSON.stringify({ files: {
          'private-card.json': { content: JSON.stringify(card) },
        } }) };
      }
      return { statusCode: 200, body: '<span id="hidebalanceid">30元</span>' };
    } },
    $notify: (...args) => log.push(args),
    $done: result => results.push(result),
  };
  vm.runInNewContext(read('scripts/' + script), scope, { timeout: 1000, filename: script });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(results.length, 1, JSON.stringify(log));
  return { requests, reads, writes, log, store, result: results[0] };
}

test('card rewrite stores only the local balance credentials, never reads or queues a Gist upload', async () => {
  const { requests, reads, writes, log, store } = await run('card_cookie.js', { $request: request });
  assert.deepEqual(requests, []);
  assert.deepEqual(reads, []);
  assert.deepEqual(writes.sort(), ['bit_card_jsessionid', 'bit_card_openid']);
  assert.equal(store.bit_card_jsessionid, 'card-private-new-session');
  assert.equal(store.bit_card_openid, 'card-private-new');
  assert.doesNotMatch(JSON.stringify(log), /card-private/);
});

test('legacy task/response, the manual SSO entry and unrelated hosts leave pending data untouched', async () => {
  for (const vars of [{}, { $response: {} }, { $request: request, $response: {} },
    { $request: { ...request, url: 'https://dkykt.info.bit.edu.cn/home/openHomePageByCas' } },
    { $request: { ...request, url: cardUrl.replace('edu.cn', 'edu.cn.example') } }]) {
    const { requests, reads, writes, store } = await run('card_cookie.js', vars);
    assert.deepEqual([requests, reads, writes], [[], [], []]);
    assert.deepEqual(store, prefs());
  }
});

test('balance only reads legacy Gist on a local miss; never sends card data back', async () => {
  for (const local of [true, false]) {
    const store = prefs();
    if (!local) delete store.bit_card_jsessionid;
    const { requests } = await run('card_balance.js', {}, store);
    assert.equal(requests.length, local ? 1 : 2);
    if (!local) {
      assert.equal(requests[0].method, 'GET');
      assert.equal(requests[0].url, 'https://api.github.com/gists/mock-gist');
      assert.doesNotMatch(JSON.stringify(requests[0]), /card-private/);
    }
    const last = requests.at(-1);
    assert.equal(last.url, 'https://dkykt.info.bit.edu.cn/home/openHomePage');
    assert.match(last.headers.Cookie, /card-private-session/);
  }
});

test('misrouted campus requests cannot become DEKT or social uploads', async () => {
  for (const url of [cardUrl, cardUrl + '?next=' + socialUrl, activityUrl.replace('edu.cn', 'edu.cn.example')]) {
    const { requests, reads, writes } = await run('dekt_cookie.js', { $request: { ...request, url } });
    assert.deepEqual([requests, reads, writes], [[], [], []]);
  }
});

for (const [label, url, headers] of [
  ['DEKT', activityUrl, { Authorization: 'Bearer 123|fixture', Referer: activityUrl }],
  ['social', socialUrl, { Cookie: 'JSESSIONID=fixture-social' }],
]) {
  test(label + ': preserve default and custom sync, protect legacy card filenames', async () => {
    for (const filename of [undefined, 'custom-二课.json', 'private-card.json', 'bit_card_cookies.json']) {
      const store = { ...prefs(), bit_sc_gist_filename: filename };
      const { requests } = await run('dekt_cookie.js', { $request: { url, headers } }, store);
      if (filename === 'private-card.json' || filename === 'bit_card_cookies.json') {
        assert.deepEqual(requests, []);
        continue;
      }
      assert.deepEqual(requests.map(r => r.method), ['GET', 'PATCH']);
      const { files } = JSON.parse(requests[1].body);
      const target = filename || 'bit_cookies.json';
      assert.deepEqual(Object.keys(files), [target]);
      const content = JSON.parse(files[target].content);
      if (label === 'DEKT') assert.equal(content.token, headers.Authorization);
      else assert.equal(content.social_jsessionid, 'fixture-social');
      assert.doesNotMatch(JSON.stringify(requests), /card-private|bit_card_/);
    }
  });
}

test('local probe with legacy Gist config only queries campus and saves the result locally', async () => {
  const requests = [], files = {};
  const modules = {
    './local_env_path': { resolveEnvFile: () => '/fixture/.env' },
    path, zlib: {},
    fs: {
      existsSync: () => true,
      readFileSync: () => 'bit_card_idserial=123\nbit_sc_gist_id=mock-gist\nbit_sc_github_token=fixture',
      writeFileSync: (file, data) => { files[file] = data; },
    },
    https: { request(opts, cb) {
      requests.push([opts.hostname, opts.method]);
      const req = new EventEmitter();
      req.end = () => {
        const res = Object.assign(new EventEmitter(), {
          statusCode: 200, headers: { 'set-cookie': 'JSESSIONID=card-private-session' }, setEncoding() {},
        });
        cb(res);
        res.emit('data', '<input id="openid" value="card-private-id"><span id="hidebalanceid">30元</span>');
        res.emit('end');
      };
      return req;
    } },
  };
  const exit = [];
  vm.runInNewContext(read('scripts/local_card_probe.js'), {
    URL, Buffer, __dirname: '/fixture', console: { log() {}, warn() {}, error() {} },
    process: { exit: code => exit.push(code) },
    require: name => { assert.ok(Object.hasOwn(modules, name)); return modules[name]; },
  }, { timeout: 1000 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(exit, []);
  assert.deepEqual(requests, Array(2).fill(['dkykt.info.bit.edu.cn', 'GET']));
  assert.match(files['/fixture/.env'], /bit_card_last_balance=30/);
});

test('subscription separates card rewrite, local secrets and DEKT backup', () => {
  const config = JSON.parse(read('boxjs.json'));
  const uri = decodeURIComponent(config.onInstall.install.QuanX);
  const rules = JSON.parse(uri.split('remote-resource=')[1]).rewrite_remote;
  assert.equal(rules.length, 1);
  assert.match(rules[0], /\/dekt_rewrite\.snippet$/);
  assert.doesNotMatch(JSON.stringify(config), /bit_card_(?!min_balance|debug)|card_cookie\.js/);
  assert.doesNotMatch(read('task.json'), /card_cookie\.js/);
  assert.match(read('card_rewrite.snippet'), /script-request-header card_cookie\.js$/m);
  assert.doesNotMatch(read('card_rewrite.snippet'), /https?:\/\/\S+\/card_cookie\.js/);
});

test('BoxJS does not re-export card secrets from stale subscriptions, sessions, backups or direct queries', async () => {
  const app = { id: 'bit_common', keys: ['bit_card_jsessionid', 'bit_sc_token'],
    settings: [{ id: 'bit_card_openid', val: card.openid }, { id: 'bit_card_min_balance', val: '20' }] };
  const store = {
    ...prefs(), bit_sc_token: 'x', bit_card_min_balance: '12',
    chavy_boxjs_userCfgs: JSON.stringify({ appsubs: [{ url: 'fixture' }] }),
    chavy_boxjs_app_subCaches: JSON.stringify({ fixture: { apps: [app] } }),
    chavy_boxjs_sessions: JSON.stringify([
      { datas: [{ key: 'bit_card_openid', val: card.openid }] },
      { datas: { key: 'bit_card_openid', val: card.openid } },
      { datas: JSON.stringify({ bit_card_openid: card.openid }) },
    ]),
    'chavy_boxjs_userCfgs.gist_cache_key': ['bit_card_pending_payload'],
    legacy: JSON.stringify({ bit_card_jsessionid: card.jsessionid, bit_sc_token: 'x' }),
  };
  const query = async (route, body) => {
    const $request = { url: 'http://boxjs.com' + route, headers: { referer: 'http://boxjs.com/' }, method: body ? 'POST' : 'GET', body };
    const { result, reads, requests } = await run('chavy.box.js', { $request }, store);
    assert.deepEqual(requests, []);
    assert.doesNotMatch(reads.join(), /bit_card_(?:openid|jsessionid|pending_payload)/);
    assert.doesNotMatch(result.body, /card-private/);
    return JSON.parse(result.body);
  };
  const box = await query('/query/boxdata');
  assert.equal(box.datas.bit_sc_token, 'x');
  assert.equal(box.datas.bit_card_min_balance, undefined);
  const ui = await query('/api/save', JSON.stringify({ key: 'bit_card_min_balance', val: '22' }));
  assert.equal(ui.datas.bit_card_min_balance, '22');
  assert.doesNotMatch(await query('/query/data/chavy_boxjs_sessions').then(r => r.val), /card-private/);
  assert.equal((await query('/query/data/bit_card_jsessionid')).val, null);
  assert.equal((await query('/query/baks/legacy')).bit_sc_token, 'x');
  await query('/api/saveGlobalBak', JSON.stringify({ id: 'new-save' }));
  assert.doesNotMatch(store['new-save'], /card-private|bit_card_/);
  assert.match(store['new-save'], /x/);
  assert.equal(store.bit_card_jsessionid, card.jsessionid);
  assert.match(store.legacy, /card-private/);
});
