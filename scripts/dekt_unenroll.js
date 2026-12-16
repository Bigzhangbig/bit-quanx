/*
 * 脚本名称：北理工第二课堂-取消报名
 * 作者：Gemini for User
 * 描述：取消已报名的第二课堂课程。复用 BoxJS 的认证信息。
 *       若未指定取消报名课程ID，则仅使用当前账号最后成功报名的课程。
 * 
 * 注意事项：
 * - 仅手动运行（task.enabled=false）
 * - 若后端取消报名路径不同，请调整 CANCEL_PATH
 * 
 * BoxJS 配置项：
 * - bit_sc_unenroll_course_id / dekt_unenroll_course_id：取消报名课程ID（可选，留空则使用最后成功报名的课程）
 * - bit_sc_last_signup：最后成功报名的课程对象（自动记录，格式 {id,title,time,user_id}）
 * - bit_sc_token / dekt_token：认证Token
 * 
 * [task_local]
 * # 取消报名 (手动运行)
 * 0 0 1 1 * https://github.com/Bigzhangbig/bit-dekt-quanx/raw/refs/heads/main/scripts/dekt_unenroll.js, tag=第二课堂取消报名, enabled=false
 * 
 * [mitm]
 * hostname = qcbldekt.bit.edu.cn
 */

const HOST = "https://qcbldekt.bit.edu.cn";
const $ = new Env("第二课堂取消报名");
console.log("[unenroll] 脚本启动");
// 调试开关：BoxJS 中设置 `bit_sc_debug=true` 或环境 `DEKT_DEBUG=true` 可开启详细调试日志
const DEBUG = String($.getdata('bit_sc_debug') || $.getdata('DEKT_DEBUG') || 'false').toLowerCase() === 'true';
function debugLog(...args) { if (DEBUG) console.log(...args); }
const KEY_COURSE_IDS = ["bit_sc_unenroll_course_id", "dekt_unenroll_course_id"];
const KEY_LAST_SIGNUP = "bit_sc_last_signup"; // 最后成功报名课程 Key (JSON 对象)
const KEY_CANCEL_SPENT = "bit_sc_cancel_fallback_spent"; // 已用过的最后报名回退，避免再点取消换目标
const KEY_TOKENS = ["bit_sc_token", "dekt_token", "DEKT_TOKEN"];
const KEY_BLACKLIST = "bit_sc_blacklist"; // 黑名单 Key
const KEY_SIGNUP_LIST = "bit_sc_signup_list"; // 待报名列表 Key（与 dekt_monitor.js / dekt_signup.js 共用）
const REQUEST_TIMEOUT_MS = 15000; // 与其他脚本一致的请求超时（毫秒）

// 取消报名接口路径（仅使用抓包确认的 API）
const CANCEL_PATH = "/api/course/cancelApply";

main();

async function main() {
  try {
    // 仅信任取消专用偏好。通用课程 ID 也可能来自浏览或报名，不能视作取消意图。
    const target = readCancelTarget();
    if (!target) {
      if (fallbackAlreadyUsed()) return done("没有新的取消目标。上次取消后不会自动改取消另一门课，请重新填写取消报名课程 ID。");
      return done("无法确定取消目标。请在当前账号明确填写一个取消报名课程 ID。");
    }
    const { courseId, courseTitle, owner } = target;
    const token = getFirstPref(KEY_TOKENS);
    const headers = normalizeHeaders(null, token);
    if (!headers.Authorization) return done("请先登录第二课堂");

    // 旧记录没有账号归属时，不用本次登录补认。
    if (owner) {
      const profile = await httpGet(HOST + "/api/user/info", headers);
      const user = tryParseJSON(profile.body);
      if (profile.err || !(profile.status >= 200 && profile.status < 300) ||
          user?.code !== 200 || asId(user.data?.id) !== owner) {
        return done(`无法确认该记录属于当前账号。请核对后明确填写取消报名课程 ID。${profile.err ? `（${profile.err}）` : ""}`);
      }
    }
    const status = await httpGet(`${HOST}/api/course/status?course_id=${Number(courseId)}`, headers);
    const statusBody = tryParseJSON(status.body);
    const enrollment = statusBody?.data;
    if (status.err || !(status.status >= 200 && status.status < 300) ||
        statusBody?.code !== 200 || asId(enrollment?.course_id) !== courseId ||
        typeof enrollment?.is_apply !== "boolean") {
      return done(`无法确认个人报名状态，未取消报名${status.err ? `（${status.err}）` : ""}`);
    }
    if (!enrollment.is_apply) {
      // 未报名时若本次目标来自显式键，可能是上次清键失败留下的残留键：顺手重试清理并说明结果，
      // 避免残留键日后重新报名该课时再次命中。无显式键的回退路径只返回未报名。
      if (!target.explicitKey) return done("该活动未报名");
      const clearResult = clearExplicitKeys(target);
      if (clearResult.failed) return done("该活动未报名\n⚠️ 取消课程 ID 未清除，请手动检查 BoxJS");
      if (clearResult.cleared) {
        markFallbackSpent();
        return done("该活动未报名\n已清除残留的取消课程 ID");
      }
      return done("该活动未报名");
    }
    if (getFirstPref(KEY_TOKENS) !== token || JSON.stringify(readCancelTarget()) !== JSON.stringify(target)) {
      return done("登录账号或取消目标已变更，未取消报名");
    }
    const result = await tryCancel(courseId, headers);
    const subTitle = courseTitle ? `课程: ${courseTitle} (ID: ${courseId})` : `课程ID: ${courseId}`;
    if (result.ok) {
      // 取消报名成功后，自动将课程ID添加到黑名单
      const blacklistMsg = getFirstPref(KEY_TOKENS) === token ? addToBlacklist(courseId) : "";
      const usingLastHint = owner ? "\n📌 使用最后成功报名的课程" : "";
      // 清理残留状态，避免重新报名后再次误命中旧的显式取消 ID / 待报名行
      let cleanupMsg = "";
      if (target.explicitKey) {
        const clearResult = clearExplicitKeys(target);
        if (clearResult.failed) cleanupMsg += "\n⚠️ 取消课程 ID 未清除，请手动检查 BoxJS";
        else if (clearResult.cleared) cleanupMsg += "\n🧹 已清除本次使用的取消课程 ID";
      }
      // 回退路径 owner 已在开头核验；显式路径需现查当前账号，查不到则不清理列表行，只在通知里说明
      const cleanupUserId = owner || (getFirstPref(KEY_TOKENS) === token ? await fetchCurrentUserId(headers) : "");
      cleanupMsg += signupListCleanupHint(removeOwnSignupRows(courseId, cleanupUserId));
      markFallbackSpent();
      notify("第二课堂取消报名", subTitle, `已取消报名（${result.path}）${blacklistMsg}${usingLastHint}${cleanupMsg}`);
      console.log(`[unenroll] 成功: path=${result.path} status=${result.status}`);
      return done();
    } else {
      const parsed = tryParseJSON(result.body) || {};
      const detail = parsed.message || parsed.msg || (result.err ? String(result.err) : "");
      const hint = (result.status === 401) ? "(登录失效，请重新登录)" : "";
      const msg = `取消失败：HTTP ${result.status || "未知"} ${detail} ${hint} [${result.path || "未知接口"}]`;
      notify("第二课堂取消报名", subTitle, msg);
      console.log(`[unenroll] 失败: ${msg}`);
      return done(msg);
    }
  } catch (e) {
    notify("第二课堂取消报名", "", `异常：${String(e)}`);
    console.log(`[unenroll] 异常: ${String(e)}`);
    return done(String(e));
  }
}

function getFirstPref(keys) {
  for (const key of keys) {
    const value = $.getdata(key);
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function asId(value) {
  if (!["number", "string"].includes(typeof value)) return "";
  const id = String(value).trim();
  return /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) ? id : "";
}

function fallbackAlreadyUsed() {
  const spent = String($.getdata(KEY_CANCEL_SPENT) || "");
  return spent !== "" && spent === String($.getdata(KEY_LAST_SIGNUP) || "");
}

function markFallbackSpent() {
  try { $.setdata(String($.getdata(KEY_LAST_SIGNUP) || ""), KEY_CANCEL_SPENT); } catch (_) {}
}

function readCancelTarget() {
  const keyValues = KEY_COURSE_IDS.map(key => ({ key, value: $.getdata(key) }))
    .filter(({ value }) => value != null && !(typeof value === "string" && !value.trim()));
  if (keyValues.length) {
    const courseId = asId(keyValues[0].value);
    if (!courseId || keyValues.some(({ value }) => asId(value) !== courseId)) return null;
    // explicitKey 只作“本次目标来自显式键”的分支旗标；清理时由 clearExplicitKeys
    // 逐键重读比对，清除全部仍指向本目标的同值键（getdata 可能返回数字，asId 统一归一化比对）
    return { courseId, courseTitle: "", owner: "", explicitKey: keyValues[0].key };
  }

  const record = $.getdata(KEY_LAST_SIGNUP);
  if (fallbackAlreadyUsed()) return null;
  const last = tryParseJSON(record);
  const courseId = asId(last?.id);
  const owner = asId(last?.user_id);
  if (!courseId || !owner) return null;
  return { courseId, courseTitle: last.title || "", owner, record };
}

function tryParseJSON(s) {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

function normalizeHeaders(h, token) {
  const headers = {};
  headers["Content-Type"] = "application/json;charset=utf-8";
  headers["Accept"] = "application/json, text/plain, */*";
  // 注入 token（若 headers 中未包含）
  if (token) {
    const normalized = /^Bearer\s+/i.test(String(token).trim()) ? String(token).trim() : `Bearer ${String(token).trim()}`;
    headers["Authorization"] = normalized;
  }
  return headers;
}

async function tryCancel(courseId, headers) {
  const payload = { course_id: Number(courseId) };
  const r = await httpPost(`${HOST}${CANCEL_PATH}`, headers, JSON.stringify(payload));
  if (isSuccess(r)) return { ok: true, path: CANCEL_PATH, ...r };
  return { ok: false, path: CANCEL_PATH, ...r };
}

function isSuccess(resp) {
  if (!resp) return false;
  if (resp.status >= 200 && resp.status < 300 && !resp.err) {
    const data = tryParseJSON(resp.body) || {};
    return data.code === 200;
  }
  return false;
}

function httpPost(url, headers, body) {
  const sh = sanitizeHeaders(headers);
  debugLog(`[httpPostDebug] POST ${url} headers=${JSON.stringify(sh)} body=${String(body).slice(0,400)}`);
  return new Promise((resolve) => {
    $.post({ url, headers, body, timeout: REQUEST_TIMEOUT_MS }, (err, resp, data) => {
      if (err) {
        debugLog(`[httpPostDebug] ERROR ${url} err=${err}`);
        resolve({ err });
        return;
      }
      const status = resp && (resp.statusCode ?? resp.status);
      debugLog(`[httpPostDebug] RESP ${url} status=${status}`);
      resolve({ status, headers: resp?.headers, body: data });
    });
  });
}

function httpGet(url, headers) {
  const sh = sanitizeHeaders(headers);
  // 移除 Content-Length 以免对 GET 请求造成问题
  const headersForGet = Object.assign({}, headers || {});
  if (headersForGet['Content-Length']) delete headersForGet['Content-Length'];
  if (headersForGet['content-length']) delete headersForGet['content-length'];
  debugLog(`[httpGetDebug] GET ${url} headers=${JSON.stringify(sanitizeHeaders(headersForGet))}`);
  return new Promise((resolve) => {
    $.get({ url, headers: headersForGet, timeout: REQUEST_TIMEOUT_MS }, (err, resp, data) => {
      if (err) { debugLog(`[httpGetDebug] ERROR ${url} err=${err}`); resolve({ err }); return; }
      const status = resp && (resp.statusCode ?? resp.status);
      debugLog(`[httpGetDebug] RESP ${url} status=${status}`);
      resolve({ status, headers: resp?.headers, body: data });
    });
  });
}

function sanitizeHeaders(h) {
  try {
    const copy = Object.assign({}, h || {});
    if (copy.Authorization) copy.Authorization = 'Bearer *';
    if (copy.authorization) copy.authorization = 'Bearer *';
    if (copy.Token) copy.Token = '***';
    return copy;
  } catch (e) { return {} }
}

function notify(title, sub, body) {
  $.msg(title, sub, body);
}

function done(reason) {
  $.done({ ret: reason ? false : true, msg: reason || "OK" });
}

// 取消成功后清空所有值仍指向本次目标 courseId 的显式取消键（两键同值时清两键，不同值/期间被改的键不动）；
// 逐键写前重读比对当前值仍匹配才清，避免抹掉其间改过的新意图。setdata 返回 false 记为失败，由调用方在通知里警告（U1）。
function clearExplicitKeys(target) {
  let cleared = false;
  let failed = false;
  for (const key of KEY_COURSE_IDS) {
    try {
      if (asId($.getdata(key)) !== target.courseId) continue;
      if ($.setdata("", key) === false) {
        failed = true;
        console.log(`[unenroll] 清除取消课程 ID 失败: ${key} setdata 返回 false`);
      } else {
        cleared = true;
      }
    } catch (e) {
      failed = true;
      console.log(`[unenroll] 清除取消课程 ID 失败: ${key} ${e}`);
    }
  }
  return { cleared, failed };
}

// 显式取消路径没有 owner 记录，用当前 token 查询账号 id（失败返回 ""，调用方据此跳过列表清理）
async function fetchCurrentUserId(headers) {
  try {
    const profile = await httpGet(HOST + "/api/user/info", headers);
    const user = tryParseJSON(profile.body);
    if (profile.err || !(profile.status >= 200 && profile.status < 300) || user?.code !== 200) return "";
    return asId(user.data?.id);
  } catch (e) {
    return "";
  }
}

// 从待报名列表移除属于当前账号的该课程行：写回前重读最新列表，只删归属当前账号的行，
// 保留其他行、其他账号行、无 user_id 的旧行以及并发新增的行；列表非法 JSON / 写回失败时不破坏原值。
function removeOwnSignupRows(courseId, userId) {
  const raw = $.getdata(KEY_SIGNUP_LIST);
  if (raw == null || (typeof raw === "string" && !raw.trim())) return { status: "none" };
  const list = tryParseJSON(raw);
  if (!Array.isArray(list)) return { status: "malformed" };
  if (!asId(userId)) return { status: "unverified" };
  const filtered = list.filter(item => !(item && asId(item.id) === String(courseId) && asId(item.user_id) === String(userId)));
  const removed = list.length - filtered.length;
  if (!removed) return { status: "none" };
  let ok;
  try { ok = $.setdata(JSON.stringify(filtered), KEY_SIGNUP_LIST); } catch (e) { ok = false; }
  if (ok === false) return { status: "write-failed", removed };
  return { status: "removed", removed };
}

function signupListCleanupHint(result) {
  switch (result.status) {
    case "removed": return `\n🧹 已从待报名列表移除该课程${result.removed > 1 ? `（${result.removed} 项）` : ""}`;
    case "malformed": return "\n⚠️ 待报名列表格式异常，未自动清理，请在 BoxJS 中核对";
    case "unverified": return "\n⚠️ 未能确认当前账号，待报名列表未自动清理；如列表中仍有该课程请手动移除";
    case "write-failed": return "\n⚠️ 待报名列表更新失败，请在 BoxJS 中核对";
    default: return "";
  }
}

// 将课程ID添加到黑名单
function addToBlacklist(courseId) {
  try {
    const blacklistStr = $.getdata(KEY_BLACKLIST) || "";
    // 解析已有的黑名单（支持逗号分隔或JSON数组格式）
    let blacklist = [];
    const trimmed = blacklistStr.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      // JSON 数组格式
      try {
        const arr = JSON.parse(trimmed);
        if (Array.isArray(arr)) blacklist = arr.map(x => String(x).trim()).filter(Boolean);
      } catch {
        // JSON 解析失败，回退到逗号分隔格式
        blacklist = trimmed.split(/[,，]/).map(id => id.trim()).filter(id => id);
      }
    } else {
      // 逗号分隔格式
      blacklist = trimmed.split(/[,，]/).map(id => id.trim()).filter(id => id);
    }
    
    const courseIdStr = String(courseId).trim();
    // 检查是否已在黑名单中
    if (blacklist.includes(courseIdStr)) {
      console.log(`[unenroll] 课程 ${courseIdStr} 已在黑名单中，无需重复添加`);
      return "\n📝 已在黑名单中";
    }
    
    // 添加到黑名单
    blacklist.push(courseIdStr);
    if ($.setdata(blacklist.join(","), KEY_BLACKLIST) === false) {
      console.log(`[unenroll] 添加黑名单失败: 课程 ${courseIdStr} setdata 返回 false`);
      return "\n⚠️ 添加黑名单失败，请手动检查";
    }
    console.log(`[unenroll] 已将课程 ${courseIdStr} 添加到黑名单`);
    return "\n📝 已自动添加到黑名单";
  } catch (e) {
    console.log(`[unenroll] 添加黑名单失败: ${e}`);
    return "\n⚠️ 添加黑名单失败";
  }
}

// Env Polyfill（与 activities 保持一致，支持 QuanX）
function Env(t, e) { class s { constructor(t) { this.env = t } } function fetchError(t) { if (typeof t === "string") return t || "UndefinedError"; if (t && typeof t === "object") return t.error || "UndefinedError"; return "UndefinedError" } return new class { constructor(t) { this.name = t, this.logs = [], this.isSurge = !1, this.isQuanX = "undefined" != typeof $task, this.isLoon = !1 } getdata(t) { let e = this.getval(t); if (/^@/.test(t)) { const [, s, i] = /^@(.*?)\.(.*?)$/.exec(t), r = s ? this.getval(s) : ""; if (r) try { const t = JSON.parse(r); e = t ? this.getval(i, t) : null } catch (t) { e = "" } } return e } setdata(t, e) { let s = !1; if (/^@/.test(e)) { const [, i, r] = /^@(.*?)\.(.*?)$/.exec(e), o = this.getval(i), h = i ? "null" === o ? null : o || "{}" : "{}"; try { const e = JSON.parse(h); this.setval(r, t, e), s = !0, this.setval(i, JSON.stringify(e)) } catch (e) { const o = {}; this.setval(r, t, o), s = !0, this.setval(i, JSON.stringify(o)) } } else s = this.setval(t, e); return s } getval(t) { return this.isQuanX ? $prefs.valueForKey(t) : "" } setval(t, e) { return this.isQuanX ? $prefs.setValueForKey(t, e) : "" } msg(e = t, s = "", i = "", r) { if (this.isQuanX) { if (typeof $notify === 'function') { $notify(e, s, i, r) } else { console.log(`[notify] ${e} | ${s} | ${i}`) } } } get(t, e = (() => { })) { this.isQuanX && ("string" == typeof t && (t = { url: t }), t.method = "GET", $task.fetch(t).then(t => { e(null, t, t.body) }, t => e(fetchError(t), null, null))) } post(t, e = (() => { })) { this.isQuanX && ("string" == typeof t && (t = { url: t }), t.method = "POST", $task.fetch(t).then(t => { e(null, t, t.body) }, t => e(fetchError(t), null, null))) } done(t = {}) { this.isQuanX && (typeof $done === 'function') && $done(t) } }(t, e) }