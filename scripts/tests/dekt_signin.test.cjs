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

// ====== 计数闸门：已签到/已签退人数为 0 时禁止提交 ======
test('签到：已签到人数为 0 时禁止签到，不发起 POST', async () => {
  const {requests, logs} = await run({...enter, sign_in_count: 0}, '2995');
  assert.equal(requests.filter(r => r.method === 'POST').length, 0, logs.join('\n'));
  assert.ok(logs.some(line => line.includes('已跳过签到')), logs.join('\n'));
  assert.ok(logs.some(line => line.includes('sign_in_count=0')), logs.join('\n'));
});

test('签到：已签到人数大于 0 时允许签到', async () => {
  const {requests, logs} = await run({...enter, sign_in_count: 12}, '2995');
  assert.equal(requests.filter(r => r.method === 'POST').length, 1, logs.join('\n'));
  assert.ok(logs.some(line => line.includes('开始执行签到')));
});

test('签退：已签退人数为 0 时禁止签退，不发起 POST', async () => {
  const {requests, logs} = await run({...leave, sign_out_count: 0}, '2995');
  assert.equal(requests.filter(r => r.method === 'POST').length, 0, logs.join('\n'));
  assert.ok(logs.some(line => line.includes('已跳过签退')), logs.join('\n'));
  assert.ok(logs.some(line => line.includes('sign_out_count=0')), logs.join('\n'));
});

test('签退：已签退人数大于 0 时允许签退', async () => {
  const {requests, logs} = await run({...leave, sign_out_count: 47}, '2995');
  assert.equal(requests.filter(r => r.method === 'POST').length, 1, logs.join('\n'));
  assert.ok(logs.some(line => line.includes('开始执行签退')));
});

test('计数为字符串 "0" 时同样禁止', async () => {
  const {requests, logs} = await run({...enter, sign_in_count: '0'}, '2995');
  assert.equal(requests.filter(r => r.method === 'POST').length, 0, logs.join('\n'));
  assert.ok(logs.some(line => line.includes('已跳过签到')), logs.join('\n'));
});

test('计数字段缺失时不拦截（不误伤）', async () => {
  const {requests, logs} = await run(enter, '2995');
  assert.equal(requests.filter(r => r.method === 'POST').length, 1, logs.join('\n'));
});
