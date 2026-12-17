/*
 * 脚本名称：北理工第二课堂-自动报名
 * 作者：Gemini for User
 * 描述：从BoxJS读取待报名列表，自动等待并报名，成功后通知。
 *
 * 等待上限：单轮链式等待总量不超过 maxTotalWaitMs（默认 40 分钟，从分类时刻起算），
 * 超过上限的任务留在待报名列表，等待下一轮 cron（每 30 分钟一轮，会重新分类并继续接力）。
 *
 * [task_local]
 * 0,30 * * * * https://github.com/Bigzhangbig/bit-dekt-quanx/raw/refs/heads/main/scripts/dekt_signup.js, tag=第二课堂报名, enabled=true
 */

const $ = new Env("北理工第二课堂-自动报名");

console.log("加载脚本: 北理工第二课堂-自动报名");

const CONFIG = {
    // BoxJS Keys
    tokenKey: "bit_sc_token",
    signupListKey: "bit_sc_signup_list", // 待报名列表 Key
    notifyNoUpdateKey: "bit_sc_notify_no_update", // 无更新通知开关
    lastSignupKey: "bit_sc_last_signup", // 最后成功报名课程 Key (存为 JSON 对象 {id,title,time,user_id})
    blacklistKey: "bit_sc_blacklist",
    minScoreKey: "bit_sc_min_score", // 自动报名最低分值，只认活动列表的 score
    blacklistKeywordsKey: "bit_sc_blacklist_keywords", // 标题黑名单关键词
    blacklistBodyKeywordsKey: "bit_sc_blacklist_body_keywords", // 正文黑名单关键词
    blacklistPlaceKeywordsKey: "bit_sc_blacklist_place_keywords", // 地点黑名单关键词
    
    // APIs
    applyUrl: "https://qcbldekt.bit.edu.cn/api/course/apply",
    // OLD: myListUrl: "https://qcbldekt.bit.edu.cn/api/transcript/course/signIn/list?page=1&limit=20&type=1",
    myListUrl: "https://qcbldekt.bit.edu.cn/api/course/list/my?page=1&limit=20&check_status=0",
    infoUrl: "https://qcbldekt.bit.edu.cn/api/course/info",
    
    // Constants
    templateId: "2GNFjVv2S7xYnoWeIxGsJGP1Fu2zSs28R6mZI7Fc2kU",
    maxWaitTime: 20 * 60 * 1000, // 20 minutes
    checkInterval: 30 * 1000, // 30 seconds log interval
    requestTimeoutMs: 15000,
    requestRetries: 1,
    preambleBudgetMs: 5 * 60 * 1000,
    batchBudgetMsPerTask: 120 * 1000,
    watchdogBufferMs: 60 * 1000,
    holdRecoveryMs: 10 * 60 * 1000, // 已停用：结果未知的占位锁不再按锁龄回收重发
    maxTotalWaitMs: 40 * 60 * 1000 // 单轮链式等待总上限（从分类时刻起算），超过的任务保留到下一轮 cron
};

const LOG_PREFIX = '[DEKT]';
function _nowTs() {
    const d = new Date();
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}
function log(msg) { console.log(`[${_nowTs()}] ${LOG_PREFIX} ${msg}`); }

let _isFinished = false;
function finishOnce(payload = {}) {
    if (_isFinished) return;
    _isFinished = true;
    $.done(payload);
}

/**
 * 动态获取微信小程序跳转链接
 * @param {string} pagePath - 小程序的页面路径 (可选)
 * @returns {Promise<string|null>} - 返回 weixin:// 开头的链接
 */
async function getWechatJumpLink(pagePath = '/pages/index/index') {
    const apiUrl = `https://qcbldekt.bit.edu.cn/api/generatescheme?path=${encodeURIComponent(pagePath)}`;

    try {
        const result = await httpGet(apiUrl, {}, 3000, 0);
        if (result.code === 200 && result.data) {
            return result.data; // 返回 weixin://dl/business/?t=...
        } else {
            console.error('获取微信小程序链接失败:', result.message);
            return null;
        }
    } catch (error) {
        console.error('请求微信小程序链接时发生错误:', error);
        return null;
    }
}

function normalizeAuthToken(token) {
    if (!token) return "";
    const t = String(token).trim();
    if (!t) return "";
    return /^Bearer\s+/i.test(t) ? t : `Bearer ${t}`;
}

(async () => {
    const scriptStartedAt = Date.now();
    let watchdogTimer = null;
    let watchdogReject = null;
    // 部分宿主无法取消旧定时器，只有最新一代回调可以终止报名。
    let watchdogGeneration = 0;
    function cancelTimer(timer) {
        if (timer === null || typeof clearTimeout !== "function") return;
        try { clearTimeout(timer); } catch (e) { log("看门狗取消失败，旧回调已失效: " + e); }
    }
    function armWatchdog(ms) {
        const previous = watchdogTimer;
        const generation = watchdogGeneration + 1;
        const delay = Math.max(1, Number(ms) || 0);
        watchdogTimer = setTimeout(() => {
            if (generation !== watchdogGeneration) return;
            CONFIG.writesStopped = true;
            CONFIG._watchdogFired = true;
            try {
                if (typeof CONFIG._flushFinishedRows === "function") CONFIG._flushFinishedRows();
            } catch (_) {}
            if (watchdogReject) {
                const rej = watchdogReject;
                watchdogReject = null;
                rej(new Error(`脚本执行超时（>${Math.round(delay / 1000)}s），看门狗已强制结束本轮`));
            }
        }, delay);
        watchdogGeneration = generation;
        cancelTimer(previous);
        return delay;
    }
    CONFIG._scheduleWatchdog = armWatchdog;
    CONFIG._scriptStartedAt = scriptStartedAt;
    try {
        const mainPromise = main();
        mainPromise.catch(() => {});
        const watchdog = new Promise((_, reject) => { watchdogReject = reject; });
        armWatchdog(CONFIG.preambleBudgetMs || 5 * 60 * 1000);
        await Promise.race([mainPromise, watchdog]);
    } catch (e) {
        let openUrl = "weixin://";
        try {
            const dynamicUrl = await getWechatJumpLink();
            if (dynamicUrl) openUrl = dynamicUrl;
        } catch (_) {}
        const isTimeout = CONFIG._watchdogFired || String(e).includes("脚本执行超时");
        if (isTimeout) {
            log(`脚本超时: ${e}`);
            $.msg($.name, "⏱ 脚本超时", "已完成报名已保存，未执行任务保留待下轮", { "open-url": openUrl });
        } else {
            log(`未捕获异常: ${e}`);
            $.msg($.name, "❌ 脚本异常", String(e), { "open-url": openUrl });
        }
    } finally {
        watchdogGeneration++;
        cancelTimer(watchdogTimer);
        CONFIG._scheduleWatchdog = null;
        finishOnce();
    }
})();

// 两个 QX 独立入口共用相同守卫；这里不保存 token。无原生 CAS，跨设备仍依赖服务端去重。
function readSignupQueue() {
    try {
        const list = JSON.parse($.getdata(CONFIG.signupListKey) || "[]");
        return Array.isArray(list) ? list : null;
    } catch (_) { return null; }
}

function signupPolicy() {
    return JSON.stringify([
        CONFIG.blacklistKeywordsKey, CONFIG.blacklistBodyKeywordsKey, CONFIG.blacklistPlaceKeywordsKey,
        "bit_sc_auto_blacklist_categories", "bit_sc_filter_college", "bit_sc_filter_grade",
        "bit_sc_filter_type", "bit_sc_pickup_mode", CONFIG.minScoreKey
    ].map(key => $.getdata(key) || ""));
}

function isSignupId(value) {
    return ["string", "number"].includes(typeof value) &&
        /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
}

function ownsSignup(item, userId) {
    return !!item && isSignupId(item.id) && isSignupId(userId) &&
        isSignupId(item.user_id) && String(item.user_id) === String(userId);
}

function signupIdBlocked(id) {
    const raw = String($.getdata(CONFIG.blacklistKey) || "").trim();
    if (!raw.startsWith("[")) return raw.split(/[,，]/).some(v => v.trim() === id);
    try {
        const values = JSON.parse(raw);
        return !Array.isArray(values) || values.some(v => String(v).trim() === id);
    } catch (_) { return true; }
}

// 列表 score 通常是十进制字符串。缺失或格式异常不能当作 0 分，也不从详情补分。
function parseActivityScore(value) {
    if (typeof value === "string" && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) value = Number(value);
    return Number.isFinite(value) && value >= 0 ? value : null;
}

function readMinScore() {
    const raw = $.getdata(CONFIG.minScoreKey);
    if (raw == null || (typeof raw === "string" && !raw.trim())) return 0;
    const min = parseActivityScore(raw);
    return min !== null && min <= 8 ? min : null;
}

// 状态预检后、POST 前同步复查；已删除、改期、重复 ID、切换账号或黑名单变化一律停。
function claimSignup(courseId, userId, token, item, policy) {
    const id = String(courseId);
    function current() {
        if (!isSignupId(courseId) || !isSignupId(userId) || CONFIG.writesStopped ||
            $.getdata(CONFIG.tokenKey) !== token || signupPolicy() !== policy ||
            signupIdBlocked(id)) return false;
        const list = readSignupQueue();
        if (!list) return false;
        const rows = list.filter(row => row && String(row.id) === id);
        if (!item) return rows.length === 0;
        return ownsSignup(item, userId) && rows.length === 1 &&
            JSON.stringify(rows[0]) === JSON.stringify(item);
    }
    if (!current()) return null;

    // 同一账号、活动跨监控和报名入口共用占位。断网/超时不清除，不能据下一次 false 盲重发。
    const key = "bit_sc_apply_hold_" + userId + "_" + id;
    const receipt = Date.now() + ":" + Math.random().toString(36).slice(2);
    if ($.getdata(key) || $.setdata(receipt, key) === false || $.getdata(key) !== receipt) return null;
    function release() {
        try { if ($.getdata(key) === receipt) $.setdata("", key); } catch (_) {}
    }
    if (!current() || $.getdata(key) !== receipt) {
        release();
        return null;
    }
    return release;
}

// 只删本轮确实完成的原版本。以存储中的列表为准，切勿补回用户已经删除的项。
function mergeSignupListForWriteback(latest, finished) {
    const versions = new Set(finished.map(row => JSON.stringify(row)));
    return latest.filter(row => !versions.has(JSON.stringify(row)));
}

function finishSignupRows(finished, token) {
    // 看门狗触发时已成功的任务也必须先同步写回，故不查 writesStopped（只查 token 未变）
    if (!finished.length || $.getdata(CONFIG.tokenKey) !== token) return;
    const latest = readSignupQueue();
    if (!latest) return;
    const merged = mergeSignupListForWriteback(latest, finished);
    if (merged.length !== latest.length) $.setdata(JSON.stringify(merged), CONFIG.signupListKey);
}

// 解析待报名时间：返回报名开始时刻（ms）；约定 "0"/0 为立即报名返回 0；
// 空字符串/缺失/非法格式返回 null（保留本轮不处理，绝不能当成 0 立即报名）；
// 纯数字按秒级转毫秒（已是毫秒级则原样）；裸时间串按 UTC+8 解析；带时区 ISO 直接解析
function parseSignupTimeMs(value) {
    if (!["number", "string"].includes(typeof value)) return null;
    const text = String(value).trim();
    if (text === "0") return 0;
    if (text === "") return null;
    if (/^\d+$/.test(text)) {
        const n = Number(text);
        if (!Number.isFinite(n)) return null;
        return n < 100000000000 ? n * 1000 : n;
    }
    // 不用宽松 Date.parse 兜底：2 月 30 日、尾随文本等不能被静默归一成有效任务。
    const match = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/i);
    if (!match) return null;
    const [, y, mo, d, h = "0", mi = "0", se = "0", fraction = "", zone = "+08:00"] = match;
    const year = Number(y);
    const month = Number(mo);
    const day = Number(d);
    const hour = Number(h);
    const minute = Number(mi);
    const second = Number(se);
    if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    if (day < 1 || day > daysInMonth) return null;
    let offset = 0;
    if (zone.toUpperCase() !== "Z") {
        const zh = Number(zone.slice(1, 3)), zm = Number(zone.slice(-2));
        if (zh > 23 || zm > 59) return null;
        offset = (zone[0] === "-" ? -1 : 1) * (zh * 60 + zm);
    }
    return Date.UTC(year, month - 1, day, hour, minute - offset, second, Number((fraction + "000").slice(0, 3)));
}

// 到点报名连续失败的共享状态。键含报名时间，改期后重新计时。两个入口必须逐字一致。
const SIGNUP_RETRY_KEY = "bit_sc_signup_retry";
const SIGNUP_RETRY_TTL_MS = 24 * 60 * 60 * 1000;
const SIGNUP_RETRY_TERMINAL_REASONS = ["detail", "score", "status", "hold", "post"];

function signupRetryKeyFor(userId, item) {
    return String(userId) + ":" + String(item && item.id) + ":" + String(item && item.time);
}

function readSignupRetryState() {
    try {
        const parsed = JSON.parse($.getdata(SIGNUP_RETRY_KEY) || "{}");
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (_) { return {}; }
}

function writeSignupRetryState(state) {
    try {
        if ($.setdata(JSON.stringify(state), SIGNUP_RETRY_KEY) === false) {
            console.log("[DEKT] 待报名重试状态保存失败");
        }
    } catch (e) {
        console.log("[DEKT] 待报名重试状态保存失败: " + e);
    }
}

function pruneSignupRetryState(state, queue, userId) {
    const prefix = String(userId) + ":";
    const live = new Set((queue || []).filter(row => row && ownsSignup(row, userId)).map(row => signupRetryKeyFor(userId, row)));
    let changed = false;
    for (const key of Object.keys(state)) {
        if (!key.startsWith(prefix) || live.has(key)) continue;
        delete state[key];
        changed = true;
    }
    return changed;
}

function noteSignupRetry(item, userId, reason, now) {
    const state = readSignupRetryState();
    const key = signupRetryKeyFor(userId, item);
    const prev = state[key] && typeof state[key] === "object" ? state[key] : null;
    const first = !prev || typeof prev.t !== "number";
    const t = first ? now : prev.t;
    const notify = first || (reason === "post" && (!prev || prev.n !== "post"));
    if (SIGNUP_RETRY_TERMINAL_REASONS.includes(reason) && now - t >= SIGNUP_RETRY_TTL_MS) {
        if (state[key]) {
            delete state[key];
            writeSignupRetryState(state);
        }
        return { terminal: true, notify: true };
    }
    const entry = { t: t, r: reason, n: notify ? reason : prev && prev.n };
    const changed = !prev || prev.t !== entry.t || prev.r !== entry.r || prev.n !== entry.n;
    if (changed) {
        state[key] = entry;
        writeSignupRetryState(state);
    }
    return { terminal: false, notify: notify };
}

function clearSignupRetry(item, userId) {
    const state = readSignupRetryState();
    const key = signupRetryKeyFor(userId, item);
    if (!Object.prototype.hasOwnProperty.call(state, key)) return;
    delete state[key];
    writeSignupRetryState(state);
}

async function main() {
    // 看门狗同步写回回调提前到 main 开始就登记：前置阶段（取 user_id / 我的课程分页）
    // 若被看门狗打断，已完成行（此时可能为空，空写回即空操作）能先落盘，不必等分类后才登记。
    const finishedRows = [];
    let flushToken = null;
    CONFIG._flushFinishedRows = () => finishSignupRows(finishedRows, flushToken);

    // 动态获取微信小程序跳转链接（1秒超时），失败时回退微信
    let openUrl = "weixin://";
    try {
        const dynamicUrl = await getWechatJumpLink();
        if (dynamicUrl) {
            openUrl = dynamicUrl;
        }
    } catch (e) {
        console.error('获取动态链接失败，直接跳转微信:', e);
    }

    const token = $.getdata(CONFIG.tokenKey);
    flushToken = token;
    const isNotifyNoUpdate = $.getdata(CONFIG.notifyNoUpdateKey) === "true";

    if (!token) {
        $.msg($.name, "❌ 未找到 Token", "请先在第二课堂登录", { "open-url": openUrl });
        return;
    }

    const authToken = normalizeAuthToken(token);
    if (!authToken) {
        $.msg($.name, "❌ Token 无效", "请在第二课堂重新登录", { "open-url": openUrl });
        return;
    }

    const headers = {};
    headers['Authorization'] = authToken;
    headers['Content-Type'] = 'application/json;charset=utf-8';

    // user_id 仅通过 token 对应的用户信息接口获取，不读取手动配置。
    // 前置每步先续期看门狗（重设为 preambleBudgetMs）：取 user_id 与我的课程分页
    // 最坏合计可达约 10 分钟，超过初始 5 分钟预备预算会被误杀；分类后统一 deadline 再重设。
    let userId = "";
    try {
        if (typeof CONFIG._scheduleWatchdog === "function") {
            CONFIG._scheduleWatchdog(CONFIG.preambleBudgetMs || 5 * 60 * 1000);
        }
        userId = await getUserIdFromApi(headers);
    } catch (e) {
        if (e && e.status === 401) {
            log(`Token 已失效(401)，保留全部待报名任务，本轮结束: ${e.message || e}`);
            $.msg($.name, "❌ Token 已失效", "登录状态已过期，请在第二课堂重新登录 后再报名", { "open-url": openUrl });
            return;
        }
        throw e;
    }

    // 1. 获取待报名列表
    const signupList = readSignupQueue();
    if (signupList && userId) {
        try {
            const retryState = readSignupRetryState();
            if (pruneSignupRetryState(retryState, signupList, userId)) writeSignupRetryState(retryState);
        } catch (e) { log(`清理待报名重试状态失败: ${e}`); }
    }
    if (!signupList) {
        $.msg($.name, "未执行报名", "待报名列表格式有误，已保留原数据，请检查后再试。");
        return;
    }
    if (!signupList.length) return;
    if (readMinScore() === null) {
        $.msg($.name, "自动报名最低分值有误", "请在 BoxJS 用滑块选择 0～8 分，0 表示不限制。本轮已暂停，待报名列表保持不变。");
        return;
    }
    if (!userId) {
        $.msg($.name, "未执行报名", "无法核实当前账号，已保留待报名任务。请确认登录状态。");
        return;
    }

    log(`待报名任务数: ${signupList.length}`);

    // 2. 获取已报名列表 (用于去重)；Token 失效(401) 时保留全部任务并结束本轮
    let myCourses;
    try {
        myCourses = await getMyCourses(headers);
    } catch (e) {
        if (e && e.status === 401) {
            log(`Token 已失效(401)，保留全部待报名任务，本轮结束: ${e.message || e}`);
            $.msg($.name, "❌ Token 已失效", "登录状态已过期，请在第二课堂重新登录 后再报名", { "open-url": openUrl });
            return;
        }
        throw e;
    }
    const myCourseIdsSet = new Set(
        myCourses
            .map(c => (c && c.course_id != null ? c.course_id : c && c.id != null ? c.id : null))
            .filter(v => v != null)
            .map(v => String(v))
    );

    const missingOwner = signupList.some(item => item && !ownsSignup(item, userId));
    let tokenExpired = false;

    // 处理单个已到点任务：true=已完成可移出列表，false=保留待下轮；401 抛出由外层统一结束本轮
    const processDueItem = async (item) => {
        const courseId = item.id;
        const title = item.title || "未知课程";
        // 看门狗已触发时迟到的结果只登记完成（写回由 flush 负责），不再发成功/终局通知，避免双通知。
        const watchdogFired = () => !!CONFIG._watchdogFired;
        const clearOwnHold = () => {
            try { $.setdata("", "bit_sc_apply_hold_" + userId + "_" + courseId); } catch (_) {}
        };
        const forgetRetry = () => {
            try { clearSignupRetry(item, userId); } catch (e) { log(`清理重试状态失败: ${e}`); }
        };
        const retainOrFinish = (reason, notify) => {
            let noted = { terminal: false, notify: true };
            try {
                noted = noteSignupRetry(item, userId, reason, Date.now());
            } catch (e) {
                log(`记录重试状态失败，仍保留任务: ${courseId} (${e})`);
            }
            if (noted.terminal) {
                if (!finishedRows.includes(item)) finishedRows.push(item);
                log(`连续失败超过24小时（${reason}），移出待报名列表: ${courseId}`);
                if (!watchdogFired()) {
                    const holdKey = `bit_sc_apply_hold_${userId}_${courseId}`;
                    if (reason === "hold" || reason === "post") {
                        $.msg($.name, "报名结果超过24小时未确认", `课程: ${title}（${courseId}）。超过24小时仍无法确认上次提交结果，已停止自动重试并移出待报名列表。请先到我的活动确认；确认未报名且已过等待期可删除 BoxJS 的 ${holdKey} 后重新添加。`, { "open-url": openUrl });
                    } else {
                        $.msg($.name, "待报名超过24小时，未报名", `课程: ${title}（${courseId}）。超过24小时仍无法核实，已移出待报名列表，本次未提交报名。可稍后手动核实后重新添加。`, { "open-url": openUrl });
                    }
                }
                return true;
            }
            log(`保留待下轮（${reason}）: ${courseId}`);
            if (!watchdogFired() && noted.notify) notify();
            return false;
        };

        log(`\n[Course] 处理: ${title} (ID: ${courseId})`);

        // 检查是否已报名
        if (myCourseIdsSet.has(String(courseId))) {
            log(`✅ 已在“我的活动”列表中，跳过并移除`);
            clearOwnHold();
            forgetRetry();
            return true;
        }

        const policy = signupPolicy();
        const skipReason = await shouldSkipBlacklistedSignup(courseId, item.title, headers, item.score);
        if (skipReason === "列表分值待核实") {
            return retainOrFinish("score", () => {
                $.msg($.name, skipReason, `课程: ${title}（${courseId}）。暂不报名，等待监控从活动列表更新分值。连续 24 小时无法核实后移出待报名列表。`, { "open-url": openUrl });
            });
        }
        if (skipReason === "详情待核实") {
            return retainOrFinish("detail", () => {
                $.msg($.name, "详情待核实", `课程: ${title}（${courseId}）。${skipReason}，已保留待报名任务，未提交报名。24小时内自动复查且不重复提醒。`, { "open-url": openUrl });
            });
        }
        if (typeof skipReason === "string" && skipReason.startsWith("详情无法核实")) {
            // 结构性问题：详情不会变好，终局移出并通知（与监控侧“详情无法核实”文案一致）
            log(`详情无法核实（${skipReason}），移出待报名列表，不提交报名: ${courseId}`);
            forgetRetry();
            if (!finishedRows.includes(item)) finishedRows.push(item);
            if (!watchdogFired()) {
                $.msg($.name, "详情无法核实，未报名", `课程: ${title}（${courseId}）。${skipReason}，已移出待报名列表，未提交报名。`, { "open-url": openUrl });
            }
            return true;
        }
        if (skipReason) {
            // 命中类（ID/标题/正文/地点黑名单、未审核活动）：终局移出，文案与监控侧一致
            log(`🚫 命中${skipReason}，移出待报名列表，不提交报名: ${courseId}`);
            forgetRetry();
            if (!finishedRows.includes(item)) finishedRows.push(item);
            if (!watchdogFired()) {
                $.msg($.name, "🚫 已按黑名单跳过", `课程: ${title}\nID: ${courseId}\n原因: ${skipReason}`, { "open-url": openUrl });
            }
            return true;
        }

        const claimDiag = {};
        const result = await autoSignup(courseId, headers, (opts) => {
            // 预检显示未报名也不能回收占位锁。有锁就拦住，避免把结果未知的提交再发一次。
            if (opts && opts.allowRecoverStaleHold && typeof tryRecoverStaleSignupHold === "function") {
                tryRecoverStaleSignupHold(courseId, userId, claimDiag);
            }
            return claimSignup(courseId, userId, token, item, policy);
        });
        if ($.getdata(CONFIG.tokenKey) !== token) return false;
        const markFinished = () => { if (!finishedRows.includes(item)) finishedRows.push(item); };

        if (result.success) {
            forgetRetry();
            markFinished();
            if (watchdogFired()) {
                log(`✅ 报名成功但看门狗已触发，只登记完成不发通知: ${courseId}`);
                return true;
            }
            log(`✅ 报名成功: ${result.message}`);

            // 存储最后一次成功报名的课程（JSON 对象）
            try {
                const lastObj = { id: courseId, title: title, time: (new Date()).toISOString(), user_id: userId || null };
                $.setdata(JSON.stringify(lastObj), CONFIG.lastSignupKey);
                log(`📝 已记录最后成功报名: ${JSON.stringify(lastObj)}`);
            } catch (e) { log(`记录最后报名失败: ${e}`); }
            // 占位锁已在 autoSignup 拿到成功信封时立即释放；加黑名单失败不再连带锁残留。
            try {
                const blMsg = addToBlacklist(courseId);
                log(`addToBlacklist: ${blMsg}`);
            } catch (e) { log(`添加黑名单失败: ${e}`); }

            // 报名成功后，获取课程详情查看状态
            await new Promise(r => setTimeout(r, 2000));
            if (watchdogFired()) {
                log(`看门狗在成功通知前触发，抑制迟到成功通知: ${courseId}`);
                return true;
            }
            const courseInfo = await getCourseInfo(courseId, headers);
            if (watchdogFired()) {
                log(`看门狗在取详情期间触发，抑制迟到成功通知: ${courseId}`);
                return true;
            }
            const { statusMsg, subMsg } = computeCourseInfoMessage(courseInfo);
            $.msg($.name, `✅ ${statusMsg}`, `课程: ${title}\nID: ${courseId}${subMsg}`, { "open-url": openUrl });
            return true;
        } else if (result.alreadyEnrolled) {
            forgetRetry();
            markFinished();
            clearOwnHold();
            if (!watchdogFired()) addToBlacklist(courseId);
            log("已报名，未提交请求");
            return true;
        } else if (result.skipped) {
            const reason = claimDiag.holdBlocked ? "hold"
                : result.message === "无法确认个人报名状态" ? "status"
                : "conflict";
            return retainOrFinish(reason, () => {
                if (claimDiag.holdBlocked) {
                    $.msg($.name, "报名被占位锁拦下", `课程: ${title}（${courseId}）。上次提交结果待核实，请先到我的活动确认；确认未报名且已过等待期可删除 BoxJS 的 bit_sc_apply_hold_${userId}_${courseId} 后重试。24小时内自动复查且不重复提醒。`, { "open-url": openUrl });
                } else {
                    $.msg($.name, "报名未提交", `课程: ${title}（${courseId}）。${result.message}，已保留待报名任务。24小时内自动复查且不重复提醒。`, { "open-url": openUrl });
                }
            });
        } else if (result.networkError) {
            return retainOrFinish("post", () => {
                const statusText = result.status ? `（HTTP ${result.status}）` : "";
                $.msg($.name, "报名结果待核实", `课程: ${title}（${courseId}）${statusText}。请在我的活动确认，程序不会自动重发。24小时内自动复查且不重复提醒。`, { "open-url": openUrl });
            });
        }

        // 服务端明确拒绝：终局失败，移出列表并通知（保持原行为）
        forgetRetry();
        markFinished();
        log(`❌ 报名失败: ${result.message}`);
        log(`🗑 报名失败，移除课程: ${courseId}`);
        if (!watchdogFired()) {
            $.msg($.name, "❌ 报名失败", `课程: ${title}\nID: ${courseId}\n原因: ${result.message}\n重试状态: 0`, { "open-url": openUrl });
        }
        return true;
    };

    // 包住单个任务：401 标记本轮 Token 失效；其他单项异常只保留该任务、不中断整批
    const handleDueItem = async (item) => {
        try {
            // 等待期间监控可能补齐或更新列表分值。仅接纳 score 的变化，改期、换人、删除仍停。
            if (readMinScore() > 0) {
                const latest = readSignupQueue();
                const current = latest && latest.find(row => row && String(row.id) === String(item.id) &&
                    JSON.stringify(row) === JSON.stringify({ ...item, score: row.score }));
                if (!current) return "retained";
                item = current;
            }
            const finished = await processDueItem(item);
            if (finished && !finishedRows.includes(item)) finishedRows.push(item);
            return finished ? "finished" : "retained";
        } catch (e) {
            if (e && e.status === 401) {
                tokenExpired = true;
                log(`Token 已失效(401)，任务保留待下轮: ${item && item.id}`);
                return "token-expired";
            }
            log(`⚠️ 单项处理异常，保留待下轮重试: ${item && item.id} (${e})`);
            return "retained";
        }
    };

    // 时间分类：非法/缺失时间保留本轮不处理；已到点（含约定 "0" 立即）进第一阶段，其余为未来任务
    const nowAtStart = Date.now();
    const dueItems = [];
    const futureItems = [];
    for (const item of signupList) {
        const targetTime = parseSignupTimeMs(item && item.time);
        if (!ownsSignup(item, userId)) continue;
        if (targetTime === null) {
            log(`⚠️ 时间缺失或格式错误，保留本轮不处理: ${item && item.id} (time=${item && item.time})`);
            continue;
        }
        if (targetTime === 0 || targetTime <= nowAtStart) dueItems.push(item);
        else futureItems.push({ item, targetTime });
    }
    futureItems.sort((a, b) => a.targetTime - b.targetTime);

    // 本组可服务范围：从 classification 时刻起链式等待——每一跳的间隔不超过 maxWaitTime，
    // 且总等待不超过 maxTotalWaitMs（默认 40 分钟，从 nowAtStart 起算）；超过总上限的任务
    // 保留到下一轮 cron（每 30 分钟一轮），不会在本轮无限接力下去。
    const maxTotalWaitMs = Number(CONFIG.maxTotalWaitMs) > 0 ? Number(CONFIG.maxTotalWaitMs) : 40 * 60 * 1000;
    const totalCapMs = nowAtStart + maxTotalWaitMs;
    const servableFutures = [];
    let hopCursor = nowAtStart;
    let truncatedByTotalCap = false;
    for (const f of futureItems) {
        if (f.targetTime - hopCursor > CONFIG.maxWaitTime) break;
        if (f.targetTime > totalCapMs) { truncatedByTotalCap = true; break; }
        servableFutures.push(f);
        hopCursor = Math.max(hopCursor, f.targetTime);
    }
    // 仅总上限截断（链式可达但越过 maxTotalWaitMs）才提示；间隔跳断/远期保留沿用静默留待下轮
    const cappedFutures = truncatedByTotalCap ? futureItems.slice(servableFutures.length) : [];
    if (cappedFutures.length) {
        log(`链式等待超过总上限（${Math.round(maxTotalWaitMs / 60000)}分钟），${cappedFutures.length} 个任务留待下轮重试: ${cappedFutures.map(f => (f.item && f.item.title) || (f.item && f.item.id) || "未知课程").join("、")}`);
    }
    // 统一期限：最远可服务任务 + 批量处理预算 + 缓冲，并以总等待上限为绝对上限封顶；
    // 前置耗时已包含在 nowAtStart 中，不另加固定公式。
    const furthestMs = servableFutures.length ? servableFutures[servableFutures.length - 1].targetTime : nowAtStart;
    const perTaskBudgetMs = Number(CONFIG.batchBudgetMsPerTask) > 0 ? Number(CONFIG.batchBudgetMsPerTask) : 120 * 1000;
    const bufferMs = Number(CONFIG.watchdogBufferMs) >= 0 ? Number(CONFIG.watchdogBufferMs) : 60 * 1000;
    const computedDeadlineMs = furthestMs + perTaskBudgetMs * (dueItems.length + servableFutures.length) + bufferMs;
    const runDeadlineMs = Math.min(computedDeadlineMs, totalCapMs);
    CONFIG.runDeadlineMs = runDeadlineMs;
    if (typeof CONFIG._scheduleWatchdog === "function") {
        const delay = CONFIG._scheduleWatchdog(runDeadlineMs - Date.now());
        log(`看门狗已重设，距超时 ${Math.round(delay / 1000)} 秒`);
    }
    let timedOut = false;
    const pastDeadline = () => Date.now() > runDeadlineMs;

    // 第一阶段：先处理全部已到点任务，避免队头未来任务阻塞
    for (const item of dueItems) {
        if (CONFIG.writesStopped || pastDeadline()) { timedOut = true; break; }
        if (await handleDueItem(item) === "token-expired") break;
    }

    // 第二阶段：在总期限内循环等待下一个到点任务，并串行处理同刻任务。
    let futureIdx = 0;
    while (!tokenExpired && futureIdx < servableFutures.length) {
        if (CONFIG.writesStopped || pastDeadline()) { timedOut = true; break; }
        const next = servableFutures[futureIdx];
        if (next.targetTime > Date.now()) await waitAndLog(next.targetTime, runDeadlineMs);
        if (CONFIG.writesStopped || pastDeadline()) { timedOut = true; break; }
        while (futureIdx < servableFutures.length && servableFutures[futureIdx].targetTime <= Date.now()) {
            if (CONFIG.writesStopped || pastDeadline()) { timedOut = true; break; }
            const r = await handleDueItem(servableFutures[futureIdx].item);
            futureIdx++;
            if (r === "token-expired" || timedOut) break;
        }
        if (timedOut) break;
    }
    if (missingOwner) {
        $.msg($.name, "有待报名项未执行", "旧任务没有账号记录，或与当前账号不符。原任务已保留，请在当前账号核对后重新添加。");
    }

    if (tokenExpired) {
        log("Token 已失效(401)，结束本轮，未完成任务全部保留");
        $.msg($.name, "❌ Token 已失效", "登录状态已过期，请在第二课堂重新登录 后再报名", { "open-url": openUrl });
    }

    finishSignupRows(finishedRows, token);
    CONFIG._flushFinishedRows = null;
    if (cappedFutures.length && !tokenExpired && !CONFIG._watchdogFired) {
        const cappedTitles = cappedFutures.map(f => (f.item && f.item.title) || (f.item && f.item.id) || "未知课程").join("、");
        $.msg($.name, "部分任务留待下轮", `${cappedFutures.length} 个任务超过本轮等待总上限，已保留待报名列表：${cappedTitles}。将在下一轮定时（约30分钟内）重试。`, { "open-url": openUrl });
    }
    if (timedOut && !tokenExpired && !CONFIG._watchdogFired) {
        $.msg($.name, "⏱ 脚本超时", "已完成报名已保存，未执行任务保留待下轮", { "open-url": openUrl });
    }
    return;
}
async function waitAndLog(targetTime, deadlineMs) {
    while (!CONFIG.writesStopped) {
        const now = Date.now();
        if (deadlineMs && now > deadlineMs) break;
        const remaining = targetTime - now;

        if (remaining <= 0) break;

        console.log(`[Running] 等待报名... 剩余 ${Math.round(remaining / 1000)} 秒`);

        let waitTime = Math.min(remaining, CONFIG.checkInterval);
        if (deadlineMs) waitTime = Math.min(waitTime, Math.max(0, deadlineMs - now));
        await new Promise(r => setTimeout(r, waitTime));
    }
}

// 解析占位锁值里的认领时间戳（毫秒）。锁值格式保持不变：claimSignup 写入纯文本
// "<ms>:<随机串>"（与监控侧一致，监控侧只判非空与 release 时等值比较，从不解析内容），
// 因此监控侧写入的锁也能被这里解析；JSON {"t":<ms>} 仅作兼容读取。无时间戳视为最旧（0）。
function parseSignupHoldTimestamp(value) {
    if (!value) return 0;
    const text = String(value).trim();
    if (text.startsWith("{")) {
        try {
            const parsed = JSON.parse(text);
            const t = Number(parsed && parsed.t);
            return Number.isFinite(t) && t > 0 ? t : 0;
        } catch (_) { return 0; }
    }
    const match = text.match(/^(\d{10,})(?::|$)/);
    return match ? Number(match[1]) : 0;
}

// 已有占位锁表示上次提交结果未知。无论锁龄多久、预检是否显示未报名，都不删除、不自动重发。
// 确证成功或确证已报名的路径会另行释放。要重试必须由用户删除 BoxJS 里的该锁。
function tryRecoverStaleSignupHold(courseId, userId, diag) {
    const key = "bit_sc_apply_hold_" + userId + "_" + courseId;
    let existing = "";
    try { existing = $.getdata(key) || ""; } catch (_) {
        if (diag) diag.holdBlocked = true;
        return false;
    }
    if (!existing) return true;
    if (diag) diag.holdBlocked = true;
    log(`占位锁仍在，结果未知，不自动重发: ${courseId}`);
    return false;
}

async function getMyCourses(headers) {
    const pageSize = 20;
    const maxPages = 20;
    const seen = new Set();
    const courses = [];
    let fetchedRaw = 0;
    const pageUrl = (page) => {
        let url = CONFIG.myListUrl;
        url = /[?&]page=\d+/.test(url)
            ? url.replace(/([?&]page=)\d+/, `$1${page}`)
            : `${url}${url.includes("?") ? "&" : "?"}page=${page}`;
        if (!/[?&]check_status=/.test(url)) url += `${url.includes("?") ? "&" : "?"}check_status=0`;
        if (!/[?&]limit=/.test(url)) url += "&limit=20";
        return url;
    };

    for (let page = 1; page <= maxPages; page++) {
        // 前置每页续期看门狗：分页累计耗时可超过初始 preambleBudgetMs，续期后分类 deadline 再统一重设
        if (typeof CONFIG._scheduleWatchdog === "function") {
            CONFIG._scheduleWatchdog(CONFIG.preambleBudgetMs || 5 * 60 * 1000);
        }
        let res;
        try {
            res = await httpGet(pageUrl(page), headers);
        } catch (e) {
            // 401（Token 失效）上抛给 main 统一处理，不吞成空数组误判；其余异常保持容错
            if (e && e.status === 401) throw e;
            console.log("获取我的课程失败: " + e);
            break;
        }
        if (!res || Number(res.code) === 401 || res.message === "Unauthenticated." || res.msg === "Unauthenticated.") {
            if (res && (Number(res.code) === 401 || res.message === "Unauthenticated." || res.msg === "Unauthenticated.")) {
                const err = new Error("HTTP 401");
                err.status = 401;
                throw err;
            }
            break;
        }
        if (!res.data || !Array.isArray(res.data.items)) break;
        if (res.data.items.length === 0) break;
        fetchedRaw += res.data.items.length;

        for (const c of res.data.items) {
            const key = c && c.course_id != null ? String(c.course_id) : c && c.id != null ? String(c.id) : null;
            if (key !== null) {
                if (seen.has(key)) continue;
                seen.add(key);
            }
            courses.push(c);
        }

        const total = Number(res.data.total);
        if (Number.isFinite(total) && total > 0) {
            // 按原始累计条数判断，服务端把 limit 钳制为更小时也不会漏数据
            if (fetchedRaw >= total) break;
        } else if (res.data.items.length < pageSize) {
            break;
        }
    }
    return courses;
}
async function getCourseInfo(courseId, headers) {
    const url = `${CONFIG.infoUrl}/${courseId}`;
    try {
        const data = await httpGet(url, headers);
        if (data && Number(data.code) === 200 && data.data && typeof data.data === "object") {
            const detailId = data.data.id != null ? data.data.id : data.data.course_id;
            if (detailId == null || String(detailId) !== String(courseId)) return null;
            return data.data;
        }
    } catch (e) {
        console.log(`获取课程详情失败: ${e}`);
    }
    return null;
}
// 将富文本/HTML 正文转成纯文本，避免标签或实体导致关键词漏匹配
function stripHtmlToText(value) {
    if (value == null) return "";
    if (Array.isArray(value)) {
        return value.map(stripHtmlToText).filter(Boolean).join("\n");
    }
    if (typeof value === "object") {
        for (const key of ["html", "content", "text", "value", "detail"]) {
            if (value[key] != null) return stripHtmlToText(value[key]);
        }
        return "";
    }
    return String(value)
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
        .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, "\n")
        .replace(/<[^>]+>/g, "")
        .replace(/&nbsp;|&#160;|&#xa0;/gi, " ")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#0?39;|&apos;/gi, "'")
        .replace(/&amp;/gi, "&")
        .replace(/[ \t\r\f\v]+/g, " ")
        .replace(/ *\n+ */g, "\n")
        .trim();
}

const COURSE_BODY_FIELDS = [
    "body", "detail", "content", "description", "intro",
    "course_detail", "course_content", "activity_detail", "activity_content",
    "summary", "remark"
];

function collectCourseTextFields(source, scope) {
    if (!source || typeof source !== "object") return [];
    const keys = scope === "title"
        ? ["title", "transcript_name"]
        : scope === "place"
            ? ["time_place", "activity_address", "sign_in_address"]
            : [...COURSE_BODY_FIELDS, "complate_comment"];
    const fields = [];
    for (const key of keys) {
        if (!(key in source)) continue;
        const text = stripHtmlToText(source[key]);
        if (text) fields.push({ field: key, text });
    }
    return fields;
}

function findKeywordInFields(fields, keywords) {
    for (const { field, text } of fields) {
        const keyword = keywords.find(kw => text.includes(kw));
        if (keyword) return { keyword, field };
    }
    // 空白回退：关键词被段落分隔拆开（如 "研讨\n会"）时，去掉空白再匹配
    for (const { field, text } of fields) {
        const squeezedText = String(text).replace(/\s+/g, "");
        const keyword = keywords.find(kw => squeezedText.includes(String(kw).replace(/\s+/g, "")));
        if (keyword) return { keyword, field };
    }
    return null;
}

// 仅放行已审核发布（approval_status=1）的活动；字段缺失时保持兼容
function isCourseApproved(course) {
    if (!course || typeof course !== "object") return false;
    if (course.approval_status !== undefined && course.approval_status !== null && course.approval_status !== "") {
        if (Number(course.approval_status) !== 1) return false;
    }
    if (course.status !== undefined && course.status !== null && course.status !== "") {
        if (Number(course.status) === 0) return false;
    }
    return true;
}

// 已入队的课程到点也认栏目黑名单。配置坏了或详情没有栏目时不提交，只保留复查。
function autoCategoryBlacklistSkip(detail) {
    const raw = String($.getdata("bit_sc_auto_blacklist_categories") || "").trim();
    if (!raw || raw === "[]") return null;
    let items;
    try {
        if (raw.startsWith("[")) {
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) return "详情待核实";
            items = parsed;
        } else {
            items = raw.split(/[,，]/).map(s => s.trim()).filter(Boolean);
        }
    } catch (_) { return "详情待核实"; }
    const ids = new Set();
    const names = new Set();
    for (const it of items) {
        const s = String(it == null ? "" : it).trim();
        if (!s) continue;
        names.add(s);
        if (/^\d+$/.test(s)) ids.add(String(parseInt(s, 10)));
    }
    if (!ids.size && !names.size) return null;
    const index = detail && detail.transcript_index;
    const catId = detail && detail.transcript_index_id != null ? detail.transcript_index_id
        : index && index.id != null ? index.id : null;
    const catName = detail && (detail.transcript_name || (index && index.transcript_name) || "");
    if (catId == null && !catName) return "详情待核实";
    const namesById = { 1: "理想信念", 2: "科学素养", 3: "社会贡献", 4: "团队协作", 5: "文化互鉴", 6: "健康生活" };
    if (catId != null && ids.has(String(parseInt(catId, 10)))) {
        return "栏目黑名单[" + (namesById[Number(catId)] || catId) + "]";
    }
    if (catName && names.has(String(catName))) return "栏目黑名单[" + catName + "]";
    return null;
}

// 到点先按 ID 和队列保存的列表分值过滤。通过后再拉详情核验审批和标题、正文、地点。
// 队列旧标题可能已被改名，不拉详情就下结论会漏检（改成黑名单标题）或误杀（改回正常标题）。
// 返回分类（与监控侧文案一致）：null=可报名；"详情待核实"=瞬时失败保留复查；
// "详情无法核实：<原因>"=结构性终局移出；"未审核活动"/"…黑名单[…]"=命中类终局移出。
// 判断顺序：先命中类（审批、标题/正文/地点命中），后缺失类逐 scope 判断。401 抛出走 Token 失效收尾。
async function shouldSkipBlacklistedSignup(courseId, title, headers, listScore) {
    const idStr = String(courseId);
    if (signupIdBlocked(idStr)) return "ID黑名单";
    const minScore = readMinScore();
    if (minScore !== 0) {
        const score = parseActivityScore(listScore);
        if (minScore === null || score === null) return "列表分值待核实";
        if (score < minScore) return `分值黑名单[${score} < ${minScore}]`;
    }
    const titles = String($.getdata(CONFIG.blacklistKeywordsKey) || "").split(/[,，]/).map(s => s.trim()).filter(Boolean);
    const bodies = String($.getdata(CONFIG.blacklistBodyKeywordsKey) || "").split(/[,，]/).map(s => s.trim()).filter(Boolean);
    const places = String($.getdata(CONFIG.blacklistPlaceKeywordsKey) || "").split(/[,，]/).map(s => s.trim()).filter(Boolean);
    if (!headers) return "详情待核实";
    let resp;
    try {
        const infoBase = CONFIG.infoUrl || "https://qcbldekt.bit.edu.cn/api/course/info";
        resp = await httpGet(`${infoBase}/${idStr}`, headers);
    } catch (e) {
        if (e && e.status === 401) throw e;
        return "详情待核实";
    }
    const codeNum = resp ? Number(resp.code) : NaN;
    const rawMsg = resp ? (resp.message != null ? resp.message : resp.msg) : "";
    const msgText = typeof extractBackendMessage === "function"
        ? extractBackendMessage(resp, "")
        : (typeof rawMsg === "string" ? rawMsg : String(rawMsg || ""));
    if (codeNum === 401 || msgText === "Unauthenticated." || rawMsg === "Unauthenticated.") {
        const err = new Error("HTTP 401");
        err.status = 401;
        throw err;
    }
    if (codeNum === -1 || msgText.includes("不存在")) return "详情无法核实：记录不存在";
    if (!resp || codeNum !== 200 || !resp.data || typeof resp.data !== "object") {
        if (codeNum === 200) return "详情无法核实：缺少详情数据";
        return "详情待核实";
    }
    const detail = resp.data;
    const detailId = detail.id != null ? detail.id : detail.course_id;
    if (!["string", "number"].includes(typeof detailId) || String(detailId) !== idStr) {
        return "详情无法核实：详情id不匹配";
    }
    const categorySkip = autoCategoryBlacklistSkip(detail);
    if (categorySkip) return categorySkip;
    if (!isCourseApproved(detail)) return "未审核活动";
    if (titles.length > 0) {
        const hit = findKeywordInFields(collectCourseTextFields(detail, "title"), titles);
        if (hit) return `标题黑名单[${hit.keyword}]`;
    }
    if (bodies.length > 0) {
        const hit = findKeywordInFields(collectCourseTextFields(detail, "body"), bodies);
        if (hit) return `正文黑名单[${hit.keyword}]`;
    }
    if (places.length > 0) {
        const hit = findKeywordInFields(collectCourseTextFields(detail, "place"), places);
        if (hit) return `地点黑名单[${hit.keyword}]`;
    }
    if (titles.length > 0 && !collectCourseTextFields(detail, "title").length) return "详情无法核实：缺少标题字段";
    if (bodies.length > 0 && !collectCourseTextFields(detail, "body").some(f => !["summary", "remark"].includes(f.field))) return "详情无法核实：缺少正文字段";
    if (places.length > 0 && !collectCourseTextFields(detail, "place").length) return "详情无法核实：缺少地点字段";
    return null;
}

// 接口只读；确认不到状态时不提交报名。
async function getPersonalEnrollment(courseId, headers) {
    if (!["string", "number"].includes(typeof courseId)) return null;
    const id = String(courseId);
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return null;
    try {
        const result = await httpGet(
            `https://qcbldekt.bit.edu.cn/api/course/status?course_id=${id}`, headers,
        );
        const data = result?.data;
        const codeNum = Number(result?.code);
        if (codeNum === 401 || result?.message === "Unauthenticated." || result?.msg === "Unauthenticated.") {
            const err = new Error("HTTP 401");
            err.status = 401;
            throw err;
        }
        if (codeNum !== 200 || !["string", "number"].includes(typeof data?.course_id) ||
            String(data.course_id) !== id ||
            typeof data?.is_apply !== "boolean") return null;
        return data.is_apply;
    } catch (e) {
        // 401 上抛带 status 的错误，让 main 能区分 Token 失效并整轮保留任务
        if (e && e.status === 401) throw e;
        return null;
    }
}
// 从失败响应体提取后端 message（兼容已解析对象 / JSON 字符串 / 纯文本；与监控侧 extractBackendMessage 等价）
function extractBackendMessage(body, fallback) {
    let msg = "";
    if (body && typeof body === "object") {
        msg = body.message || body.msg || "";
    } else if (typeof body === "string" && body.trim()) {
        try {
            const parsed = JSON.parse(body);
            if (parsed && typeof parsed === "object") msg = parsed.message || parsed.msg || "";
        } catch (_) {}
        if (!msg) msg = body;
    }
    msg = String(msg || "").trim();
    return msg || fallback;
}

async function autoSignup(courseId, headers, beforePost) {
    const enrollment = await getPersonalEnrollment(courseId, headers); // 401 在此上抛，由 main 统一结束本轮
    if (enrollment !== false) {
        return {
            success: false, skipped: true, alreadyEnrolled: enrollment === true,
            message: enrollment === true ? "已报名" : "无法确认个人报名状态",
        };
    }
    const body = {
        course_id: parseInt(courseId),
        template_id: CONFIG.templateId
    };

    const options = {
        url: CONFIG.applyUrl,
        headers: headers,
        body: JSON.stringify(body),
        method: "POST"
    };

    // enrollment===false 只说明这次预检没看到报名。已有占位锁时 beforePost 不得据此重发。
    const release = beforePost && beforePost({ allowRecoverStaleHold: true });
    if (!release) return {
        success: false, skipped: true, message: "账号、队列或安全设置变化，或上次提交待核实；未发起报名"
    };
    const isDefinitive4xx = (s) => Number.isInteger(s) && s >= 400 && s < 500 &&
        s !== 401 && s !== 408 && s !== 409 && s !== 429;
    // 信封 401 先释放再抛错、catch 里还会再走释放分支：内部只允许真正释放一次
    let releasedOnce = false;
    const releaseOnce = () => { if (releasedOnce) return; releasedOnce = true; release(); };
    try {
        const result = await httpPost(options, CONFIG.requestTimeoutMs, 0);
        const codeNum = Number(result?.code);
        const envelopeMsg = extractBackendMessage(result, "");
        if (codeNum === 401 || envelopeMsg === "Unauthenticated.") {
            releaseOnce();
            const error = new Error("登录失效");
            error.status = 401;
            throw error;
        }
        if (codeNum === 200) {
            // 成功即立即释放占位锁：后续记黑名单等收尾失败不再连带锁残留（release 可安全重复调用）
            try { releaseOnce(); } catch (_) {}
            return { success: true, message: envelopeMsg || "报名成功", release };
        }
        if (isDefinitive4xx(codeNum)) {
            releaseOnce();
            const msg = envelopeMsg || "报名被拒绝";
            return { success: false, status: codeNum, message: `HTTP ${codeNum}：${msg}` };
        }
        // HTTP 200 信封其余 code（5xx/408/409/429 等）：结果未知，保留占位不重发，status 带上 code 数值
        const statusVal = Number.isInteger(codeNum) ? codeNum : null;
        const statusText = statusVal != null ? `（HTTP ${statusVal}）` : "";
        return { success: false, networkError: true, status: statusVal, message: `请求结果未知${statusText}，请核对我的活动；不会自动重发` };
    } catch (e) {
        if (e && e.status === 401) {
            releaseOnce();
            throw e;
        }
        if (e && isDefinitive4xx(e.status)) {
            releaseOnce();
            const msg = extractBackendMessage(e.body, e.message || "报名被拒绝");
            return { success: false, status: e.status, message: `HTTP ${e.status}：${msg}` };
        }
        const statusText = e && Number.isInteger(e.status) ? `（HTTP ${e.status}）` : "";
        return { success: false, networkError: true, status: e && e.status ? e.status : null, message: `请求结果未知${statusText}，请核对我的活动；不会自动重发` };
    }
}
function httpGet(url, headers, timeout = CONFIG.requestTimeoutMs, retries = CONFIG.requestRetries) {
    return httpRequestWithRetry("GET", { url, headers }, timeout, retries);
}

function httpPost(options, timeout = CONFIG.requestTimeoutMs, retries = CONFIG.requestRetries) {
    return httpRequestWithRetry("POST", options, timeout, retries);
}

function httpRequestWithRetry(method, options, timeout, retries) {
    return new Promise((resolve, reject) => {
        const sender = method === "GET" ? $.get.bind($) : $.post.bind($);

        const attempt = (remaining, statusRetried = false) => {
            const req = Object.assign({}, options || {});
            req.timeout = timeout;
            sender(req, (err, resp, data) => {
                if (err) {
                    if (method === "GET" && remaining > 0) {
                        log(`[http${method}] 请求失败，重试中(剩余${remaining}次): ${err}`);
                        setTimeout(() => attempt(remaining - 1, statusRetried), 800);
                        return;
                    }
                    reject(err);
                    return;
                }

                const status = Number(resp && (resp.statusCode ?? resp.status));
                if (!Number.isInteger(status) || status < 200 || status >= 300) {
                    if (method === "GET" && remaining > 0 && !statusRetried &&
                        (status === 408 || status === 429 || status === 502 || status === 503)) {
                        log(`[http${method}] HTTP ${status}，重试一次(剩余${remaining}次)`);
                        setTimeout(() => attempt(remaining - 1, true), 800);
                        return;
                    }
                    // 非 2xx 携带 status/body 拒绝（401 不重试），供上层区分
                    const err = new Error(`HTTP ${status}`);
                    err.status = status;
                    if (typeof data === "string") {
                        try { err.body = JSON.parse(data); } catch (_) { err.body = data; }
                    } else {
                        err.body = data;
                    }
                    reject(err);
                    return;
                }
                try { resolve(JSON.parse(data)); }
                catch (e) { resolve(data); }
            });
        };

        attempt(retries);
    });
}

function computeCourseInfoMessage(courseInfo) {
    if (!courseInfo || typeof courseInfo !== "object") {
        return { statusMsg: '报名成功', subMsg: '' };
    }
    // 优先级：sign_status 映射 > sign_status_label > status_label；始终保留“报名成功”前缀
    const signStatusLabels = { 1: '未开始', 2: '进行中', 3: '已结束' };
    let statusMsg = '报名成功';
    const mapped = courseInfo.sign_status != null ? signStatusLabels[Number(courseInfo.sign_status)] : null;
    const labelText = (v) => (typeof v === 'string' && v.trim()) ? v.trim() : null;
    if (mapped) {
        statusMsg = `报名成功（${mapped}）`;
    } else if (labelText(courseInfo.sign_status_label)) {
        statusMsg = `报名成功（${labelText(courseInfo.sign_status_label)}）`;
    } else if (labelText(courseInfo.status_label)) {
        statusMsg = `报名成功（${labelText(courseInfo.status_label)}）`;
    }
    let subMsg = '';
    // 时间段仅在字段真实存在（起止俱全）时拼接，不编造签到窗口
    if (courseInfo.sign_in_start_time && courseInfo.sign_in_end_time) {
        subMsg += `\n⏰ 签到: ${courseInfo.sign_in_start_time} - ${courseInfo.sign_in_end_time}`;
    }
    if (courseInfo.sign_out_start_time && courseInfo.sign_out_end_time) {
        subMsg += `\n⏰ 签退: ${courseInfo.sign_out_start_time} - ${courseInfo.sign_out_end_time}`;
    }
    return { statusMsg, subMsg };
}
async function getUserIdFromApi(headers) {
    try {
        const auth = headers && headers.Authorization ? headers.Authorization : "";
        if (!auth) return "";
        const r = await httpGet("https://qcbldekt.bit.edu.cn/api/user/info", { Authorization: auth });
        // 401 与 getMyCourses 对齐上抛（不再吞成空字符串）：由 main 走 Token 失效收尾保留任务
        if (Number(r?.code) === 401 || r?.message === "Unauthenticated." || r?.msg === "Unauthenticated.") {
            const err = new Error("HTTP 401");
            err.status = 401;
            throw err;
        }
        if (Number(r?.code) === 200 && isSignupId(r.data?.id)) {
            return String(r.data.id);
        }
    } catch (e) {
        if (e && e.status === 401) throw e;
        log(`获取 user_id 失败: ${e}`);
    }
    return "";
}

// Env Polyfill
function Env(t, e) {
    class s {
        constructor(t) {
            this.env = t
        }
    }
    function fetchError(t) {
        if (typeof t === "string") return t ? t : "UndefinedError";
        if (t && typeof t === "object") {
            const err = t.error;
            if (err != null && err !== "") return err;
        }
        return "UndefinedError";
    }
    return new class {
        constructor(t) {
            this.name = t, this.logs = [], this.isSurge = !1, this.isQuanX = "undefined" != typeof $task, this.isLoon = !1
        }
        getdata(t) {
            let e = this.getval(t);
            if (/^@/.test(t)) {
                const [, s, i] = /^@(.*?)\.(.*?)$/.exec(t), r = s ? this.getval(s) : "";
                if (r) try {
                    const t = JSON.parse(r);
                    e = t ? this.getval(i, t) : null
                } catch (t) {
                    e = ""
                }
            }
            return e
        }
        setdata(t, e) {
            let s = !1;
            if (/^@/.test(e)) {
                const [, i, r] = /^@(.*?)\.(.*?)$/.exec(e), o = this.getval(i), h = i ? "null" === o ? null : o || "{}" : "{}";
                try {
                    const e = JSON.parse(h);
                    this.setval(r, t, e), s = !0, this.setval(i, JSON.stringify(e))
                } catch (e) {
                    const o = {};
                    this.setval(r, t, o), s = !0, this.setval(i, JSON.stringify(o))
                }
            } else s = this.setval(t, e);
            return s
        }
        getval(t) {
            return this.isQuanX ? $prefs.valueForKey(t) : ""
        }
        setval(t, e) {
            return this.isQuanX ? $prefs.setValueForKey(t, e) : ""
        }
        msg(e = t, s = "", i = "", r) {
            if (this.isQuanX) {
                if (typeof $notify === 'function') {
                    $notify(e, s, i, r)
                } else {
                    console.log(`[notify] ${e} | ${s} | ${i}`)
                }
            }
        }
        get(t, e = (() => {})) {
            this.isQuanX && ("string" == typeof t && (t = {
                url: t
            }), t.method = "GET", $task.fetch(t).then(t => {
                e(null, t, t.body)
            }, t => e(fetchError(t), null, null)))
        }
        post(t, e = (() => {})) {
            this.isQuanX && ("string" == typeof t && (t = {
                url: t
            }), t.method = "POST", $task.fetch(t).then(t => {
                e(null, t, t.body)
            }, t => e(fetchError(t), null, null)))
        }
        done(t = {}) {
            this.isQuanX && $done(t)
        }
    }(t, e)
}

// 将课程ID添加到黑名单（局部实现，使用 CONFIG.blacklistKey）
function addToBlacklist(courseId) {
    try {
        const blacklistStr = $.getdata(CONFIG.blacklistKey) || "";
        let blacklist = [];
        const trimmed = String(blacklistStr).trim();
        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
            try {
                const arr = JSON.parse(trimmed);
                if (Array.isArray(arr)) blacklist = arr.map(x => String(x).trim()).filter(Boolean);
            } catch {
                blacklist = trimmed.split(/[,，]/).map(id => id.trim()).filter(id => id);
            }
        } else {
            blacklist = trimmed.split(/[,，]/).map(id => id.trim()).filter(id => id);
        }

        const courseIdStr = String(courseId).trim();
        if (blacklist.includes(courseIdStr)) {
            console.log(`[signup] 课程 ${courseIdStr} 已在黑名单中，无需重复添加`);
            return "\n📝 已在黑名单中";
        }

        blacklist.push(courseIdStr);
        $.setdata(blacklist.join(","), CONFIG.blacklistKey);
        console.log(`[signup] 已将课程 ${courseIdStr} 添加到黑名单`);
        return "\n📝 已自动添加到黑名单";
    } catch (e) {
        console.log(`[signup] 添加黑名单失败: ${e}`);
        return "\n⚠️ 添加黑名单失败";
    }
}
