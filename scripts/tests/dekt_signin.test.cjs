const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../dekt_signin.js'), 'utf8');

async function run(windows, ids = '2995', script = source) {
  const requests = [];
  const logs = [];
  const prefs = {
    bit_sc_token: ['fixture', 'credential'].join('-'),
    bit_sc_auto_sign_all: 'false',
    bit_sc_runtime_sign_ids: ids,
  };
  let doneCalled = false;
  let resolveDone;
  const donePromise = new Promise(resolve => { resolveDone = resolve; });

  const sandbox = {
    console: {log: (...args) => logs.push(args.join(' ')), error: (...args) => logs.push(args.join(' '))},
    setTimeout,
    clearTimeout,
    $prefs: {
      valueForKey: key => prefs[key] ?? '',
      setValueForKey: () => true,
    },
    $task: {
      fetch: async opts => {
        requests.push({method: opts.method, url: opts.url});
        return {statusCode: 200, body: JSON.stringify({code: 200, data: {items: [], completion_type: 'time', title: 'fixture',
          sign_in_address: [{latitude: 30, longitude: 110, address: 'fixture'}], ...windows}})};
      },
    },
    $notify() {},
    $done() { doneCalled = true; resolveDone(); },
  };
  vm.runInNewContext(script, sandbox);
  await Promise.race([
    donePromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('script did not finish')), 1000)),
  ]);

  assert.equal(doneCalled, true);
  return {requests, logs};
}

const start = '2020-01-01 00:00:00';
const end = '2099-01-01 00:00:00';
const enter = {sign_in_start_time: start, sign_in_end_time: end};
const leave = {sign_out_start_time: start, sign_out_end_time: end};

for (const [name, windows, ids, action] of [
  ['签到', enter, '2995', '签到'],
  ['签退', leave, '2995', '签退'],
  ['窗口重叠只签到一次', {...enter, ...leave}, '2995', '签到'],
  ['窗口外', {}, '2995', null],
  ['无指定 ID 且未开启全部', enter, '', null],
]) {
  test(name, async () => {
    const {requests, logs} = await run(windows, ids);
    assert.equal(requests.filter(r => r.method === 'POST').length, action ? 1 : 0, logs.join('\n'));
    if (action) assert.ok(logs.some(line => line.includes('开始执行' + action)));
  });
}

test('关闭总开关时不联网', async () => {
  const {requests, logs} = await run(enter, '2995', source.replace('enableSignIn: true', 'enableSignIn: false'));
  assert.deepEqual(requests, []);
  assert.ok(logs.some(line => line.includes('已暂时禁用')));
});
