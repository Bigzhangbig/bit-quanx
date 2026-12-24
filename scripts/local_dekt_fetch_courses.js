/*
 * 脚本名称：本地只读拉取-第二课堂活动样本
 * 用途：按栏目/状态分页拉取活动列表，去重后保存为本地 JSON，供时间地点解析分析与回归验证。
 * 用法：node scripts/local_dekt_fetch_courses.js [--target=1000] [--limit=100] [--out=/tmp/dekt_courses_1000.json]
 * 注意：只读接口；凭证取自 local 环境配置，不会打印或写入样本文件。
 */
const fs = require('fs');
const https = require('https');
const { resolveEnvFile } = require('./local_env_path');

function parseArgs(argv) {
  const out = {
    target: 1000,
    limit: 100,
    out: '/tmp/dekt_courses_1000.json',
    statuses: [1, 2, 3],
    cats: [1, 2, 3, 4, 5, 6],
    delayMs: 120,
  };
  for (const a of argv) {
    const m = a.match(/^--([^=]+)=(.*)$/);
    if (!m) continue;
    const k = m[1];
    const v = m[2];
    if (k === 'target' || k === 'limit' || k === 'delayMs') {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out[k] = Math.floor(n);
    } else if (k === 'out') {
      out.out = v;
    } else if (k === 'statuses' || k === 'cats') {
      out[k] = v.split(',').map(x => Number(x.trim())).filter(Number.isInteger);
    }
  }
  return out;
}

function readToken() {
  const file = resolveEnvFile();
  if (!fs.existsSync(file)) return '';
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  let token = '';
  for (const lineRaw of lines) {
    const line = lineRaw.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    if (key !== 'bit_sc_token' && key !== 'dekt_token') continue;
    token = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    if (token) break;
  }
  if (!token) return '';
  return /^Bearer\s+/i.test(token) ? token : `Bearer ${token}`;
}

function httpGet(url, headers, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: 'GET',
        headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }
    );
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

async function getPage(url, headers) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await httpGet(url, headers);
      if (r.status !== 200) {
        lastErr = new Error(`HTTP ${r.status}`);
        continue;
      }
      const obj = JSON.parse(r.body);
      if (obj && Number(obj.code) === 200 && obj.data && Array.isArray(obj.data.items)) {
        return obj.data;
      }
      if (obj && (Number(obj.code) === 401 || String(obj.message || '').includes('Unauthenticated'))) {
        throw new Error('TOKEN_EXPIRED');
      }
      lastErr = new Error(`code=${obj && obj.code} message=${obj && (obj.message || obj.msg)}`);
    } catch (e) {
      if (e.message === 'TOKEN_EXPIRED') throw e;
      lastErr = e;
    }
    await new Promise(r => setTimeout(r, 300 * attempt));
  }
  throw lastErr || new Error('request failed');
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const token = readToken();
  if (!token) {
    console.error('❌ 未找到 bit_sc_token，请先同步凭证');
    process.exitCode = 1;
    return;
  }
  const headers = {
    Authorization: token,
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json;charset=utf-8',
  };

  const seen = new Set();
  const items = [];
  const stats = { requests: 0, pages: 0, errors: [], totals: {} };
  const target = opts.target;

  outer:
  for (const status of opts.statuses) {
    for (const cat of opts.cats) {
      const key = `s${status}_c${cat}`;
      const limit = opts.limit;
      let total = Infinity;
      for (let page = 1; page <= 30; page++) {
        if (items.length >= target) break outer;
        const url = `https://qcbldekt.bit.edu.cn/api/course/list?page=${page}&limit=${limit}` +
          `&sign_status=${status}&transcript_index_id=${cat}&transcript_index_type_id=0`;
        try {
          const data = await getPage(url, headers);
          stats.requests += 1;
          stats.pages += 1;
          if (Number.isFinite(Number(data.total))) total = Number(data.total);
          const rows = data.items || [];
          let added = 0;
          for (const row of rows) {
            const id = row && (row.course_id != null ? row.course_id : row.id);
            if (id == null) continue;
            const k = String(id);
            if (seen.has(k)) continue;
            seen.add(k);
            items.push(Object.assign({ _list_status: status, _list_cat: cat }, row));
            added += 1;
            if (items.length >= target) break;
          }
          stats.totals[key] = { total, fetchedPage: page, pageRows: rows.length, added };
          console.log(`[fetch] ${key} page=${page} rows=${rows.length} +${added} total=${items.length}/${target}`);
          if (!rows.length || rows.length < limit || page >= Math.ceil(total / limit)) break;
          if (added === 0 && rows.length > 0) break;
        } catch (e) {
          stats.errors.push(`${key} p${page}: ${e.message}`);
          console.log(`[fetch] ${key} page=${page} 失败: ${e.message}`);
          if (e.message === 'TOKEN_EXPIRED') break outer;
          break;
        }
        await sleep(opts.delayMs);
      }
    }
  }

  fs.writeFileSync(opts.out, JSON.stringify({
    fetched_at: new Date().toISOString(),
    count: items.length,
    target,
    stats,
    items,
  }, null, 2), 'utf8');
  console.log(`\n✅ 已保存 ${items.length} 条到 ${opts.out}`);
  console.log(`📊 requests=${stats.requests} errors=${stats.errors.length}`);
}

main().catch((e) => {
  console.error(`❌ 拉取异常: ${e && e.stack ? e.stack : e}`);
  process.exitCode = 1;
});
