const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../dekt_signin.js'), 'utf8');

test('signin script makes zero network requests while disabled, even with auto-sign enabled', async () => {
  const requests = [];
  const logs = [];
  const prefs = {
    bit_sc_token: ['fixture', 'credential'].join('-'),
    bit_sc_auto_sign_all: 'true',
    bit_sc_runtime_sign_ids: '2995',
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
        return {statusCode: 200, body: JSON.stringify({code: 200, data: {items: []}})};
      },
    },
    $notify() {},
    $done() { doneCalled = true; resolveDone(); },
  };
  vm.runInNewContext(source, sandbox);
  await Promise.race([
    donePromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('script did not finish')), 1000)),
  ]);

  assert.equal(doneCalled, true);
  assert.deepEqual(requests, []);
  assert.ok(logs.some(line => line.includes('签到/签退功能已暂时禁用')), logs.join('\n'));
});
