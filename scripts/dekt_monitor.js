/*
 * 脚本名称：北理工第二课堂监控
 * 作者：Gemini for User
 * 描述：定时监控第二课堂的新活动，支持筛选和自动报名（捡漏）。
 * 
 * [task_local]
 * 30 8-22/2 * * * https://github.com/Bigzhangbig/bit-quanx/raw/refs/heads/main/scripts/dekt_monitor.js, tag=第二课堂监控, enabled=true
 * */

const $ = new Env("北理工第二课堂");

// 统一时间戳日志工具
function _nowTs() {
    const d = new Date();
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}
function log(...args) {
    console.log(`[${_nowTs()}]`, ...args);
}

let _isFinished = false;
function finishOnce(payload = {}) {
    if (_isFinished) return;
    _isFinished = true;
    $.done(payload);
}

log("加载脚本: 北理工第二课堂监控");

// 配置项
const CONFIG = {
    // BoxJS/Store Keys
    tokenKey: "bit_sc_token",
    cacheKey: "bit_sc_cache", // 用来存上一次的最新课程ID
    debugKey: "bit_sc_debug", // 调试模式开关
    pickupKey: "bit_sc_pickup_mode", // 捡漏模式开关
    notifyNoUpdateKey: "bit_sc_notify_no_update", // 无更新通知开关
    delayKey: "bit_sc_random_delay", // 随机延迟 Key
    signupListKey: "bit_sc_signup_list", // 待报名列表 Key
    unverifiedKey: "bit_sc_unverified", // 待核实/已处理集合 Key（JSON {p:[待核实],h:[已处理]}；缺省 "{}"）
    filterCollegeKey: "bit_sc_filter_college",
    filterGradeKey: "bit_sc_filter_grade",
    filterTypeKey: "bit_sc_filter_type",
    filterAutoBlacklistCategoriesKey: "bit_sc_auto_blacklist_categories", // 自动报名栏目黑名单 Key
    unenrollCourseIdKey: "bit_sc_unenroll_course_id", // 取消报名课程ID Key (已弃用原 signupCourseIdKey)
    lastSignupKey: "bit_sc_last_signup", // 最后成功报名课程 Key (存为 JSON 对象 {id,title,time,user_id})
    blacklistKey: "bit_sc_blacklist", // 黑名单 Key (逗号分隔)
    minScoreKey: "bit_sc_min_score", // 自动报名最低分值，只认活动列表的 score
    blacklistKeywordsKey: "bit_sc_blacklist_keywords", // 标题黑名单关键词 Key (逗号分隔)
    blacklistBodyKeywordsKey: "bit_sc_blacklist_body_keywords", // 正文黑名单关键词 Key (逗号分隔)
    blacklistPlaceKeywordsKey: "bit_sc_blacklist_place_keywords", // 地点黑名单关键词 Key (逗号分隔)
    
    // 栏目ID映射
    categories: [
        { id: 1, name: "理想信念" },
        { id: 2, name: "科学素养" },
        { id: 3, name: "社会贡献" },
        { id: 4, name: "团队协作" },
        { id: 5, name: "文化互鉴" },
        { id: 6, name: "健康生活" }
    ],
    statusMap: {
        1: "未开始",
        2: "进行中",
        3: "已结束"
    },
    scriptMaxRuntimeMs: 90000, // 整轮上限 90 秒
    requestTimeoutMs: 15000,
    requestRetries: 1,
    holdRecoveryMs: 10 * 60 * 1000, // 已停用：结果未知的占位锁不再按锁龄回收重发
    // 报名接口
    applyUrl: "https://qcbldekt.bit.edu.cn/api/course/apply",
    // 固定的 Template ID
    templateId: "2GNFjVv2S7xYnoWeIxGsJGP1Fu2zSs28R6mZI7Fc2kU"
};

// 脚本入口
(async () => {
    let watchdogTimer = null;
    try {
        if (CONFIG.scriptMaxRuntimeMs <= 0) {
            await checkCourses();
            return;
        }
        await Promise.race([
            checkCourses(),
            new Promise((_, reject) => {
                watchdogTimer = setTimeout(() => {
                    CONFIG.writesStopped = true;
                    reject(new Error(`脚本运行超时(${CONFIG.scriptMaxRuntimeMs}ms)`));
                }, CONFIG.scriptMaxRuntimeMs);
            })
        ]);
    } catch (e) {
        // 看门狗/异常收尾：同步落盘已推进进度（优先于通知失败原因）
        let unprocessedCats = '';
        try {
            if (typeof CONFIG._flushProgress === 'function') unprocessedCats = CONFIG._flushProgress() || '';
        } catch (_) {}
        let openUrl = "weixin://";
        try {
            const dynamicUrl = await getWechatJumpLink();
            if (dynamicUrl) openUrl = dynamicUrl;
        } catch (_) {}
        console.log(`[monitor] 未捕获异常: ${e}`);
        const errText = String(e);
        const isTimeout = errText.includes("脚本运行超时");
        const bodyText = unprocessedCats ? `${errText}\n未处理栏目：${unprocessedCats}` : errText;
        $.msg(isTimeout ? "⏱ 监控超时已中断" : "❌ 监控脚本异常", "", bodyText, { "open-url": openUrl });
    } finally {
        if (watchdogTimer) clearTimeout(watchdogTimer);
        CONFIG._deadlineMs = null;
        finishOnce();
    }
})();

// 监控逻辑 (运行在 Task 模式)
async function checkCourses() {
    const checkStartMs = Date.now();
    // 看门狗预算：deadline 供 httpRequestWithRetry 在每次请求前检查/收缩超时；checkCourses 内各循环点主动检查提前收尾
    const maxRuntimeMs = Number(CONFIG.scriptMaxRuntimeMs);
    const deadlineMs = maxRuntimeMs > 0 ? checkStartMs + maxRuntimeMs : null;
    CONFIG._deadlineMs = deadlineMs;
    function budgetLeftMs() { return deadlineMs === null ? Infinity : deadlineMs - Date.now(); }
    function overBudget() { return budgetLeftMs() <= 2000; }
    // 看门狗收尾状态须在任何可能挂死的请求（getUserId/checkSignupList）之前就绪：
    // _flushProgress 落盘已推进进度并发送已累积的新课通知（发送后清空防重发），返回未处理栏目名
    let notifyMsg = "";
    let hasUpdate = false;
    let openUrl = null;
    const runState = { nextCatIndex: 0, finalizeCurrent: null };
    let cacheForFlush = null;
    let persistUnverifiedForFlush = null;
    function flushCollectedNotices() {
        if (hasUpdate && notifyMsg) {
            try { $.msg("🆕 发现新课程", "", notifyMsg, { "open-url": openUrl || "weixin://" }); } catch (e) { console.log(`[Monitor] 累积通知发送失败: ${e}`); }
        }
        notifyMsg = "";
        hasUpdate = false;
    }
    CONFIG._flushProgress = () => {
        try {
            if (runState.finalizeCurrent) runState.finalizeCurrent({ watchdog: true });
            if (persistUnverifiedForFlush) { try { persistUnverifiedForFlush(); } catch (_) {} }
            if (cacheForFlush) { try { $.setdata(JSON.stringify(cacheForFlush), CONFIG.cacheKey); } catch (_) {} }
            flushCollectedNotices();
            return CONFIG.categories.slice(runState.nextCatIndex).map(c => c.name).join('、');
        } catch (_) { return ''; }
    };
    const policy = signupPolicy();
    const minScore = readMinScore();
    if (minScore === null) {
        $.msg("自动报名最低分值有误", "", "请在 BoxJS 用滑块选择 0～8 分，0 表示不限制。本轮已暂停，待报名列表保持不变。");
        return;
    }
    const originalQueue = readSignupQueue();
    const queuedIds = new Set((originalQueue || []).filter(Boolean).map(row => String(row.id)));
    const token = $.getdata(CONFIG.tokenKey);
    const isDebug = String($.getdata(CONFIG.debugKey) || "false").trim().toLowerCase() === "true";
    const isPickupMode = String($.getdata(CONFIG.pickupKey) || "false").trim().toLowerCase() === "true";
    const isNotifyNoUpdate = String($.getdata(CONFIG.notifyNoUpdateKey) || "false").trim().toLowerCase() === "true";
    const randomDelay = parseInt($.getdata(CONFIG.delayKey) || "0");
    
    // 动态获取微信小程序跳转链接，失败时直接跳转微信
    try {
        const dynamicUrl = await getWechatJumpLink();
        if (dynamicUrl) {
            openUrl = dynamicUrl;
        } else {
            openUrl = "weixin://"; // 获取失败，直接跳转微信
        }
    } catch (e) {
        console.error('获取动态链接失败，直接跳转微信:', e);
        openUrl = "weixin://"; // 发生错误，直接跳转微信
    }
    
    // 获取筛选配置
    const filterCollege = $.getdata(CONFIG.filterCollegeKey) || "不限";
    const filterGrade = $.getdata(CONFIG.filterGradeKey) || "不限";
    const filterType = $.getdata(CONFIG.filterTypeKey) || "不限";
    // 自动报名/捡漏栏目黑名单配置（BoxJS 多选）：空或多选结果（CSV 或 JSON 数组）
    // 读取黑名单配置（仅使用新键 bit_sc_auto_blacklist_categories）
    const filterAutoBlacklistCategoriesRaw = $.getdata(CONFIG.filterAutoBlacklistCategoriesKey) || "";

    // 解析自动报名栏目黑名单（支持 ID 或名称），
    // blacklistAutoCategoryIds/Names 为空数组表示无黑名单（允许所有栏目自动报名）
    let categoriesVerified = true;
    let blacklistAutoCategoryIds = [];
    let blacklistAutoCategoryNames = [];
    try {
        if (filterAutoBlacklistCategoriesRaw && filterAutoBlacklistCategoriesRaw.trim()) {
            let items = [];
            const raw = filterAutoBlacklistCategoriesRaw.trim();
            if (raw.startsWith('[')) {
                items = JSON.parse(raw);
            } else if (Array.isArray(filterAutoBlacklistCategoriesRaw)) {
                items = filterAutoBlacklistCategoriesRaw;
            } else if (/[,，]/.test(raw)) {
                items = raw.split(/[,，]/).map(s => s.trim()).filter(s => s);
            } else {
                items = [raw];
            }

            // Normalize into ID list and name list
            for (const it of items) {
                if (it === null || it === undefined) continue;
                const s = String(it).trim();
                if (s === '') continue;
                const n = parseInt(s, 10);
                if (!Number.isNaN(n)) {
                    blacklistAutoCategoryIds.push(n);
                }
                // always keep the raw string name as well (for backward compatibility)
                blacklistAutoCategoryNames.push(s);
            }
        }
    } catch (e) {
        console.log(`[Debug] 解析自动报名栏目黑名单失败: ${e}`);
        categoriesVerified = false;
    }
    // Debug 输出解析结果，帮助排查用户输入格式
    try {
        if (isDebug) {
            console.log(`[Debug] 自动报名栏目黑名单解析: ids=${JSON.stringify(blacklistAutoCategoryIds)}, names=${JSON.stringify(blacklistAutoCategoryNames)}`);
        }
    } catch (e) {
        console.log(`[Debug] 打印黑名单解析结果失败: ${e}`);
    }
    
    // 获取黑名单(ID)
    const blacklistStr = $.getdata(CONFIG.blacklistKey) || "";
    const blacklist = blacklistStr.split(/[,，]/).map(id => id.trim()).filter(id => id); // 支持中英文逗号

    // 获取黑名单关键词（标题与正文/地点分开配置，避免正文宽泛词误伤）
    const blacklistKeywordsStr = $.getdata(CONFIG.blacklistKeywordsKey) || "";
    const blacklistKeywords = blacklistKeywordsStr.split(/[,，]/).map(kw => kw.trim()).filter(kw => kw); // 支持中英文逗号
    const blacklistBodyKeywordsStr = $.getdata(CONFIG.blacklistBodyKeywordsKey) || "";
    const blacklistBodyKeywords = blacklistBodyKeywordsStr.split(/[,，]/).map(kw => kw.trim()).filter(kw => kw);
    const blacklistPlaceKeywordsStr = $.getdata(CONFIG.blacklistPlaceKeywordsKey) || "";
    const blacklistPlaceKeywords = blacklistPlaceKeywordsStr.split(/[,，]/).map(kw => kw.trim()).filter(kw => kw);

    if (!token) {
        $.msg("❌ 未找到 Token", "", "请先在第二课堂登录。");
        finishOnce();
        return;
    }

    const headers = {};
    headers['Authorization'] = normalizeAuthToken(token);
    headers['Content-Type'] = 'application/json;charset=utf-8';

    if (!headers['Authorization']) {
        $.msg("❌ Token 无效", "", "请在第二课堂重新登录。");
        finishOnce();
        return;
    }

    // user_id 仅通过 token 对应的用户信息接口获取，不读取手动配置。
    // 401/预算错误上抛到这里走 Token 失效/预算用尽收尾（不再吞成空串靠后续请求再 401）
    let userId = "";
    try {
        userId = await getUserIdFromApi(headers);
    } catch (e) {
        if (e && e.status === 401) {
            $.msg("⚠️ Token 已失效", "", "请在第二课堂重新登录", { "open-url": openUrl || "weixin://" });
            finishOnce();
            return;
        }
        if (e && e.budgetExhausted) {
            const remainingNames = CONFIG.categories.map(c => c.name).join('、');
            $.msg("⏱ 本轮预算用尽", "", `未处理栏目：${remainingNames}\n已完成部分已保存，下轮继续`, { "open-url": openUrl || "weixin://" });
            finishOnce();
            return;
        }
        throw e;
    }


function normalizeAuthToken(token) {
    if (!token) return "";
    const t = String(token).trim();
    if (!t) return "";
    return /^Bearer\s+/i.test(t) ? t : `Bearer ${t}`;
}
    // 启用分值筛选时先读本轮活动列表，避免调试报名抢先使用过期的分值。
    async function runDebugSignup() {
        // 仅执行原队列中的任务，且已落盘的版本要和本轮看到的分值相符。
        const expected = minScore > 0 ? new Set((originalQueue || []).map(item => JSON.stringify(item))) : null;
        try {
            if (!(await checkSignupList(token, headers, userId, expected))) return true;
        } catch (e) {
            if (e && e.budgetExhausted) {
                const remainingNames = CONFIG.categories.slice(runState.nextCatIndex).map(c => c.name).join('、');
                $.msg("⏱ 本轮预算用尽", "", (remainingNames ? `未处理栏目：${remainingNames}\n` : "") + "已完成部分已保存，下轮继续", { "open-url": openUrl || "weixin://" });
                return false;
            }
            if (!e || e.status !== 401) throw e;
        }
        $.msg("⚠️ Token 已失效", "", "请在第二课堂重新登录", { "open-url": openUrl || "weixin://" });
        return false;
    }
    if (isDebug && userId && minScore === 0 && !(await runDebugSignup())) return;

    // 旧队列没有 score。只更新本账号仍在队列中的原记录，不补回已删除或改期的任务。
    function refreshQueuedScore(id, score) {
        if (!minScore || !userId || !queuedIds.has(id)) return;
        const original = originalQueue.find(item => ownsSignup(item, userId) && String(item.id) === id);
        if (!original || parseActivityScore(original.score) === score) return;
        const previous = JSON.stringify(original);
        original.score = score;
        const list = readSignupQueue();
        const current = list && list.find(item => JSON.stringify(item) === previous);
        if (!current || CONFIG.writesStopped || $.getdata(CONFIG.tokenKey) !== token || signupPolicy() !== policy) return;
        current.score = score;
        if ($.setdata(JSON.stringify(list), CONFIG.signupListKey) === false) {
            $.msg("待报名列表分值保存失败", "", `#${id} 未能保存最新分值，请检查 BoxJS 中的待报名列表。`);
        }
    }

    if (isDebug) {
        console.log(`[Debug] 开始运行监控脚本`);
        console.log(`[Debug] 筛选条件: 学院[${filterCollege}], 年级[${filterGrade}], 类型[${filterType}]`);
    }

    // 读取上一次的缓存数据（坏 JSON 或非对象时回退空缓存，按首次运行处理）
    let cache = {};
    try {
        const parsedCache = JSON.parse($.getdata(CONFIG.cacheKey) || "{}");
        if (parsedCache && typeof parsedCache === "object" && !Array.isArray(parsedCache)) {
            cache = parsedCache;
        } else {
            console.log(`[Monitor] 本地缓存格式异常，已回退为空缓存: ${JSON.stringify(parsedCache)}`);
        }
    } catch (e) {
        console.log(`[Monitor] 解析本地缓存失败，已回退为空缓存: ${e}`);
        cache = {};
    }
    if (isDebug) {
        console.log(`[Debug] 本地缓存(上次最新ID): ${JSON.stringify(cache)}`);
    }
    cacheForFlush = cache;

    // 待核实/已处理集合：详情瞬时不可核实不推进水位并持久化下轮复查；已处理但水位被阻塞的 ID 记为已处理防重复通知/报名
    const UNV_KEY = CONFIG.unverifiedKey || "bit_sc_unverified";
    const UNV_MAX_PENDING = 50;
    const UNV_MAX_PENDING_AGE_MS = 24 * 60 * 60 * 1000;
    const UNV_MAX_HANDLED = 500;
    const pendingByKey = new Map();
    const handledByKey = new Map();
    // 本轮加载时终局（超过24小时/超限淘汰）的待核实键集合：同轮仍瞬时失败不再重新入队
    const terminalPendingKeys = new Set();
    // 去重键统一为 (cat,id)，忽略 status（st 仅保留在条目上供文案/水位判定）；旧存档按此键加载时自动去重
    function unvKey(catId, st, id) { return catId + ":" + id; }
    function handledEntryFor(catId, id) { return handledByKey.get(unvKey(catId, null, id)) || null; }
    // 水位按 (栏目,状态) 读取；旧数字缓存视为两状态共同水位（向后兼容）
    function waterForStatus(catId, status) {
        const raw = cache[catId];
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            const v = Number(raw[status]);
            return Number.isFinite(v) && v > 0 ? v : 0;
        }
        const legacy = Number(raw);
        return Number.isFinite(legacy) && legacy > 0 ? legacy : 0;
    }
    function persistUnverified() {
        try {
            $.setdata(JSON.stringify({ p: Array.from(pendingByKey.values()), h: Array.from(handledByKey.values()) }), UNV_KEY);
        } catch (e) { console.log(`[Monitor] 待核实集合保存失败: ${e}`); }
    }
    persistUnverifiedForFlush = persistUnverified;
    const noticeBuckets = { pending: [], structural: [], evicted: [], expired: [] };
    function flushNotices() {
        if (noticeBuckets.pending.length) { $.msg("⚠️ 详情待核实（未报名）", "", noticeBuckets.pending.join("\n\n")); noticeBuckets.pending = []; }
        if (noticeBuckets.structural.length) { $.msg("⚠️ 无法核实，未报名", "", noticeBuckets.structural.join("\n\n")); noticeBuckets.structural = []; }
        if (noticeBuckets.expired.length) { $.msg("⚠️ 待核实超过24小时，已终局（未报名）", "", noticeBuckets.expired.join("\n\n")); noticeBuckets.expired = []; }
        if (noticeBuckets.evicted.length) { $.msg("⚠️ 待核实超限，已终局（未报名）", "", noticeBuckets.evicted.join("\n\n")); noticeBuckets.evicted = []; }
    }
    function evictNoticeLine(entry, reason) {
        const c = CONFIG.categories.find(x => x.id === entry.cat);
        return `#${entry.id} 【${c ? c.name : '栏目' + entry.cat}】${entry.title || '未知名称'}\n${reason}，已移出待核实，未报名`;
    }
    // 终局桶与新建待核实桶互斥：条目被淘汰/过期时撤下本轮可能已排队的待核实通知行（以 #id 【栏目】 前缀匹配）
    function discardPendingNotice(entry) {
        if (!noticeBuckets.pending.length) return;
        const c = CONFIG.categories.find(x => x.id === entry.cat);
        const prefix = `#${entry.id} 【${c ? c.name : '栏目' + entry.cat}】`;
        noticeBuckets.pending = noticeBuckets.pending.filter(line => !String(line).startsWith(prefix));
    }
    // 返回条目是否新建且仍在 pending 中：新建后同轮即被超限淘汰时终局桶已通知，调用方不再发待核实通知（双桶互斥）
    function addPending(catId, status, course) {
        const key = unvKey(catId, status, course.id);
        const existing = pendingByKey.get(key);
        if (existing) {
            if (existing.st !== status) { existing.st = status; persistUnverified(); }
            return false;
        }
        pendingByKey.set(key, { id: course.id, cat: catId, st: status, title: course.title || course.transcript_name || "未知名称", t: Date.now() });
        if (pendingByKey.size > UNV_MAX_PENDING) {
            const sorted = Array.from(pendingByKey.values()).sort((a, b) => (a.t || 0) - (b.t || 0));
            for (const e of sorted.slice(0, pendingByKey.size - UNV_MAX_PENDING)) {
                pendingByKey.delete(unvKey(e.cat, e.st, e.id));
                terminalPendingKeys.add(unvKey(e.cat, e.st, e.id));
                addHandledEntry(e.cat, e.st, e.id, true);
                discardPendingNotice(e);
                noticeBuckets.evicted.push(evictNoticeLine(e, "待核实数量超上限"));
            }
        }
        persistUnverified();
        return pendingByKey.has(key);
    }
    function removePending(catId, status, id) {
        const changed = pendingByKey.delete(unvKey(catId, status, id));
        if (changed) persistUnverified();
        return changed;
    }
    // handled 条目可选终局标记 terminal：仅超过24h/超限淘汰时写入，后续轮次加载时据此重建 terminalPendingKeys
    // 跨状态普通 handled（仅防重复通知/POST）不带标记、不终局；已有终局标记不因后续普通处理被清除
    function addHandledEntry(catId, status, id, terminal) {
        const key = unvKey(catId, status, id);
        const existing = handledByKey.get(key);
        if (existing) {
            existing.st = status;
            if (terminal) existing.terminal = true;
            return;
        }
        const entry = { id, cat: catId, st: status, t: Date.now() };
        if (terminal) entry.terminal = true;
        handledByKey.set(key, entry);
    }
    // 任一状态有 handled 记录即命中（跨状态通知抑制用）
    function isHandled(catId, status, id) {
        return !!handledEntryFor(catId, id);
    }
    // 处理跳过判定（按本状态）：同状态已处理且水位仍被阻塞（id>本状态水位）才跳过；
    // 本轮加载终局的条目放行一次复核（仍瞬时失败时走终局不重新入队），跨状态 handled 不跳过以保留捡漏/新鲜 POST 资格
    function isHandledBlocked(catId, status, id) {
        const e = handledEntryFor(catId, id);
        if (!e) return false;
        if (terminalPendingKeys.has(unvKey(catId, status, id))) return false;
        if (e.st != null && e.st !== status) return false;
        const w = e.st == null ? Math.min(waterForStatus(catId, 1), waterForStatus(catId, 2)) : waterForStatus(catId, e.st);
        return Number(id) > w;
    }
    function blockerFor(catId, status) {
        let min = Infinity;
        for (const e of pendingByKey.values()) {
            if (e.cat !== catId) continue;
            if (e.st != null && e.st !== status) continue;
            const n = Number(e.id);
            if (n < min) min = n;
        }
        return min;
    }
    function notifyIncomplete(cat, status) {
        const statusStr = CONFIG.statusMap[status] || status;
        $.msg("⚠️ 分页未拉全", "", `${cat.name}（${statusStr}）本轮未完整拉取，不推进缓存，下轮重试`);
    }
    {
        let stored = null;
        try { stored = JSON.parse($.getdata(UNV_KEY) || "{}"); } catch (_) { stored = null; }
        if (stored && typeof stored === "object") {
            if (Array.isArray(stored.p)) for (const e of stored.p) { if (e && isSignupId(e.id)) pendingByKey.set(unvKey(e.cat, e.st, e.id), e); }
            if (Array.isArray(stored.h)) for (const e of stored.h) { if (e && isSignupId(e.id)) handledByKey.set(unvKey(e.cat, e.st, e.id), e); }
        }
        // 跨轮识别终局：h 条目上的 terminal 标记在加载时重建本轮终局集合（普通跨状态 handled 无标记，不在此列）
        for (const e of handledByKey.values()) {
            if (e && e.terminal) terminalPendingKeys.add(unvKey(e.cat, e.st, e.id));
        }
        const cutoff = Date.now() - UNV_MAX_PENDING_AGE_MS;
        let pruned = false;
        for (const [k, e] of Array.from(pendingByKey.entries())) {
            const w = e.st == null ? Math.min(waterForStatus(e.cat, 1), waterForStatus(e.cat, 2)) : waterForStatus(e.cat, e.st);
            const expired = typeof e.t === "number" && e.t < cutoff;
            if (expired || Number(e.id) <= w) {
                pendingByKey.delete(k); pruned = true;
                if (expired && Number(e.id) > w) {
                    // 超过24小时终局：写入 handled 防同轮/下轮重新入队，只发一条终局说明（不声称已推进水位，分页不完整时水位仍不越过）
                    terminalPendingKeys.add(k);
                    addHandledEntry(e.cat, e.st, e.id, true);
                    discardPendingNotice(e);
                    noticeBuckets.expired.push(evictNoticeLine(e, "待核实超过24小时仍无法核实"));
                }
            }
        }
        if (pendingByKey.size > UNV_MAX_PENDING) {
            const sorted = Array.from(pendingByKey.values()).sort((a, b) => (a.t || 0) - (b.t || 0));
            for (const e of sorted.slice(0, pendingByKey.size - UNV_MAX_PENDING)) {
                pendingByKey.delete(unvKey(e.cat, e.st, e.id)); pruned = true;
                terminalPendingKeys.add(unvKey(e.cat, e.st, e.id));
                addHandledEntry(e.cat, e.st, e.id, true);
                discardPendingNotice(e);
                noticeBuckets.evicted.push(evictNoticeLine(e, "待核实数量超上限"));
            }
        }
        for (const [k, e] of Array.from(handledByKey.entries())) {
            // handled 保留到两状态水位都越过该 ID（跨状态 🆕 通知抑制需要），不按条目自身状态水位提前剪枝
            const w = Math.min(waterForStatus(e.cat, 1), waterForStatus(e.cat, 2));
            if (Number(e.id) <= w) { handledByKey.delete(k); pruned = true; }
        }
        if (handledByKey.size > UNV_MAX_HANDLED) {
            const sorted = Array.from(handledByKey.values()).sort((a, b) => (a.t || 0) - (b.t || 0));
            for (const e of sorted.slice(0, handledByKey.size - UNV_MAX_HANDLED)) { handledByKey.delete(unvKey(e.cat, e.st, e.id)); pruned = true; }
        }
        if (pruned) persistUnverified();
        flushNotices();
    }
    // 看门狗收尾回调已在 checkCourses 开始处赋值（runState/_flushProgress），此处只维护循环进度
    let budgetExhausted = false;
    let budgetFromCatIndex = CONFIG.categories.length;
    let externalAbort = false;

    let isTokenExpired = false;
    
    // 统计数据
    let totalFetchedCount = 0;
    let unstartedCount = 0;
    // Debug 模式下收集所有解析到的课程，便于最后统一打印
    const debugCourses = [];
    // 本次运行内的课程详情缓存，避免关键词黑名单检查重复请求同一课程
    const courseDetailCache = new Map();

    // 直报（捡漏/新鲜）POST 前无条件核验详情：复用本轮 detailCache 避免重复请求，
    // 分类与 shouldSkipBlacklistedSignup 一致：transient / structural / approval / blacklist(hit) / ok。
    // 判断顺序：先命中类（审批/标题/正文/地点命中），后缺失类（已配置 scope 无可校验文本 → structural）。
    // 401/budget 由 fetchCourseDetailChecked 上抛走整轮收尾。
    async function verifyDetailForDirectSignup(course) {
        const fetched = await fetchCourseDetailChecked(course.id, headers, courseDetailCache);
        if (fetched.kind === "transient") return { kind: "transient" };
        if (fetched.kind !== "ok") return { kind: "structural" };
        const detail = fetched.detail;
        const detailId = detail?.id ?? detail?.course_id;
        if (!["string", "number"].includes(typeof detailId) || String(detailId) !== String(course.id)) {
            return { kind: "structural" };
        }
        if (!isCourseApproved(detail)) return { kind: "approval" };
        if (blacklistKeywords.length > 0) {
            const hit = findKeywordInFields(collectCourseTextFields(detail, "title"), blacklistKeywords);
            if (hit) return { kind: "blacklist", scope: "title", keyword: hit.keyword };
        }
        if (blacklistBodyKeywords.length > 0) {
            const hit = findKeywordInFields(collectCourseTextFields(detail, "body"), blacklistBodyKeywords);
            if (hit) return { kind: "blacklist", scope: "body", keyword: hit.keyword };
        }
        if (blacklistPlaceKeywords.length > 0) {
            const hit = findKeywordInFields(collectCourseTextFields(detail, "place"), blacklistPlaceKeywords);
            if (hit) return { kind: "blacklist", scope: "place", keyword: hit.keyword };
        }
        if (blacklistKeywords.length > 0 && !collectCourseTextFields(detail, "title").length) return { kind: "structural" };
        if (blacklistBodyKeywords.length > 0 && !collectCourseTextFields(detail, "body").some(f => f.field !== "summary" && f.field !== "remark")) return { kind: "structural" };
        if (blacklistPlaceKeywords.length > 0 && !collectCourseTextFields(detail, "place").length) return { kind: "structural" };
        return { kind: "ok" };
    }

    // 遍历所有栏目（水位按栏目+状态分别保存；任一状态未完整拉取或仍有待核实 ID 时该状态水位不推进）
    for (let catIndex = 0; catIndex < CONFIG.categories.length; catIndex++) {
        const cat = CONFIG.categories[catIndex];
        runState.nextCatIndex = catIndex;
        if (overBudget()) { budgetExhausted = true; budgetFromCatIndex = Math.min(budgetFromCatIndex, catIndex); break; }
        const oldWaters = { 1: waterForStatus(cat.id, 1), 2: waterForStatus(cat.id, 2) };
        const seenMaxByStatus = { 1: oldWaters[1], 2: oldWaters[2] };
        const completeByStatus = { 1: true, 2: true };
        const processedByStatus = new Map(); // id -> status（本轮已确定处理过的活动）
        const seenCategoryIds = new Set();
        let catFinalized = false;
        let activeStatus = null; // 看门狗触发时正在遍历的状态：该状态视为未完整，不按已更新的 seenMax 越水位
        function finalizeCategory(opts) {
            if (catFinalized) return;
            catFinalized = true;
            const watchdogFlush = !!(opts && opts.watchdog);
            const newWaters = {};
            for (const st of [1, 2]) {
                let nw = oldWaters[st];
                if (completeByStatus[st] && !(watchdogFlush && activeStatus === st)) {
                    const blk = blockerFor(cat.id, st);
                    nw = Math.min(seenMaxByStatus[st], blk === Infinity ? seenMaxByStatus[st] : blk - 1);
                    if (nw < oldWaters[st]) nw = oldWaters[st];
                }
                newWaters[st] = nw;
            }
            cache[cat.id] = { 1: newWaters[1], 2: newWaters[2] };
            let unvChanged = false;
            for (const [pid, pst] of processedByStatus) {
                // 保留 handled 直到两状态水位都越过该 ID：本状态水位被阻塞时防重复处理，跨状态时抑制重复 🆕 通知
                if (Number(pid) > Math.min(newWaters[1], newWaters[2])) { addHandledEntry(cat.id, pst, pid, terminalPendingKeys.has(unvKey(cat.id, pst, pid))); unvChanged = true; }
            }
            for (const [k, e] of Array.from(handledByKey.entries())) {
                if (e.cat !== cat.id) continue;
                const w = Math.min(newWaters[1], newWaters[2]);
                if (Number(e.id) <= w) { handledByKey.delete(k); unvChanged = true; }
            }
            if (unvChanged) persistUnverified();
            // 每完成一个栏目立即落盘，看门狗/异常时已完成进度不丢失
            try { $.setdata(JSON.stringify(cache), CONFIG.cacheKey); } catch (e) { console.log(`[Monitor] 保存栏目 ${cat.name} 缓存失败: ${e}`); }
            flushNotices();
        }
        runState.finalizeCurrent = finalizeCategory;

        // 遍历状态：未开始(1), 进行中(2)
        for (let status of [1, 2]) {
            activeStatus = status;
            if (isTokenExpired || budgetExhausted || externalAbort) { completeByStatus[status] = false; break; }
            const pageLimit = 20;
            const maxPages = 10;
            const seenStatusIds = new Set();
            let uniqueFetched = 0;
            let statusStopReason = null; // done | incomplete | aborted
            for (let page = 1; page <= maxPages; page++) {
            if (CONFIG.writesStopped || $.getdata(CONFIG.tokenKey) !== token) { externalAbort = true; statusStopReason = 'aborted'; break; }
            if (overBudget()) { budgetExhausted = true; budgetFromCatIndex = Math.min(budgetFromCatIndex, catIndex); statusStopReason = 'aborted'; break; }
            const url = `https://qcbldekt.bit.edu.cn/api/course/list?page=${page}&limit=${pageLimit}&sign_status=${status}&transcript_index_id=${cat.id}&transcript_index_type_id=0`;
            let pageNewUnique = 0;
            let totalNum = NaN;
            
            try {
                if (randomDelay > 0) {
                    // 预算感知延迟：不超过剩余看门狗预算的一半，避免靠后栏目整轮撞超时被跳过
                    const capMs = budgetLeftMs() > 0 ? Math.floor(budgetLeftMs() / 2) : 0;
                    const delayMs = Math.min(Math.floor(Math.random() * randomDelay * 1000), capMs);
                    if (isDebug) console.log(`[Debug] 随机延迟: ${delayMs}ms`);
                    await new Promise(r => setTimeout(r, delayMs));
                }

                if (isDebug) console.log(`[Debug] 请求: ${cat.name} (状态${status})`);
                const data = await httpGet(url, headers);

                if (isDebug) {
                    // 打印完整的响应数据以便调试
                    console.log(`[Debug] ${cat.name}(${status}) 原始响应: ${JSON.stringify(data)}`);
                }

                // 检查 Token 是否失效
                if (data && (Number(data.code) === 401 || data.message === "Unauthenticated." || data.msg === "Unauthenticated.")) {
                    isTokenExpired = true;
                    if (isDebug) console.log(`[Debug] Token 失效: ${JSON.stringify(data)}`);
                    statusStopReason = 'aborted';
                    break;
                }

                const itemsArr = (data && Number(data.code) === 200 && data.data && Array.isArray(data.data.items)) ? data.data.items : null;
                if (!itemsArr) {
                    // 非 200 信封或结构异常：本状态不算完整拉取，不推进水位
                    completeByStatus[status] = false;
                    notifyIncomplete(cat, status);
                    statusStopReason = 'incomplete';
                    break;
                }
                totalNum = data.data.total != null ? Number(data.data.total) : NaN;
                const courses = itemsArr;

                if (courses.length === 0) {
                    // 空页：首页空=该状态本无数据（完整）；中间空页且 total 未取全=空中间页（不完整）
                    if (page > 1 && Number.isFinite(totalNum) && totalNum > 0 && uniqueFetched < totalNum) {
                        completeByStatus[status] = false;
                        notifyIncomplete(cat, status);
                        statusStopReason = 'incomplete';
                    } else {
                        statusStopReason = 'done';
                    }
                    break;
                }
                {
                    totalFetchedCount += courses.length;
                    
                    if (isDebug) {
                        // 打印新获取到的数据摘要
                        const itemsSummary = courses.map(c => ({id: c ? c.id : undefined, title: c ? c.title : undefined}));
                        console.log(`[Debug] ${cat.name}(${status}) 解析到 ${courses.length} 条数据: ${JSON.stringify(itemsSummary)}`);
                        // 记录到全局调试列表
                        for (const c of courses) {
                            debugCourses.push({
                                id: c ? c.id : undefined,
                                title: ((c && (c.title || c.transcript_name)) || "未知名称") + "",
                                category: cat.name,
                                status
                            });
                        }
                    }

                    // 遍历返回的课程
                    for (let course of courses) {
                        if (overBudget()) { budgetExhausted = true; budgetFromCatIndex = Math.min(budgetFromCatIndex, catIndex); statusStopReason = 'aborted'; break; }
                        if (CONFIG.writesStopped || $.getdata(CONFIG.tokenKey) !== token) { externalAbort = true; statusStopReason = 'aborted'; break; }
                        if (!course || !isSignupId(course.id)) {
                            console.log(`[Monitor][${cat.name}] 课程缺少 id，跳过该行: ${JSON.stringify(course)}`);
                            continue;
                        }
                        const courseIdNum = Number(course.id);
                        if (courseIdNum > seenMaxByStatus[status]) seenMaxByStatus[status] = courseIdNum;
                        const idKey = String(course.id);
                        if (!seenStatusIds.has(idKey)) { seenStatusIds.add(idKey); uniqueFetched++; pageNewUnique++; }
                        // 同一活动跨页/跨状态重复出现时本轮只处理一次
                        if (seenCategoryIds.has(idKey)) continue;
                        seenCategoryIds.add(idKey);
                        const score = parseActivityScore(course.score);
                        refreshQueuedScore(idKey, score);
                        // 历史轮已处理但水位被待核实/未完整拉取阻塞：本轮重见不再重复处理（按本状态判定，跨状态不跳过）
                        if (isHandledBlocked(cat.id, status, course.id)) continue;
                        const alreadyHandledAny = isHandled(cat.id, status, course.id);

                        // 黑名单检查(ID)：确定性已处理（内存快照 + signupIdBlocked 兼容 JSON/损坏格式 fail-closed）
                        if (blacklist.includes(idKey) || signupIdBlocked(idKey)) {
                            if (isDebug) console.log(`[Debug][${cat.name}][ID:${course.id}] 在黑名单(ID)中，跳过: ${course.title || '未知名称'}`);
                            removePending(cat.id, status, course.id);
                            processedByStatus.set(idKey, status);
                            continue;
                        }

                        // 分值只查列表，优先于关键词、详情和报名预检。调整门槛后不受永久 ID 黑名单影响。
                        if (minScore > 0 && (score === null || score < minScore)) {
                            if (isDebug) console.log(`[Monitor][ID:${idKey}] 列表分值${score === null ? "未知" : score + " < " + minScore}，跳过入列与报名`);
                            removePending(cat.id, status, course.id);
                            processedByStatus.set(idKey, status);
                            continue;
                        }

                        if (status === 1) unstartedCount++;

                        // 计算剩余名额
                        let surplus = 0;
                        if (course.surplus != null) {
                            surplus = course.surplus;
                        } else {
                            surplus = (course.max || 0) - (course.course_apply_count || 0);
                        }

                        const isNew = courseIdNum > oldWaters[status];
                        // 已报名保护由 autoSignup 内部的个人状态预检负责
                        // 当前栏目是否允许自动报名/捡漏（黑名单模式：黑名单为空表示全部允许，否则黑名单中的栏目不允许）
                        const isCategoryBlacklisted = (
                            (blacklistAutoCategoryIds.length > 0 && blacklistAutoCategoryIds.includes(cat.id)) ||
                            (blacklistAutoCategoryNames.length > 0 && blacklistAutoCategoryNames.includes(cat.name))
                        );
                        const isCategoryAllowedForAuto = categoriesVerified && !isCategoryBlacklisted;
                        const isPickupTarget = isPickupMode && status === 2 && surplus > 0 && isCategoryAllowedForAuto;
                        // 抢新保护：仅在开启捡漏模式、该栏目已有历史缓存、发现新 ID 且报名在 24h 内刚开放时自动抢报；未开捡漏/首次运行/长期活动绝不自动报
                        const isFreshSignupTarget = isPickupMode && status === 2 && oldWaters[2] > 0 && isNew && isRecentlyStartedSignup(course, Date.now());

                        let transientUnverified = false;
                        let transientPendingLine = null; // 瞬时待核实通知行文案（详情瞬时失败用默认行；占位锁/报名状态未知用专用行）
                        let tokenAbortCourse = false;
                        let budgetAbortCourse = false;
                        let directTerminal = false;
                        // 如果课程ID大于缓存的ID，则是新课程；或者是捡漏模式下的捡漏目标；或者是未开始的课程(确保加入列表)
                        if (isNew || isPickupTarget || (status === 1)) {
                            
                            // --- 筛选逻辑 ---
                            const isMatch = matchesCourseFilters(course, filterCollege, filterGrade, filterType);

                            // 审批状态与标题、正文/地点黑名单检查（仅对需要处理的课程拉取详情；401 由页级 catch 走 Token 失效收尾）
                            const approved = isCourseApproved(course);
                            const blacklistHit = (isMatch && approved)
                                ? await matchCourseBlacklist(course, blacklistKeywords, blacklistBodyKeywords, blacklistPlaceKeywords, headers, courseDetailCache)
                                : null;
                            const hitTitle = course.title || course.transcript_name || '未知名称';
                            const isTransientUnverified = !!(blacklistHit && blacklistHit.scope === "unverified" && blacklistHit.reason !== "structural");
                            const isStructuralUnverified = !!(blacklistHit && blacklistHit.scope === "unverified" && blacklistHit.reason === "structural");
                            if (isTransientUnverified) transientUnverified = true;

                            if (!approved) {
                                console.log(`[Monitor][${cat.name}][ID:${course.id}] 未审核通过或未发布，跳过入列与报名: ${course.title || '未知名称'}`);
                            } else if (isTransientUnverified) {
                                // 瞬时不可核实：不入列、不报名、不推进水位；待核实条目新建时在轮末统一发通知（防重复通知）
                            } else if (isStructuralUnverified) {
                                // 结构性不可核实（记录不存在/ID 不匹配/缺少可校验字段）：视为已处理推进水位并通知，避免活锁
                                noticeBuckets.structural.push(`#${course.id} 【${cat.name}】${hitTitle}\n详情无法核实，未报名`);
                            } else if (isMatch && blacklistHit) {
                                const scopeLabel = ({title: "标题", body: "正文", place: "地点", approval: "未审核"})[blacklistHit.scope] || blacklistHit.scope;
                                console.log(`[Monitor][${cat.name}][ID:${course.id}] ${scopeLabel}命中黑名单关键词[${blacklistHit.keyword}]，跳过入列与报名: ${course.title || '未知名称'}`);
                            } else if (isMatch) {
                                const title = course.title || course.transcript_name || "未知名称";
                                const detailForDisplay = (courseDetailCache && typeof courseDetailCache.get === "function")
                                    ? (courseDetailCache.get(String(course.id)) || null) : null;
                                const displayCourse = detailForDisplay ? Object.assign({}, course, detailForDisplay) : course;
                                const signTime = formatCourseSignupTime(course.sign_start_time);
                                const place = formatCoursePlace(displayCourse) || "未知地点";
                                const activityTime = formatCourseActivityTime(displayCourse, Date.now()) || "时间待公布";
                                const statusStr = CONFIG.statusMap[status];
                                
                                if (isDebug) console.log(`[Debug][${cat.name}][ID:${course.id}] 处理课程: ${title} (New: ${isNew})`);

                                // 自动设置报名ID (如果是未开始的课程)
                                if (status === 1) {
                                    // 兜底保护：待报名列表入列前再次校验筛选器，防止后续改动绕过筛选。
                                    const passBeforeEnqueue = matchesCourseFilters(course, filterCollege, filterGrade, filterType);
                                    if (!passBeforeEnqueue) {
                                        if (isDebug) console.log(`[Debug][${cat.name}][ID:${course.id}] 未通过筛选器，跳过加入待报名列表`);
                                        removePending(cat.id, status, course.id);
                                        processedByStatus.set(idKey, status);
                                        continue;
                                    }

                                    // 1. 加入待报名列表
                                    let listMsg = "";
                                    let autoIdMsg = "";
                                    let enqueueDetailBlocked = false;
                                    // S3：入列前与直报共用 verifyDetailForDirectSignup 无条件核验详情（复用 detailCache）。
                                    // 只对本地通过、即将入列的新活动拉一次（isNew 且未在队列中），不给历史活动拉详情；
                                    // transient 入 pending 不入列，structural/approval/黑名单命中不入列按已处理推进。
                                    if (isNew && isCategoryAllowedForAuto && originalQueue && userId &&
                                        !queuedIds.has(String(course.id)) && !signupIdBlocked(String(course.id)) &&
                                        !CONFIG.writesStopped && $.getdata(CONFIG.tokenKey) === token && signupPolicy() === policy) {
                                        const enqueueCheck = await verifyDetailForDirectSignup(course);
                                        if (enqueueCheck.kind === "transient") {
                                            transientUnverified = true;
                                            enqueueDetailBlocked = true;
                                        } else if (enqueueCheck.kind === "structural") {
                                            enqueueDetailBlocked = true;
                                            noticeBuckets.structural.push(`#${course.id} 【${cat.name}】${title}\n详情无法核实，未报名`);
                                        } else if (enqueueCheck.kind === "approval") {
                                            enqueueDetailBlocked = true;
                                            console.log(`[Monitor][${cat.name}][ID:${course.id}] 未审核活动（详情 approval_status 未通过），跳过入列: ${title}`);
                                        } else if (enqueueCheck.kind === "blacklist") {
                                            enqueueDetailBlocked = true;
                                            console.log(`[Monitor][${cat.name}][ID:${course.id}] 详情${enqueueCheck.scope}命中黑名单关键词[${enqueueCheck.keyword}]，跳过入列: ${title}`);
                                        }
                                    }
                                    if (!enqueueDetailBlocked) {
                                    const list = readSignupQueue();
                                    if (!isCategoryAllowedForAuto) {
                                        listMsg = "\n⚠️ 栏目在BoxJS自动报名黑名单中，未加入待报名列表";
                                    } else if (!list || !originalQueue || !userId || CONFIG.writesStopped ||
                                        $.getdata(CONFIG.tokenKey) !== token || signupPolicy() !== policy ||
                                        signupIdBlocked(String(course.id))) {
                                        listMsg = "\n⚠️ 设置或账号未核实，未入列";
                                    } else if (!queuedIds.has(String(course.id)) &&
                                        !list.some(i => i && String(i.id) === String(course.id))) {
                                        const item = { id: course.id, title: title, time: signTime, user_id: userId };
                                        if (score !== null) item.score = score;
                                        list.push(item);
                                        queuedIds.add(String(course.id));
                                        const stored = $.setdata(JSON.stringify(list), CONFIG.signupListKey);
                                        listMsg = stored === false ? "\n⚠️ 待报名列表保存失败" : "\n📝 已加入待报名列表";
                                        if (isDebug) console.log(`[Debug] 加入待报名列表: ${title}`);
                                    }

                                    // 2. 更新旧版单ID (兼容)
                                    // if (course.id >= currentMaxSignupId) {
                                    //     $.setdata(course.id.toString(), CONFIG.signupCourseIdKey);
                                    //     currentMaxSignupId = course.id;
                                    //     autoIdMsg = `\n🎯 已自动设置报名ID: ${course.id}`;
                                    // }
                                    
                                    if (isNew && !alreadyHandledAny) {
                                        hasUpdate = true;
                                        notifyMsg += `#${course.id} 【${cat.name} | ${statusStr}】🆕 ${title}\n🕒 活动时间: ${activityTime}\n⏰ 报名时间: ${signTime}\n📍 活动地点: ${place}${listMsg}${autoIdMsg}\n\n`;
                                    }
                                    }
                                } else if (status === 2) {
                                    // 进行中的课程，尝试自动报名
                                    let signupResultMsg = "";
                                    // 已有报名策略不变，实际写入还须通过个人状态预检。
                                    if (!originalQueue || queuedIds.has(String(course.id))) {
                                        signupResultMsg = "\n待报名列表中的活动由报名脚本处理";
                                    } else if (isPickupMode && isCategoryAllowedForAuto && (isPickupTarget || isFreshSignupTarget)) {
                                        const triggerLabel = isPickupTarget ? "捡漏模式" : "新发布活动";
                                        const logResult = message => console.log(`[Monitor][${cat.name}][ID:${course.id}] ${message}`);
                                        async function runWithSignupLog(action) {
                                            try {
                                                return await action();
                                            } catch (error) {
                                                const reason = error?.status === 401 ? "登录失效" :
                                                    error?.budgetExhausted ? "本轮预算用尽" : "报名流程异常";
                                                logResult(`报名流程中断：${reason}`);
                                                throw error;
                                            }
                                        }
                                        logResult(`尝试自动报名(${triggerLabel}): ${title}`);
                                        // 直报 POST 前无条件核验详情（审批/黑名单/结构/瞬时分类），401/预算上抛由页级 catch 收尾
                                        const directCheck = await runWithSignupLog(() => verifyDetailForDirectSignup(course));
                                        if (directCheck.kind === "transient") {
                                            logResult("跳过报名：暂时无法获取活动详情");
                                            transientUnverified = true;
                                        } else if (directCheck.kind === "structural") {
                                            directTerminal = true;
                                            logResult("跳过报名：活动详情无法核实");
                                            noticeBuckets.structural.push(`#${course.id} 【${cat.name}】${title}\n详情无法核实，未报名`);
                                        } else if (directCheck.kind === "approval") {
                                            directTerminal = true;
                                            console.log(`[Monitor][${cat.name}][ID:${course.id}] 未审核活动（详情 approval_status 未通过），跳过报名: ${title}`);
                                        } else if (directCheck.kind === "blacklist") {
                                            directTerminal = true;
                                            console.log(`[Monitor][${cat.name}][ID:${course.id}] 详情${directCheck.scope}命中黑名单关键词[${directCheck.keyword}]，跳过报名: ${title}`);
                                        } else {
                                        let directHoldDiag = null;
                                        const signupRes = await runWithSignupLog(() => autoSignup(course.id, token, headers,
                                            () => { directHoldDiag = {}; tryRecoverStaleSignupHold(course.id, userId, directHoldDiag); return claimSignup(course.id, userId, token, null, policy); }));
                                        const outcome = signupRes.success ? "自动报名成功" :
                                            signupRes.skipped ? "跳过报名" :
                                            signupRes.tokenExpired && !signupRes.networkError ? "报名中断" :
                                            signupRes.businessRejected ? "报名被拒绝" : "报名结果待核实";
                                        logResult(`${outcome}：${signupRes.message}`);
                                        if (signupRes.tokenExpired) {
                                            // 预检/POST 遇 401：本轮停止，finalize 落盘后走 Token 失效收尾
                                            isTokenExpired = true;
                                            tokenAbortCourse = true;
                                        }
                                        if (signupRes.budgetExhausted) {
                                            budgetExhausted = true;
                                            budgetFromCatIndex = Math.min(budgetFromCatIndex, catIndex);
                                            budgetAbortCourse = true;
                                        }
                                        if (CONFIG.writesStopped || $.getdata(CONFIG.tokenKey) !== token) {
                                            externalAbort = true;
                                        } else if (signupRes.success) {
                                            signupResultMsg = `\n✅ 自动报名成功: ${signupRes.message}`;
                                            // 存储最后一次成功报名的课程（JSON 对象，便于与待报名列表保持一致）
                                            try {
                                                const lastObj = { id: course.id, title: title, time: (new Date()).toISOString(), user_id: userId || null };
                                                $.setdata(JSON.stringify(lastObj), CONFIG.lastSignupKey);
                                                console.log(`[Monitor] 📝 已记录最后成功报名: ${JSON.stringify(lastObj)}`);
                                            } catch (e) { console.log(`[Monitor] 记录最后报名失败: ${e}`); }
                                            // POST 成功拿到 200 即释放占位锁（与报名侧一致），加黑失败不连带锁残留
                                            try {
                                                if (signupRes.release) signupRes.release();
                                                const blMsg = addToBlacklist(course.id);
                                                if (!blacklist.includes(String(course.id))) blacklist.push(String(course.id));
                                                if (isDebug) console.log(`[Monitor] addToBlacklist: ${blMsg}`);
                                            } catch (e) { console.log(`[Monitor] 添加黑名单失败: ${e}`); }
                                        } else if (!tokenAbortCourse && !budgetAbortCourse) {
                                            signupResultMsg = `\n${signupRes.skipped ? "⚠️ 未发起报名" : (signupRes.businessRejected ? "❌ 报名被拒绝" : "❌ 自动报名失败")}: ${signupRes.message}`;
                                            if (signupRes.alreadyEnrolled) {
                                                addToBlacklist(course.id);
                                                if (!blacklist.includes(idKey)) blacklist.push(idKey);
                                                // S1：确证已报名后清除本账号该课程占位锁（token/账号复核，失败不影响主流程）
                                                try {
                                                    if (userId && $.getdata(CONFIG.tokenKey) === token) $.setdata("", "bit_sc_apply_hold_" + userId + "_" + course.id);
                                                } catch (_) {}
                                            } else if (signupRes.skipped && ((directHoldDiag && directHoldDiag.holdBlocked) || signupRes.message === "无法确认个人报名状态")) {
                                                // H2-2：鲜锁拦截/报名状态未知不是终局——入 pending 不推进水位，下轮复查（锁龄化后可回收重发）
                                                transientUnverified = true;
                                                transientPendingLine = (directHoldDiag && directHoldDiag.holdBlocked)
                                                    ? `#${course.id} 【${cat.name}】${title}\n占位锁 bit_sc_apply_hold_${userId}_${course.id} 未过期，上次提交待核实，未报名；已记录，待下轮复查，确认未报名且已过等待期可删除该锁后重试`
                                                    : `#${course.id} 【${cat.name}】${title}\n无法确认个人报名状态，未报名；已记录，待下轮复查`;
                                            }
                                        }

                                        // Debug模式 或 报名成功/失败待核实且非新课程 时发送单独通知（Token/预算中止不发）
                                        if (!tokenAbortCourse && !budgetAbortCourse && !externalAbort && (isDebug || ((signupRes.success || signupRes.networkError || signupRes.businessRejected) && !isNew))) {
                                            const statusIcon = signupRes.success ? "✅" : "❌";
                                            // 构造正文，报名成功时补充时长
                                            let body = `#${course.id} ${title}\n${signupRes.message}`;
                                            if (signupRes.success) {
                                                const d = getDurationIfTime(course);
                                                if (d != null) body += `\n⏱ 时长: ${d}分钟`;
                                            }
                                            $.msg(`${statusIcon} 自动报名${signupRes.success ? "成功" : "失败"}`, "", body);
                                        }
                                        }
                                    } else if (!isCategoryAllowedForAuto) {
                                        signupResultMsg = `\n⚠️ 在自动报名栏目黑名单中，跳过自动报名`;
                                    } else if (!isPickupMode) {
                                        signupResultMsg = `\n⚠️ 未开启捡漏模式，跳过自动报名`;
                                    }
                                    
                                    if (isNew && !transientUnverified && !directTerminal && !budgetAbortCourse && !alreadyHandledAny) {
                                        hasUpdate = true;
                                        // 聚合通知：仅当报名成功时追加时长
                                        let extraDuration = "";
                                        if (signupResultMsg.startsWith("\n✅")) {
                                            const d2 = getDurationIfTime(course);
                                            if (d2 != null) extraDuration = `\n⏱ 时长: ${d2}分钟`;
                                        }
                                        notifyMsg += `#${course.id} 【${cat.name} | ${statusStr}】🆕 ${title}\n🕒 活动时间: ${activityTime}\n⏰ 报名时间: ${signTime}\n📍 活动地点: ${place}${extraDuration}${signupResultMsg}\n\n`;
                                    }
                                } else if (isNew && !alreadyHandledAny) {
                                    hasUpdate = true;
                                    notifyMsg += `#${course.id} 【${cat.name} | ${statusStr}】🆕 ${title}\n🕒 活动时间: ${activityTime}\n⏰ 报名时间: ${signTime}\n📍 活动地点: ${place}\n\n`;
                                }
                            } else {
                                if (isDebug && isNew) console.log(`[Debug][${cat.name}][ID:${course.id}] 发现新课程(被筛选过滤): ${course.title}`);
                            }
                        }
                        // 本轮结果归集：瞬时不可核实入待核实集合（水位不越过其 ID）；其余确定性结果记为已处理并清除待核实
                        if (transientUnverified) {
                            // H2-1：transient 优先入 pending 阻塞水位；仅已终局条目（加载剪枝写入带 terminal 标记的 handled，
                            // 或本轮 terminalPendingKeys）不再重新入队。普通跨状态 handled 只防重复通知/POST，不终局。
                            const handledEntryNow = handledEntryFor(cat.id, course.id);
                            const isTerminalHandled = terminalPendingKeys.has(unvKey(cat.id, status, course.id)) || !!(handledEntryNow && handledEntryNow.terminal);
                            if (isTerminalHandled) {
                                removePending(cat.id, status, course.id);
                                processedByStatus.set(idKey, status);
                            } else if (addPending(cat.id, status, course)) {
                                noticeBuckets.pending.push(transientPendingLine || `#${course.id} 【${cat.name}】${course.title || course.transcript_name || '未知名称'}\n详情暂时无法核实，未报名；已记录，待下轮复查`);
                            }
                        } else if (!tokenAbortCourse && !budgetAbortCourse) {
                            removePending(cat.id, status, course.id);
                            processedByStatus.set(idKey, status);
                        }
                        if (tokenAbortCourse || externalAbort || budgetAbortCourse) { statusStopReason = 'aborted'; break; }
                    }
                    // 分页停止判定：去重后累计 >= total、短页（total 缺失/<=0 时回退）或本页无新 id 即停；
                    // 达到页数上限仍未停则截断，本状态不完整拉取、不推进水位
                    if (!statusStopReason) {
                        if (Number.isFinite(totalNum) && totalNum > 0) {
                            if (uniqueFetched >= totalNum || pageNewUnique === 0) statusStopReason = 'done';
                            else if (page >= maxPages) { completeByStatus[status] = false; notifyIncomplete(cat, status); statusStopReason = 'incomplete'; }
                        } else {
                            if (courses.length < pageLimit || pageNewUnique === 0) statusStopReason = 'done';
                            else if (page >= maxPages) { completeByStatus[status] = false; notifyIncomplete(cat, status); statusStopReason = 'incomplete'; }
                        }
                    }
                }
            } catch (e) {
                if (e && e.budgetExhausted) {
                    budgetExhausted = true;
                    budgetFromCatIndex = Math.min(budgetFromCatIndex, catIndex);
                    completeByStatus[status] = false;
                    statusStopReason = 'aborted';
                    break;
                }
                console.log(`❌ 获取 ${cat.name} (状态${status}) 第${page}页失败: ${e}`);
                completeByStatus[status] = false;
                if (e && (e.status === 401 || e.message === "HTTP 401" || String(e) === "HTTP 401" || Number(e.body?.code) === 401 || e.body?.message === "Unauthenticated." || e.body?.msg === "Unauthenticated.")) {
                    isTokenExpired = true;
                    statusStopReason = 'aborted';
                } else {
                    // 任一页失败：本状态未完整拉取，不推进水位，下轮重试
                    notifyIncomplete(cat, status);
                    statusStopReason = 'incomplete';
                }
                break;
            }
            if (statusStopReason === 'aborted') completeByStatus[status] = false;
            if (statusStopReason) break;
            }
            activeStatus = null;
            if (isTokenExpired || budgetExhausted || externalAbort) break;
            // 稍微延迟（同样受剩余预算约束，避免单次等待耗尽看门狗预算）
            const shortDelayMs = Math.min(500, budgetLeftMs() > 0 ? Math.floor(budgetLeftMs() / 2) : 0);
            await new Promise(r => setTimeout(r, shortDelayMs));
        }

        // 栏目收尾：按各状态完整性与待核实阻塞计算水位并立即落盘（Token 失效中断时也先保存已推进进度）
        finalizeCategory();
        runState.nextCatIndex = catIndex + 1;
        if (isTokenExpired) break;
        if (budgetExhausted) break;
        if (externalAbort) return;
    }

    if (CONFIG.writesStopped || $.getdata(CONFIG.tokenKey) !== token) return;
    if (isTokenExpired) {
        // 先保存已推进的缓存并发出已累积的新课/报名通知，再发 Token 失效通知，避免吞掉本轮已发现结果
        try { $.setdata(JSON.stringify(cache), CONFIG.cacheKey); } catch (e) { console.log(`[Monitor] Token 失效时保存缓存失败: ${e}`); }
        flushCollectedNotices();
        $.msg("⚠️ Token 已失效", "", "请在第二课堂重新登录", { "open-url": openUrl });
        finishOnce();
        return;
    }

    if (budgetExhausted) {
        // 预算用尽主动收尾：已完成栏目与待核实集合已在 finalize 落盘；先发已累积通知，再告知未处理栏目
        flushCollectedNotices();
        const remainingNames = CONFIG.categories.slice(budgetFromCatIndex).map(c => c.name).join('、');
        $.msg("⏱ 本轮预算用尽", "", `未处理栏目：${remainingNames}\n已完成部分已保存，下轮继续`, { "open-url": openUrl });
        finishOnce();
        return;
    }

    // Debug 模式：在脚本结束前打印所有解析到的课程（ID + 标题前15字）
    if (isDebug) {
        try {
            console.log("[Debug] ================== 本次解析课程汇总 ==================");
            if (debugCourses.length === 0) {
                console.log("[Debug] 本次未解析到任何课程数据");
            } else {
                for (const item of debugCourses) {
                    const shortTitle = (item.title || "").toString().slice(0, 15);
                    const statusStr = CONFIG.statusMap[item.status] || item.status;
                    console.log(`[Debug][${item.category}][${statusStr}] ID=${item.id} 标题="${shortTitle}${item.title.length > 15 ? '...' : ''}"`);
                }
                console.log(`[Debug] 共解析课程数: ${debugCourses.length}`);
            }
            console.log("[Debug] ==================================================");
        } catch (e) {
            console.log(`[Debug] 打印课程汇总时出错: ${e}`);
        }
    }

    // 无论是否有通过筛选的新课程通知，只要见过新 ID 就保存缓存，避免下次重复把老活动当新活动
    $.setdata(JSON.stringify(cache), CONFIG.cacheKey);

    // 如果有更新，发送通知并保存新缓存
    if (hasUpdate) {
        flushCollectedNotices();
    } else {
        // Debug 模式下无新课程不发送通知，仅打印日志
        if (isNotifyNoUpdate) {
            $.msg("🔍 监控完成", "", `共获取课程: ${totalFetchedCount}\n未开始课程: ${unstartedCount}\n暂无新课程`, { "open-url": openUrl });
        }
        if (isDebug) {
            console.log(`[Debug] 暂无新课程更新`);
        } else {
            console.log("暂无新课程更新");
        }
    }
    
    if (isDebug && userId && minScore > 0 && signupPolicy() === policy) await runDebugSignup();
    finishOnce();
}

// 接口只读；确认不到状态时不提交报名。401（HTTP 或信封 code===401）上抛由调用方走 Token 失效收尾。
async function getPersonalEnrollment(courseId, headers) {
    if (!["string", "number"].includes(typeof courseId)) return null;
    const id = String(courseId);
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return null;
    // 状态查询统一在这里重试，关闭底层重试，避免请求次数相乘。
    const transient = code => code === 408 || code === 429 || code >= 500 || !code;
    for (let attempt = 1; attempt <= 3; attempt++) {
        if (attempt > 1) {
            const delayMs = 800 * (attempt - 1);
            if (CONFIG._deadlineMs != null && CONFIG._deadlineMs - Date.now() <= delayMs) {
                const error = new Error("本轮预算不足以重试");
                error.budgetExhausted = true;
                throw error;
            }
            console.log(`[Monitor][ID:${id}] 报名状态查询失败，重试第 ${attempt - 1}/2 次`);
            if (typeof setTimeout === "function") await new Promise(resolve => setTimeout(resolve, delayMs));
        }
        try {
            const result = await httpGet(
                `https://qcbldekt.bit.edu.cn/api/course/status?course_id=${id}`, headers, undefined, 0,
            );
            const code = Number(result?.code);
            if (code === 401 || result?.message === "Unauthenticated." || result?.msg === "Unauthenticated.") {
                const err = new Error("HTTP 401");
                err.status = 401;
                throw err;
            }
            if (code !== 200 && !transient(code)) return null;
            const data = result?.data;
            if (code === 200 && ["string", "number"].includes(typeof data?.course_id) &&
                String(data.course_id) === id && typeof data.is_apply === "boolean") return data.is_apply;
        } catch (e) {
            if (e?.status === 401 || e?.budgetExhausted) throw e;
            if (!transient(e?.status)) return null;
        }
    }
    return null;
}

// 从失败响应体提取后端 message（兼容已解析对象 / JSON 字符串 / 纯文本）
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

// 自动报名：预检确认未报名后认领占位再 POST。错误分类：401→Token 失效（释放并停整轮）；
// 4xx（非 401/408/409/429）→明确业务拒绝（释放占位，任务移出列表由调用方处理）；
// 5xx/408/409/429/传输层异常→结果未知（保留占位，不自动重发）
async function autoSignup(courseId, token, headers, beforePost) {
    let enrollment;
    try {
        enrollment = await getPersonalEnrollment(courseId, headers);
    } catch (e) {
        if (e && e.status === 401) return { success: false, skipped: true, tokenExpired: true, message: "登录失效，请重新登录" };
        if (e && e.budgetExhausted) return { success: false, skipped: true, budgetExhausted: true, message: "本轮预算用尽，未确认个人报名状态" };
        throw e;
    }
    if (enrollment !== false) {
        return {
            success: false, skipped: true, alreadyEnrolled: enrollment === true,
            message: enrollment === true ? "已报名" : "无法确认个人报名状态",
        };
    }
    // 复制 headers 并移除 Content-Length
    const reqHeaders = JSON.parse(JSON.stringify(headers));
    delete reqHeaders['Content-Length'];

    const body = {
        course_id: parseInt(courseId),
        template_id: CONFIG.templateId
    };

    const options = {
        url: CONFIG.applyUrl,
        headers: reqHeaders,
        body: JSON.stringify(body),
        method: "POST"
    };

    const release = beforePost && beforePost();
    if (!release) return {
        success: false, skipped: true, message: "账号、队列或安全设置变化，或上次提交待核实；未发起报名"
    };
    async function verifySubmission(unknown) {
        console.log(`[Monitor][ID:${courseId}] 报名回执不明确，正在复查个人报名状态`);
        try {
            const enrolled = await getPersonalEnrollment(courseId, headers);
            if (enrolled === true) return { success: true, message: "复查确认已报名", release };
            if (enrolled === false) unknown.message += "（复查时暂未显示已报名）";
        } catch (e) {
            if (e?.status === 401) unknown.tokenExpired = true;
            else if (e?.budgetExhausted) unknown.budgetExhausted = true;
            else throw e;
        }
        return unknown;
    }
    try {
        const result = await httpPost(options, CONFIG.requestTimeoutMs, 0);
        const envelopeCode = Number(result?.code);
        // 401 信封（含 code:200 但 msg=Unauthenticated.）先判，与报名侧一致
        if (envelopeCode === 401 || result?.message === "Unauthenticated." || result?.msg === "Unauthenticated.") {
            release();
            return { success: false, tokenExpired: true, message: "登录失效，请重新登录" };
        }
        if (envelopeCode === 200) {
            return { success: true, message: result.message || result.msg || "报名成功", release };
        }
        if (Number.isInteger(envelopeCode) && envelopeCode >= 400 && envelopeCode < 500 &&
            envelopeCode !== 408 && envelopeCode !== 409 && envelopeCode !== 429) {
            release();
            return { success: false, businessRejected: true, statusCode: envelopeCode, message: `HTTP ${envelopeCode}: ${extractBackendMessage(result, "报名被拒绝")}` };
        }
        // HTTP 200 信封其余 code（5xx/408/409/429 等）：结果未知，保留占位锁
        return verifySubmission({ success: false, networkError: true, statusCode: Number.isInteger(envelopeCode) ? envelopeCode : undefined, message: `请求结果未知（code=${result?.code}），请核对我的活动；不会自动重发` });
    } catch (e) {
        if (e && e.status === 401) {
            release();
            return { success: false, tokenExpired: true, message: "登录失效，请重新登录" };
        }
        if (e && e.budgetExhausted) {
            // 预算检查在发送前拒绝，POST 未发出，释放占位
            release();
            return { success: false, skipped: true, budgetExhausted: true, message: "本轮预算用尽，未发起报名" };
        }
        if (e && Number.isInteger(e.status) && e.status >= 400 && e.status < 500 &&
            e.status !== 408 && e.status !== 409 && e.status !== 429) {
            release();
            return { success: false, businessRejected: true, statusCode: e.status, message: `HTTP ${e.status}: ${extractBackendMessage(e.body, "报名被拒绝")}` };
        }
        const statusPart = e && Number.isInteger(e.status) ? `（HTTP ${e.status}）` : "";
        return verifySubmission({ success: false, networkError: true, statusCode: e && Number.isInteger(e.status) ? e.status : undefined, message: `请求结果未知${statusPart}，请核对我的活动；不会自动重发` });
    }
}

async function checkSignupList(token, headers, userId, expectedVersions) {
    const list = readSignupQueue();
    if (list && userId) {
        try {
            const retryState = readSignupRetryState();
            if (pruneSignupRetryState(retryState, list, userId)) writeSignupRetryState(retryState);
        } catch (e) { console.log(`[CheckList] 清理待报名重试状态失败: ${e}`); }
    }
    if (!list || !list.length) return false;
    const finishedRows = [];
    const forgetSignupRetry = (item) => {
        try { clearSignupRetry(item, userId); } catch (e) { console.log(`[CheckList] 清理重试状态失败: ${e}`); }
    };
    const retainSignupRetry = (item, reason, notify) => {
        let noted = { terminal: false, notify: true };
        try {
            noted = noteSignupRetry(item, userId, reason, Date.now());
        } catch (e) {
            console.log(`[CheckList][ID:${item && item.id}] 记录重试状态失败: ${e}`);
        }
        if (noted.terminal) {
            finishedRows.push(item);
            console.log(`[CheckList][ID:${item.id}] 连续失败超过24小时（${reason}），移出待报名列表`);
            if (!CONFIG.writesStopped) {
                const holdKey = "bit_sc_apply_hold_" + userId + "_" + item.id;
                if (reason === "hold" || reason === "post") {
                    $.msg("报名结果超过24小时未确认", "", `#${item.id} ${item.title || ""}\n超过24小时仍无法确认上次提交结果，已停止自动重试并移出待报名列表。请先到我的活动确认；确认未报名且已过等待期可删除 BoxJS 的 ${holdKey} 后重新添加。`);
                } else {
                    $.msg("待报名超过24小时，未报名", "", `#${item.id} ${item.title || ""}\n超过24小时仍无法核实，已移出待报名列表，本次未提交报名。可稍后手动核实后重新添加。`);
                }
            }
            return true;
        }
        console.log(`[CheckList][ID:${item.id}] 未完成（${reason}），保留待下轮`);
        if (!CONFIG.writesStopped && noted.notify) notify();
        return false;
    };
    for (const item of list) {
        if (!ownsSignup(item, userId)) continue;
        if (expectedVersions && !expectedVersions.has(JSON.stringify(item))) continue;
        const targetTime = parseSignupTimeMs(item.time);
        if (targetTime !== null && targetTime <= Date.now()) {
            const policy = signupPolicy();
            let skipReason = null;
            try {
                skipReason = await shouldSkipBlacklistedSignup(item.id, item.title, headers, item.score);
            } catch (e) {
                if (e && e.budgetExhausted) {
                    // 预算用尽：先落盘已完成行，再上抛走预算收尾（不生成待核实）
                    finishSignupRows(finishedRows, token);
                    throw e;
                }
                if (e && e.status === 401) {
                    // Token 失效：先落盘已完成行，再向调用方回传整轮停止
                    finishSignupRows(finishedRows, token);
                    return true;
                }
                throw e;
            }
            if (skipReason === "列表分值待核实") {
                retainSignupRetry(item, "score", () => {
                    $.msg(skipReason, "", `#${item.id} ${item.title || ""}\n暂不报名，等待监控从活动列表更新分值。连续 24 小时无法核实后移出待报名列表。`);
                });
                continue;
            }
            if (skipReason === "详情待核实") {
                retainSignupRetry(item, "detail", () => {
                    $.msg("详情待核实", "", `#${item.id} ${item.title || ""}\n详情暂时无法核实，保留待报名任务，下轮复查。24小时内自动复查且不重复提醒。`);
                });
                continue;
            }
            if (skipReason === "详情无法核实") {
                forgetSignupRetry(item);
                $.msg("无法核实，未报名", "", `#${item.id} ${item.title || ""}\n详情无法核实，已移出待报名列表`);
                finishedRows.push(item);
                continue;
            }
            if (skipReason) {
                forgetSignupRetry(item);
                console.log(`[CheckList][ID:${item.id}] 命中${skipReason}，移出待报名列表，不提交报名`);
                finishedRows.push(item);
                continue;
            }
            console.log(`[CheckList][ID:${item.id}] 到达报名时间，开始报名... ${item.title}`);
            let res;
            let claimDiag = null;
            try {
                res = await autoSignup(item.id, token, headers,
                    () => { claimDiag = {}; tryRecoverStaleSignupHold(item.id, userId, claimDiag); return claimSignup(item.id, userId, token, item, policy); });
            } catch (e) {
                if (e && e.budgetExhausted) {
                    finishSignupRows(finishedRows, token);
                    throw e;
                }
                if (e && e.status === 401) {
                    finishSignupRows(finishedRows, token);
                    return true;
                }
                throw e;
            }
            if (CONFIG.writesStopped || $.getdata(CONFIG.tokenKey) !== token) return false;
            if (res.budgetExhausted) {
                finishSignupRows(finishedRows, token);
                const budgetErr = new Error("本轮预算用尽");
                budgetErr.budgetExhausted = true;
                throw budgetErr;
            }
            if (res.tokenExpired) {
                finishSignupRows(finishedRows, token);
                return true;
            }
            
            if (res.success) {
                forgetSignupRetry(item);
                let body = `#${item.id} ${item.title}\n${res.message}`;
                try {
                    const d = await getDurationByIdIfTime(item.id, headers);
                    if (d != null) body += `\n⏱ 时长: ${d}分钟`;
                } catch (_) {}
                if (CONFIG.writesStopped || $.getdata(CONFIG.tokenKey) !== token) return false;
                $.msg("✅ 自动报名成功", "", body);
                // 存储最后一次成功报名的课程（JSON 对象）
                try {
                    const lastObj = { id: item.id, title: item.title || "", time: (new Date()).toISOString(), user_id: userId || null };
                    $.setdata(JSON.stringify(lastObj), CONFIG.lastSignupKey);
                    console.log(`[CheckList] 📝 已记录最后成功报名: ${JSON.stringify(lastObj)}`);
                } catch (e) { console.log(`[CheckList] 记录最后报名失败: ${e}`); }
                // POST 成功拿到 200 即释放占位锁（与报名侧一致），加黑失败不连带锁残留
                try {
                    if (res.release) res.release();
                    const blMsg = addToBlacklist(item.id);
                    console.log(`[CheckList] addToBlacklist: ${blMsg}`);
                } catch (e) { console.log(`[CheckList] 添加黑名单失败: ${e}`); }
                finishedRows.push(item); // 报名成功，移除
                continue;
            } else if (res.alreadyEnrolled) {
                if (ownsSignup(item, userId)) addToBlacklist(item.id);
                forgetSignupRetry(item);
                // 服务器确认已经报名，无需为旧队列再次提交；清除本账号该课程占位锁（token/账号复核，失败不影响主流程）
                try {
                    if ($.getdata(CONFIG.tokenKey) === token && ownsSignup(item, userId)) $.setdata("", "bit_sc_apply_hold_" + userId + "_" + item.id);
                } catch (_) {}
                finishedRows.push(item);
            } else if (res.businessRejected) {
                forgetSignupRetry(item);
                // 明确业务拒绝（服务端未受理）：移出待报名列表，通知带状态码与后端 message
                $.msg("❌ 报名被拒绝", "", `#${item.id} ${item.title || ""}\n${res.message}`);
                finishedRows.push(item);
            } else if (claimDiag && claimDiag.holdBlocked) {
                retainSignupRetry(item, "hold", () => {
                    $.msg("报名被占位锁拦下", "", `#${item.id} ${item.title || ""}（${item.id}）。上次提交结果待核实，请先到我的活动确认；确认未报名且已过等待期可删除 BoxJS 的 bit_sc_apply_hold_${userId}_${item.id} 后重试，未报名，任务保留待下轮复查。24小时内自动复查且不重复提醒。`);
                });
            } else if (res.networkError) {
                retainSignupRetry(item, "post", () => {
                    $.msg("报名结果待核实", "", "#" + item.id + " " + res.message);
                });
            } else if (res.skipped && res.message === "无法确认个人报名状态") {
                retainSignupRetry(item, "status", () => {
                    $.msg("无法确认报名状态", "", `#${item.id} ${item.title || ""}\n无法确认个人报名状态，未提交报名，任务保留。24小时内自动复查且不重复提醒。`);
                });
            } else if (res.skipped) {
                retainSignupRetry(item, "conflict", () => {
                    $.msg("报名未提交", "", `#${item.id} ${item.title || ""}\n${res.message || "未发起报名"}，已保留待报名任务。24小时内自动复查且不重复提醒。`);
                });
            } else {
                console.log(`[CheckList][ID:${item.id}] 未完成: ${res.message}`);
            }
        }
    }
    finishSignupRows(finishedRows, token);
    return false;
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
        let statusRetried = false;

        const attempt = (remaining) => {
            const req = Object.assign({}, options || {});
            // 每次请求前检查剩余看门狗预算：不足则以预算错误拒绝（尚未发送）；超时收缩到剩余预算内，避免单请求跨越看门狗
            const deadline = (typeof CONFIG !== 'undefined' && CONFIG && typeof CONFIG._deadlineMs === 'number') ? CONFIG._deadlineMs : null;
            if (deadline != null) {
                const leftMs = deadline - Date.now();
                if (leftMs <= 0) {
                    const budgetError = new Error("本轮预算用尽");
                    budgetError.budgetExhausted = true;
                    reject(budgetError);
                    return;
                }
                req.timeout = Math.min(timeout, leftMs);
            } else {
                req.timeout = timeout;
            }
            sender(req, (err, resp, data) => {
                if (err) {
                    if (method === "GET" && remaining > 0) {
                        console.log(`[http${method}] 请求失败，重试中(剩余${remaining}次): ${err}`);
                        setTimeout(() => attempt(remaining - 1), 800);
                        return;
                    }
                    reject(err);
                    return;
                }

                const status = Number(resp && (resp.statusCode ?? resp.status));
                if (!Number.isInteger(status) || status < 200 || status >= 300) {
                    // 非 2xx 携带 status 与响应体后 reject（401 不重试），让调用方能按状态判定 Token 失效；
                    // GET 状态码（408/429/502/503）重试至多一次（statusRetried 标志，requestRetries>1 时也不重复），POST 不重试
                    const httpError = new Error(`HTTP ${status}`);
                    httpError.status = status;
                    if (typeof data === "string") {
                        try {
                            httpError.body = JSON.parse(data);
                        } catch (e) {
                            httpError.body = data;
                        }
                    } else {
                        httpError.body = data;
                    }
                    if (method === "GET" && remaining > 0 && !statusRetried && (status === 408 || status === 429 || status === 502 || status === 503)) {
                        statusRetried = true;
                        console.log(`[http${method}] HTTP ${status}，重试中(剩余${remaining}次)`);
                        setTimeout(() => attempt(remaining - 1), 800);
                        return;
                    }
                    reject(httpError);
                    return;
                }
                try {
                    const res = JSON.parse(data);
                    resolve(res);
                } catch (e) {
                    resolve(data);
                }
            });
        };

        attempt(retries);
    });
}

// 接口的 college / grade / student_type 可能是数组、JSON 字符串（如 "[]"）或 null。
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

function normalizeFilterList(value) {
    if (value == null || value === "") return [];
    if (Array.isArray(value)) return value;
    if (typeof value === "string") {
        const text = value.trim();
        if (!text || text === "[]") return [];
        if (text.startsWith("[")) {
            try {
                const parsed = JSON.parse(text);
                return Array.isArray(parsed) ? parsed : [text];
            } catch (_) {
                return [text];
            }
        }
        return [text];
    }
    return [value];
}

// 解析占位锁值里的认领时间戳（毫秒）。锁值格式保持不变：claimSignup 写入纯文本
// "<ms>:<随机串>"（与报名侧一致，claimSignup 只判非空与 release 时等值比较，从不解析内容），
// 因此报名侧写入的锁也能被这里解析；JSON {"t":<ms>} 仅作兼容读取。无时间戳视为最旧（0）。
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
    console.log(`占位锁仍在，结果未知，不自动重发: ${courseId}`);
    return false;
}

function matchesCourseFilters(course, filterCollege, filterGrade, filterType) {
    let isMatch = true;

    // 1. 学院筛选
    if (filterCollege !== "不限") {
        const collegeList = normalizeFilterList(course.college);

        // 课程未限制学院(列表为空)视为匹配；限制了则必须命中目标学院。
        const isUnlimited = collegeList.length === 0;
        const isTargeted = collegeList.some(c => String(c).includes(filterCollege));
        if (!isUnlimited && !isTargeted) {
            isMatch = false;
        }
    }

    // 2. 年级筛选 (例如 "2025级" -> 2025)
    if (isMatch && filterGrade !== "不限") {
        const targetGrade = parseInt(String(filterGrade).replace("级", ""), 10);
        const gradeList = normalizeFilterList(course.grade);
        // gradeList 为空通常表示不限年级，视为匹配。
        if (gradeList.length > 0 && !gradeList.some(g => Number(String(g).replace("级", "")) === targetGrade)) {
            isMatch = false;
        }
    }

    // 3. 类型筛选 (例如 "本科生")
    if (isMatch && filterType !== "不限") {
        const typeList = normalizeFilterList(course.student_type);
        // typeList 为空通常表示不限类型，视为匹配。
        if (typeList.length > 0 && !typeList.some(t => String(t) === filterType)) {
            isMatch = false;
        }
    }

    return isMatch;
}

// 将富文本/HTML 正文转成纯文本，避免标签或实体（如 &nbsp;）导致关键词漏匹配
function stripHtmlToText(value) {
    if (value == null) return "";
    if (Array.isArray(value)) {
        return value.map(stripHtmlToText).filter(Boolean).join("\n");
    }
    if (typeof value === "object") {
        for (const key of ["html", "content", "text", "value", "detail", "address"]) {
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
        // sign_in_address 是 [{address, range, latitude, longitude}] 围栏数组，需提取 address
        const text = (scope === "place" && key === "sign_in_address")
            ? (dektSignInPlace(source[key]) || stripHtmlToText(source[key]))
            : stripHtmlToText(source[key]);
        if (!text) continue;
        fields.push({ field: key, text });
        // 保留原始文本的同时追加清洗后的地点（去掉学校/校区前缀），避免地点黑名单漏匹配
        if (scope === "place" && key === "time_place") {
            const cleaned = dektCleanPlace(dektTimePlace(text));
            if (cleaned && cleaned !== text) fields.push({ field: key, text: cleaned });
        }
    }
    return fields;
}

function findKeywordInFields(fields, keywords) {
    for (const { field, text } of fields) {
        const keyword = keywords.find(kw => text.includes(kw));
        if (keyword) return { keyword, field };
    }
    // 回退匹配：正文被切成多段（如 <p>研</p><p>讨会</p>）时，去掉全部空白后双方再比对
    for (const { field, text } of fields) {
        const strippedText = String(text).replace(/\s+/g, "");
        const keyword = keywords.find(kw => {
            const strippedKw = String(kw).replace(/\s+/g, "");
            return strippedKw && strippedText.includes(strippedKw);
        });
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

// 解析课程时间：无时区裸字符串按 UTC+8 处理；已有偏移/Z 的 ISO 保持原样；
// 数值按毫秒处理，但秒级数值（>=1e9 且 <1e12）自动转毫秒。
// 字符串走严格日历校验（与 parseSignupTimeMs 同思路）：2 月 30 日等非法日期直接返回 null，
// 避免 V8 归一化 / JavaScriptCore 拒绝带来的引擎差异
function parseCourseTimeMs(value) {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value === "number") {
        if (!Number.isFinite(value)) return null;
        return value >= 1e9 && value < 1e12 ? value * 1000 : value;
    }
    const text = String(value).trim();
    if (!text) return null;
    if (/^-?\d+(?:\.\d+)?$/.test(text)) {
        const num = Number(text);
        return num >= 1e9 && num < 1e12 ? num * 1000 : num;
    }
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

// 仅当报名开始时间在最近 24 小时内（允许 5 分钟时钟误差）才视为“新开放报名”，防止长期活动/时间缺失被误抢
function isRecentlyStartedSignup(course, nowMs, maxAgeMs = 24 * 60 * 60 * 1000) {
    if (!course || typeof course !== "object") return false;
    const signStartMs = parseCourseTimeMs(course.sign_start_time);
    if (signStartMs === null) return false;
    const ageMs = nowMs - signStartMs;
    return ageMs >= -5 * 60 * 1000 && ageMs <= maxAgeMs;
}

// 详情拉取并分类：ok=拿到详情（按 id 缓存进程内） / transient=网络/超时/非2xx/5xx/429（可下轮复查）
// / structural=信封 code:-1 记录不存在或 200 无 data（终局）。401/预算抛出给调用方收尾；失败不缓存以免毒化本轮复查
async function fetchCourseDetailChecked(courseId, headers, detailCache) {
    const id = ["string", "number"].includes(typeof courseId) ? String(courseId) : "";
    if (!/^[1-9]\d*$/.test(id)) return { kind: "structural" };
    if (detailCache && typeof detailCache.get === "function" && detailCache.has(id)) {
        return { kind: "ok", detail: detailCache.get(id) };
    }
    let resp;
    try {
        resp = await httpGet(`https://qcbldekt.bit.edu.cn/api/course/info/${id}`, headers);
    } catch (e) {
        if (e && e.status === 401) throw e;
        if (e && e.budgetExhausted) throw e;
        console.log(`[Monitor][ID:${id}] 获取课程详情失败（瞬时）: ${e}`);
        return { kind: "transient" };
    }
    const envelopeCode = Number(resp?.code);
    const envelopeText = resp?.message || resp?.msg || "";
    if (envelopeCode === 401 || envelopeText === "Unauthenticated.") {
        const err = new Error("HTTP 401");
        err.status = 401;
        throw err;
    }
    if (envelopeCode === -1 || String(envelopeText).includes("不存在")) return { kind: "structural" };
    if (envelopeCode === 200 && resp.data && typeof resp.data === "object" && !Array.isArray(resp.data)) {
        if (detailCache && typeof detailCache.set === "function") detailCache.set(id, resp.data);
        return { kind: "ok", detail: resp.data };
    }
    if (envelopeCode === 200) return { kind: "structural" }; // 200 但无 data/data 非对象，无可校验字段
    return { kind: "transient" };
}

// 标题、正文、地点三个黑名单分别只匹配对应字段；需要详情且本地未命中时按需拉取
async function matchCourseBlacklist(course, titleKeywords, bodyKeywords, placeKeywords, headers, detailCache) {
    if (!course) return null;
    const titles = (Array.isArray(titleKeywords) ? titleKeywords : []).map(kw => String(kw).trim()).filter(Boolean);
    const bodies = (Array.isArray(bodyKeywords) ? bodyKeywords : []).map(kw => String(kw).trim()).filter(Boolean);
    const places = (Array.isArray(placeKeywords) ? placeKeywords : []).map(kw => String(kw).trim()).filter(Boolean);

    if (titles.length > 0) {
        const titleHit = findKeywordInFields(collectCourseTextFields(course, "title"), titles);
        if (titleHit) return { ...titleHit, scope: "title" };
    }

    if (bodies.length > 0) {
        const bodyHit = findKeywordInFields(collectCourseTextFields(course, "body"), bodies);
        if (bodyHit) return { ...bodyHit, scope: "body" };
    }
    if (places.length > 0) {
        const placeHit = findKeywordInFields(collectCourseTextFields(course, "place"), places);
        if (placeHit) return { ...placeHit, scope: "place" };
    }

    // 按作用域决定是否拉详情：正文须有真实正文字段文本（仅 summary/remark 摘要不算已拿到正文），
    // 地点须有非空地点文本；对应范围本地已提取到文本且未命中时跳过详情，保留少请求优化
    const hasLocalBodyText = collectCourseTextFields(course, "body").some(
        f => f.field !== "summary" && f.field !== "remark"
    );
    const hasLocalPlaceText = collectCourseTextFields(course, "place").length > 0;
    const needBodyDetail = bodies.length > 0 && !hasLocalBodyText;
    const needPlaceDetail = places.length > 0 && !hasLocalPlaceText;
    const needTitleDetail = titles.length > 0 && !collectCourseTextFields(course, "title").length;
    if (!needBodyDetail && !needPlaceDetail && !needTitleDetail) return null;
    if (!headers) return { scope: "unverified", reason: "transient" };

    const fetched = await fetchCourseDetailChecked(course.id, headers, detailCache);
    if (fetched.kind === "transient") return { scope: "unverified", reason: "transient" };
    if (fetched.kind !== "ok") return { scope: "unverified", reason: "structural" };
    const detail = fetched.detail;
    const detailId = detail?.id ?? detail?.course_id;
    if (!["string", "number"].includes(typeof detailId) || String(detailId) !== String(course.id)) {
        return { scope: "unverified", reason: "structural" };
    }

    // 详情明确未审核时，不以旧列表状态为准
    if (!isCourseApproved(detail)) {
        return { keyword: "未审核", field: "approval_status", scope: "approval" };
    }
    // 详情标题复检：到点复查旧标题或组织方改标题时，详情标题也要匹配标题黑名单
    if (titles.length > 0) {
        const detailTitleHit = findKeywordInFields(collectCourseTextFields(detail, "title"), titles);
        if (detailTitleHit) return { ...detailTitleHit, scope: "title" };
    }
    if (bodies.length > 0) {
        const detailBodyHit = findKeywordInFields(collectCourseTextFields(detail, "body"), bodies);
        if (detailBodyHit) return { ...detailBodyHit, scope: "body" };
    }
    if (places.length > 0) {
        const detailPlaceHit = findKeywordInFields(collectCourseTextFields(detail, "place"), places);
        if (detailPlaceHit) return { ...detailPlaceHit, scope: "place" };
    }
    if ((needBodyDetail && !collectCourseTextFields(detail, "body").some(f => !["summary", "remark"].includes(f.field))) ||
        (needPlaceDetail && !collectCourseTextFields(detail, "place").length) ||
        (needTitleDetail && !collectCourseTextFields(detail, "title").length)) return { scope: "unverified", reason: "structural" };
    return null;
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
// 返回 null=可报名；401 抛出由调用方走 Token 失效收尾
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
    const fetched = await fetchCourseDetailChecked(courseId, headers, null);
    if (fetched.kind === "transient") return "详情待核实";
    if (fetched.kind !== "ok") return "详情无法核实";
    const detail = fetched.detail;
    const detailId = detail?.id ?? detail?.course_id;
    if (!["string", "number"].includes(typeof detailId) || String(detailId) !== idStr) return "详情无法核实";
    const categorySkip = autoCategoryBlacklistSkip(detail);
    if (categorySkip) return categorySkip;
    if (!isCourseApproved(detail)) return "未审核活动";
    // 先命中类（标题/正文/地点），后缺失类逐 scope 判断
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
    if (titles.length > 0 && !collectCourseTextFields(detail, "title").length) return "详情无法核实";
    if (bodies.length > 0 && !collectCourseTextFields(detail, "body").some(f => f.field !== "summary" && f.field !== "remark")) return "详情无法核实";
    if (places.length > 0 && !collectCourseTextFields(detail, "place").length) return "详情无法核实";
    return null;
}

// === 活动时间/地点解析（移植自 bit-hub _schedule_grid.html，见 docs/known-pitfalls.md）===
// 真实活动时间多藏在 time_place/body 自由文本；sign_in_start_time/sign_out_end_time/
// sign_start_time/duration 是签到/签退窗或报名门槛，不能当活动占用时间。
var DEKT_BODY_KEYS = [
  'body', 'detail', 'content', 'description', 'intro', 'course_detail', 'course_content',
  'activity_detail', 'activity_content', 'summary', 'remark', 'complate_comment'
];
var DEKT_INSTRUCTION_RE = /请|注意|随机|即可|结束后|联系|协助|群内|扫码|收集|录入/;
var DEKT_TEXT_KEYS = ['time_place', 'body', 'content', 'activity_content', 'activity_detail', 'summary', 'remark'];
var DEKT_ANCHOR_KEYS = [
  'activity_start_time', 'activity_end_time', 'sign_out_end_time', 'sign_in_start_time',
  'sign_out_start_time', 'sign_in_end_time', 'created_at'
];
var DEKT_CN_CHARS = '零〇一二两三四五六七八九十';
var DEKT_MER_PAT = '(?:上午|下午|中午|晚上|傍晚|早上|早晨|凌晨|晚|早)';
var DEKT_SEP_PAT = '(?:[-~～—–－至到])';
var DEKT_HOUR_PAT = '(?:\\d{1,2}|[' + DEKT_CN_CHARS + ']{1,3})';
var DEKT_CLOCK_PAT = '\\d{1,2}[:：]\\d{2}(?:[:：]\\d{2})?';
var DEKT_POINT_PAT = DEKT_HOUR_PAT + '\\s*(?:点|时)(?:\\s*(?:半|' + DEKT_HOUR_PAT + '\\s*分))?';
var DEKT_ATOM_PAT = '(?:' + DEKT_CLOCK_PAT + '|' + DEKT_POINT_PAT + ')';
var DEKT_RANGE_RE = new RegExp(
  '(?:约\\s*)?(?:' +
    '(?:(' + DEKT_MER_PAT + ')\\s*)?' +
    '(' + DEKT_HOUR_PAT + ')\\s*' + DEKT_SEP_PAT + '\\s*(?:约\\s*)?' +
    '(' + DEKT_HOUR_PAT + ')\\s*(?:点|时)(?:\\s*(半|' + DEKT_HOUR_PAT + '\\s*分))?' +
    '|' +
    '(?:(' + DEKT_MER_PAT + ')\\s*)?' +
    '(' + DEKT_ATOM_PAT + ')\\s*(?:约\\s*)?' + DEKT_SEP_PAT + '\\s*(?:约\\s*)?' +
    '(?:(' + DEKT_MER_PAT + ')\\s*)?' +
    '(' + DEKT_ATOM_PAT + ')' +
  ')(?:\\s*约)?', 'g');
var DEKT_SINGLE_RE = new RegExp(
  '(?:约\\s*)?(?:(' + DEKT_MER_PAT + ')\\s*)?(' + DEKT_ATOM_PAT + ')(?:\\s*约)?', 'g');
var DEKT_DATE_RE = new RegExp(
  '(\\d{4})\\s*年\\s*(\\d{1,2})\\s*月\\s*(\\d{1,2})(?![0-9])\\s*[日号]?' +
  '|' +
  '(\\d{4})\\s*[-\\/.]\\s*(\\d{1,2})\\s*[-\\/.]\\s*(\\d{1,2})(?![0-9])' +
  '|' +
  '(\\d{1,2})\\s*月\\s*(\\d{1,2})(?![0-9])\\s*[日号]?' +
  '|' +
  '(?:周|星期)[一二三四五六日天]\\s*[（(]\\s*(\\d{1,2})\\s*[日号]\\s*[）)]' +
  '|' +
  '(\\d{1,2})\\.(\\d{1,2})(?![0-9.])', 'g');

function dektPad2(n) {
  return (n < 10 ? '0' : '') + n;
}

function dektFmtMinute(min) {
  var m = Math.round(Number(min));
  if (!Number.isFinite(m)) return '';
  if (m < 0) m = 0;
  if (m > 1439) m = 1439;
  return dektPad2(Math.floor(m / 60)) + ':' + dektPad2(m % 60);
}

// 中文/阿拉伯数字 → 整数 (支持 0-99: 七/两/十/十一/二十三), 非法返回 -1。
function dektCnNumber(text) {
  var s = String(text == null ? '' : text).trim();
  if (!s) return -1;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  var digits = {
    '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
    '五': 5, '六': 6, '七': 7, '八': 8, '九': 9
  };
  var tenAt = s.indexOf('十');
  if (tenAt >= 0) {
    if (s.indexOf('十', tenAt + 1) >= 0) return -1;
    var left = s.slice(0, tenAt);
    var right = s.slice(tenAt + 1);
    var tens = left === '' ? 1 : digits[left];
    if (tens == null) return -1;
    var total = tens * 10;
    if (right !== '') {
      if (right.length !== 1 || digits[right] == null) return -1;
      total += digits[right];
    }
    return total;
  }
  var value = 0;
  for (var i = 0; i < s.length; i++) {
    var d = digits[s.charAt(i)];
    if (d == null) return -1;
    value = value * 10 + d;
  }
  return value;
}

// 上午/下午等前缀修饰小时: 下午/晚上/傍晚/晚/中午 的 1-11 点 +12; 上午/早/凌晨 的 12 点 → 0。
function dektApplyMeridiem(hour, word) {
  if (!word) return hour;
  if (/^(?:下午|晚上|傍晚|晚|中午)$/.test(word)) {
    return (hour >= 1 && hour <= 11) ? hour + 12 : hour;
  }
  if (/^(?:上午|早上|早晨|早|凌晨)$/.test(word)) {
    return hour === 12 ? 0 : hour;
  }
  return hour;
}

// 单个时刻 atom → 当日分钟; 非法返回 -1。支持 HH:MM(:SS) 与 H点/时(半|M分) 含中文数字。
function dektParseTimeAtom(text) {
  var s = String(text == null ? '' : text).replace(/\s+/g, '');
  var m = /^(\d{1,2})[:：](\d{1,2})(?:[:：](\d{1,2}))?$/.exec(s);
  if (m) {
    var h = parseInt(m[1], 10);
    var mi = parseInt(m[2], 10);
    if (m[3] !== undefined && parseInt(m[3], 10) > 59) return -1;
    if (h > 24 || mi > 59) return -1;
    if (h === 24 && mi !== 0) return -1;
    return h * 60 + mi;
  }
  var num = '[0-9]{1,2}|[' + DEKT_CN_CHARS + ']{1,3}';
  var re = new RegExp('^(' + num + ')[点时](?:半|(' + num + ')分)?$');
  m = re.exec(s);
  if (!m) return -1;
  var hh = dektCnNumber(m[1]);
  var mm = 0;
  if (/半$/.test(s)) mm = 30;
  else if (m[2] !== undefined && m[2] !== '') mm = dektCnNumber(m[2]);
  if (hh < 0 || hh > 24 || mm < 0 || mm > 59) return -1;
  if (hh === 24 && mm !== 0) return -1;
  return hh * 60 + mm;
}

function dektShiftClock(minutes, mer) {
  if (minutes < 0) return -1;
  var h = Math.floor(minutes / 60);
  var mm = minutes % 60;
  return dektApplyMeridiem(h, mer) * 60 + mm;
}

// 起始位前一位与匹配首字符同为数字才算粘连 (避免「4.7下午13:00」「2026.6.19上午9:30」被日期末位数字误杀)。
function dektTimeEdgeOk(s, start, end) {
  if (start > 0) {
    var prev = s.charAt(start - 1);
    if (/[0-9]/.test(prev) && /[0-9]/.test(s.charAt(start))) return false;
    if ((prev === ':' || prev === '：') && /[0-9]/.test(s.charAt(start - 2))) return false;
  }
  if (end < s.length) {
    var next = s.charAt(end);
    if (/[0-9]/.test(next)) return false;
    if ((next === ':' || next === '：') && /[0-9]/.test(s.charAt(end + 1))) return false;
  }
  return true;
}

function dektOverlaps(spans, start, end) {
  for (var i = 0; i < spans.length; i++) {
    if (start < spans[i][1] && end > spans[i][0]) return true;
  }
  return false;
}

// 全文时间 token: 区间优先于单点, 单点不与已匹配区间重叠; 按 index 升序。
// 返回 [{index, end, start, endMin|null}] (当日分钟; 单点 endMin=null)。
function dektFindTimes(text) {
  var s = String(text == null ? '' : text);
  var out = [];
  var spans = [];
  var re = new RegExp(DEKT_RANGE_RE.source, 'g');
  var m, idx, eidx, startMin, endMin, bad, h1, h2, minPart, mer1, mer2, a1, a2;
  while ((m = re.exec(s)) !== null) {
    if (m[0] === '') { re.lastIndex++; continue; }
    idx = m.index;
    eidx = idx + m[0].length;
    startMin = -1;
    endMin = -1;
    bad = !dektTimeEdgeOk(s, idx, eidx);
    if (!bad) {
      if (m[2] !== undefined) {
        // 小时段: 20-21点 / 9-11点 / 下午2-4点
        h1 = dektCnNumber(m[2]);
        h2 = dektCnNumber(m[3]);
        mer1 = m[1] ? m[1].trim() : '';
        minPart = 0;
        if (m[4]) {
          if (m[4] === '半') minPart = 30;
          else {
            minPart = dektCnNumber(m[4].replace(/分/g, '').trim());
            if (minPart < 0 || minPart > 59) bad = true;
          }
        }
        if (h1 < 0 || h2 < 0 || h1 > 24 || h2 > 24) bad = true;
        if (!bad) {
          startMin = dektApplyMeridiem(h1, mer1) * 60;
          endMin = dektApplyMeridiem(h2, mer1) * 60 + minPart;
          if (endMin <= startMin && endMin + 720 > startMin && endMin + 720 <= 1440) endMin += 720;
          if (startMin < 0 || startMin >= 1440 || endMin > 1440 || endMin <= startMin) bad = true;
        }
      } else if (m[6] !== undefined) {
        // 完整时刻区间: 14:10-约16:00 / 下午1:30-3:30 / 14时30分至15时30分
        mer1 = m[5] ? m[5].trim() : '';
        mer2 = m[7] ? m[7].trim() : '';
        a1 = dektParseTimeAtom(m[6]);
        a2 = dektParseTimeAtom(m[8]);
        if (a1 < 0 || a2 < 0) bad = true;
        else {
          startMin = dektShiftClock(a1, mer1);
          endMin = dektShiftClock(a2, mer2 || mer1);
          if (endMin <= startMin && endMin + 720 > startMin && endMin + 720 <= 1440) endMin += 720;
          if (startMin < 0 || startMin >= 1440 || endMin > 1440 || endMin <= startMin) bad = true;
        }
      } else {
        bad = true;
      }
    }
    if (bad) { re.lastIndex = idx + 1; continue; }
    out.push({ index: idx, end: eidx, start: startMin, endMin: endMin });
    spans.push([idx, eidx]);
  }
  re = new RegExp(DEKT_SINGLE_RE.source, 'g');
  var tm, sm;
  while ((m = re.exec(s)) !== null) {
    if (m[0] === '') { re.lastIndex++; continue; }
    idx = m.index;
    eidx = idx + m[0].length;
    tm = dektParseTimeAtom(m[2]);
    if (tm < 0) { re.lastIndex = idx + 1; continue; }
    if (!dektTimeEdgeOk(s, idx, eidx)) { re.lastIndex = idx + 1; continue; }
    if (dektOverlaps(spans, idx, eidx)) { re.lastIndex = idx + 1; continue; }
    sm = dektShiftClock(tm, m[1] ? m[1].trim() : '');
    if (sm < 0 || sm >= 1440) { re.lastIndex = idx + 1; continue; }
    out.push({ index: idx, end: eidx, start: sm, endMin: null });
  }
  out.sort(function (a, b) { return a.index - b.index; });
  return out;
}

function dektValidYmd(y, m, d) {
  if (!(y >= 1900 && y <= 2999) || !(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return null;
  var dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return { y: y, m: m, d: d, iso: y + '-' + dektPad2(m) + '-' + dektPad2(d) };
}

// 全文日期 token: 完整日期 / M月D日 / 周X（D日）/ M.D; 校验真实日历, 非法跳过。
// 返回 [{index, end, y, m, d, iso}] (按 index 升序); 无年份/月日的形态用 anchor 补全。
function dektFindDates(text, anchor) {
  var s = String(text == null ? '' : text);
  var out = [];
  var re = new RegExp(DEKT_DATE_RE.source, 'g');
  var m, idx, eidx, prev, y, mo, da, v;
  while ((m = re.exec(s)) !== null) {
    if (m[0] === '') { re.lastIndex++; continue; }
    idx = m.index;
    eidx = idx + m[0].length;
    prev = idx > 0 ? s.charAt(idx - 1) : '';
    if (m[10] !== undefined) {
      if (/[0-9.]/.test(prev)) continue;
      if (/^\s*[-~～—–－至到]\s*\d/.test(s.slice(eidx))) continue;
      if (/(?:^|[^0-9])\d{1,2}\.\d{1,2}\s*[-~～—–－至到]\s*$/.test(s.slice(Math.max(0, idx - 12), idx))) continue;
      if (!anchor || anchor.y == null) continue;
      y = anchor.y; mo = +m[10]; da = +m[11];
    } else if (m[7] !== undefined) {
      if (/[0-9]/.test(prev)) continue;
      if (!anchor || anchor.y == null) continue;
      y = anchor.y; mo = +m[7]; da = +m[8];
    } else if (m[9] !== undefined) {
      if (!anchor || anchor.y == null || anchor.m == null) continue;
      y = anchor.y; mo = anchor.m; da = +m[9];
    } else if (m[4] !== undefined) {
      if (/[0-9]/.test(prev)) continue;
      y = +m[4]; mo = +m[5]; da = +m[6];
    } else if (m[1] !== undefined) {
      if (/[0-9]/.test(prev)) continue;
      y = +m[1]; mo = +m[2]; da = +m[3];
    } else {
      continue;
    }
    v = dektValidYmd(y, mo, da);
    if (!v) continue;
    out.push({ index: idx, end: eidx, y: v.y, m: v.m, d: v.d, iso: v.iso });
  }
  return out;
}

function dektDateFromText(text) {
  var list = dektFindDates(text, null);
  if (!list.length) return null;
  return { y: list[0].y, m: list[0].m, d: list[0].d, iso: list[0].iso };
}

function dektAnchorDate(row, firstDayMs) {
  var r = row || {};
  for (var i = 0; i < DEKT_ANCHOR_KEYS.length; i++) {
    var d = dektDateFromText(r[DEKT_ANCHOR_KEYS[i]]);
    if (d) return d;
  }
  var ms = Number(firstDayMs);
  if (Number.isFinite(ms)) {
    var dt = new Date(ms);
    var v = dektValidYmd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
    if (v) return { y: v.y, m: v.m, d: v.d, iso: v.iso };
  }
  return null;
}

// 文本里显式的「(活动)时长约/为 N 分钟」; 只认分钟数, 不读 row.duration(完成门槛)。
function dektTextDuration(text) {
  var m = /(?:活动)?时长\s*约?\s*为?\s*(\d+)\s*分钟/.exec(String(text == null ? '' : text));
  if (!m) return null;
  var mins = parseInt(m[1], 10);
  return mins > 0 ? mins : null;
}

// 文本取时段: 按日期 token 找「该日期之后、下一日期之前」的第一组时间 token;
// 时间紧邻在日期前 (≤12 字符) 也接受; 截止/报名类行跳过; 跨日连续跨度整段返回 null。
// 返回 {date:{y,m,d,iso}, startMin, endMin|null}。
function dektTextSlot(text, anchor) {
  var raw = String(text == null ? '' : text);
  if (!raw.trim()) return null;
  var s = dektStripHtml(raw);
  if (!s) return null;
  var dates = dektFindDates(s, anchor);
  var times = dektFindTimes(s);
  if (!times.length) return null;
  if (!dates.length) {
    if (!anchor || anchor.y == null || anchor.m == null || anchor.d == null) return null;
    return {
      date: { y: anchor.y, m: anchor.m, d: anchor.d, iso: anchor.iso },
      startMin: times[0].start,
      endMin: times[0].endMin
    };
  }
  var skipRe = /即日起|截止|报名期|打卡期|提交期|提交时间|报名时间|前提交|前完成|前发送|前上传|前将|之前|截至/;
  function lineAt(pos) {
    var a = pos;
    while (a > 0 && s.charAt(a - 1) !== '\n' && s.charAt(a - 1) !== '\r') a--;
    var b = pos;
    while (b < s.length && s.charAt(b) !== '\n' && s.charAt(b) !== '\r') b++;
    return s.slice(a, b);
  }
  for (var i = 0; i < dates.length; i++) {
    var date = dates[i];
    if (skipRe.test(lineAt(date.index))) continue;
    var nextIdx = i + 1 < dates.length ? dates[i + 1].index : s.length;
    var windowTimes = [];
    for (var j = 0; j < times.length; j++) {
      if (times[j].index >= date.end && times[j].index < nextIdx) windowTimes.push(times[j]);
    }
    if (windowTimes.length) {
      if (i + 1 < dates.length) {
        var lastEnd = windowTimes[windowTimes.length - 1].end;
        var gap = s.slice(lastEnd, nextIdx);
        if (/^[\s,，、;；:：]*[-~～—–－至到][\s,，、;；:：]*$/.test(gap)) return null;
      }
      return {
        date: { y: date.y, m: date.m, d: date.d, iso: date.iso },
        startMin: windowTimes[0].start,
        endMin: windowTimes[0].endMin
      };
    }
    var prevEnd = i > 0 ? dates[i - 1].end : 0;
    var beforeTimes = [];
    for (var k = 0; k < times.length; k++) {
      if (times[k].index >= prevEnd && times[k].end <= date.index) beforeTimes.push(times[k]);
    }
    if (beforeTimes.length) {
      var lastBefore = beforeTimes[beforeTimes.length - 1];
      if (date.index - lastBefore.end <= 12) {
        return {
          date: { y: date.y, m: date.m, d: date.d, iso: date.iso },
          startMin: beforeTimes[0].start,
          endMin: beforeTimes[0].endMin
        };
      }
    }
  }
  return null;
}

// 结构化字段 activity_start_time / activity_end_time (ISO 或中文日期时刻); 无钟点返回 null。
function dektStructuredTime(text) {
  if (text == null) return null;
  var s = String(text);
  if (!s.trim()) return null;
  var dates = dektFindDates(s, null);
  if (!dates.length) return null;
  var date = dates[0];
  var times = dektFindTimes(s);
  for (var i = 0; i < times.length; i++) {
    if (times[i].index >= date.end) {
      return { iso: date.iso, startMin: times[i].start, endMin: times[i].endMin };
    }
  }
  return null;
}

// 合并开始/结束并兜底, 返回 {iso,y,m,d,startMin,endMin} 或 null。
function dektResolveTime(row, firstDayMs) {
  var r = row || {};
  var anchor = dektAnchorDate(r, firstDayMs);
  var slot = null;
  var slotText = '';
  for (var i = 0; i < DEKT_TEXT_KEYS.length; i++) {
    var raw = r[DEKT_TEXT_KEYS[i]];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    var got = dektTextSlot(raw, anchor);
    if (got) { slot = got; slotText = raw; break; }
  }
  var startMin = -1;
  var iso = '';
  var y = 0, m = 0, d = 0;
  var endMin = null;
  if (slot) {
    startMin = slot.startMin;
    iso = slot.date.iso;
    y = slot.date.y; m = slot.date.m; d = slot.date.d;
    if (slot.endMin != null && slot.endMin > startMin) endMin = slot.endMin;
  } else {
    var st = dektStructuredTime(r.activity_start_time);
    if (!st) return null;
    startMin = st.startMin;
    iso = st.iso;
    var parts = iso.split('-');
    y = parseInt(parts[0], 10);
    m = parseInt(parts[1], 10);
    d = parseInt(parts[2], 10);
    if (st.endMin != null && st.endMin > startMin) endMin = st.endMin;
  }
  if (!Number.isFinite(startMin) || startMin < 0) return null;
  if (endMin == null) {
    var endSt = dektStructuredTime(r.activity_end_time);
    if (endSt && endSt.iso === iso) {
      var eb = (endSt.endMin != null && endSt.endMin > startMin) ? endSt.endMin : endSt.startMin;
      if (eb > startMin) endMin = eb;
    }
  }
  if (endMin == null) {
    var dur = slotText ? dektTextDuration(dektStripHtml(slotText)) : null;
    if (dur == null) {
      for (var j = 0; j < DEKT_TEXT_KEYS.length; j++) {
        var tx = r[DEKT_TEXT_KEYS[j]];
        if (typeof tx !== 'string' || !tx.trim()) continue;
        var dv = dektTextDuration(dektStripHtml(tx));
        if (dv != null) { dur = dv; break; }
      }
    }
    if (dur != null && dur > 0) endMin = startMin + dur;
  }
  if (endMin == null) {
    var so = dektStructuredTime(r.sign_out_start_time);
    if (so && so.iso === iso && so.startMin > startMin) endMin = so.startMin;
  }
  if (endMin == null) endMin = startMin + 120;
  endMin = Math.min(endMin, 1439);
  if (endMin <= startMin) endMin = Math.min(startMin + 60, 1439);
  return { iso: iso, y: y, m: m, d: d, startMin: startMin, endMin: endMin };
}

// 分钟 → 浮点节位 (0..N+1): 每节等权、节内线性插值、空档归下一节起点;
// 末节按真实起止 (官方作息表 20:10-20:55), 20:55 之后映射到新增的「晚间」行 [N, N+1]
// (20:55-22:30), 不再把 20:10-24:00 压进末节行。
function dektPositiveId(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 1) return '';
    return String(value);
  }
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) return value.trim();
  return '';
}

function dektActivityId(row) {
  var r = row || {};
  return dektPositiveId(r.course_id) || dektPositiveId(r.id);
}

function dektCleanFragment(text) {
  return String(text || '')
    .replace(/^(?:打卡地点|地点|位置)\s*[:：]\s*/, '')
    .replace(/^[;；,，\s]+|[;；。．\s]+$/g, '')
    .trim();
}

function dektAcceptPlace(fragment, raw) {
  var text = dektCleanFragment(fragment);
  if (!text || text === String(raw || '').trim()) return '';
  if (DEKT_INSTRUCTION_RE.test(text)) return '';
  return text;
}

function dektSignInPlace(value) {
  var list = [];
  if (Array.isArray(value)) list = value;
  else if (value && typeof value === 'object') list = [value];
  var parts = [];
  for (var i = 0; i < list.length; i++) {
    var item = list[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    if (typeof item.address !== 'string' || !item.address.trim()) continue;
    parts.push(item.address.trim());
  }
  return parts.join('、');
}

function dektIsTimeLine(line) {
  var s = String(line || '').replace(/：/g, ':');
  if (/^\s*(?:时间|活动时间|活动开始|开始时间)\s*:/.test(s)) return true;
  if (/\d{1,2}:\d{2}\s*[-~～至到]\s*(?:约\s*)?\d{1,2}:\d{2}/.test(s)) return true;
  if (/\d{4}-\d{1,2}-\d{1,2}/.test(s) && /\d{1,2}:\d{2}/.test(s)) return true;
  return false;
}

function dektRestAfterClock(raw) {
  var s = String(raw == null ? '' : raw).replace(/：/g, ':');
  var re = /(?:^|[^0-9:])\d{1,2}:\d{2}(?::\d{2})?(?![0-9:])/g;
  var m, last = null;
  while ((m = re.exec(s))) last = m;
  if (!last) return '';
  return s.slice(last.index + last[0].length);
}

function dektTimePlace(text) {
  if (text == null) return '';
  var raw = String(text);
  if (!raw.trim()) return '';
  var labeled = /(?:打卡地点|地点|位置)\s*[:：]\s*([^\n\r;；]*)/g;
  var hit;
  while ((hit = labeled.exec(raw))) {
    var named = dektAcceptPlace(hit[1], raw);
    if (named) return named;
  }
  var lines = raw.split(/\r?\n/).map(function (line) { return line.trim(); }).filter(Boolean);
  var timeIdx = -1;
  for (var i = 0; i < lines.length; i++) {
    if (dektIsTimeLine(lines[i])) { timeIdx = i; break; }
  }
  if (timeIdx >= 0) {
    for (var j = timeIdx + 1; j < lines.length; j++) {
      if (DEKT_INSTRUCTION_RE.test(lines[j])) continue;
      var next = dektAcceptPlace(lines[j], raw);
      if (next) return next;
    }
  }
  return dektAcceptPlace(dektRestAfterClock(raw), raw);
}

// 地点清洗: 去掉学校/校区前缀与空括号, 保留真正的位置名 (文博中心大剧院、东区、理教105 等)。
function dektCleanPlace(text) {
  var s = String(text == null ? '' : text).trim();
  if (!s) return '';
  s = s.replace(/（/g, '(').replace(/）/g, ')');
  s = s.replace(/北京理工大学|北理工/g, '');
  s = s.replace(/(?:良乡|中关村|房山)校区/g, '');
  s = s.replace(/北校区/g, '');
  s = s.replace(/\(\s*\)/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  while (s.charAt(0) === '(' && s.charAt(s.length - 1) === ')' && s.indexOf('(', 1) === -1) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/^[\s,，、;；:：\-—]+|[\s,，、;；:：\-—]+$/g, '');
  return s;
}

function dektPlace(row) {
  var r = row || {};
  var raw = '';
  if (typeof r.activity_address === 'string' && r.activity_address.trim()) raw = r.activity_address.trim();
  var cleaned = dektCleanPlace(raw);
  if (cleaned) return cleaned;
  // sign_in_address 常只是校区级地理围栏 (北京理工大学(良乡校区)); 清洗后为空则回退正文地点。
  cleaned = dektCleanPlace(dektSignInPlace(r.sign_in_address));
  if (cleaned) return cleaned;
  return dektCleanPlace(dektTimePlace(r.time_place));
}

function dektWindowText(start, end) {
  var a = start == null ? '' : String(start).trim();
  var b = end == null ? '' : String(end).trim();
  if (a && b) return a + ' – ' + b;
  return a || b;
}

function dektCompletionLabel(flag) {
  var text = String(flag == null ? '' : flag).trim().toLowerCase();
  if (text === 'time') return '打卡';
  if (text === 'complate' || text === 'complete') return '提交作品';
  return '';
}

function dektStripHtml(text) {
  var s = String(text == null ? '' : text);
  s = s.replace(/<script[\s\S]*?<\/script>/gi, '');
  s = s.replace(/<style[\s\S]*?<\/style>/gi, '');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/p>/gi, '\n');
  s = s.replace(/<[^>]*>/g, '');
  s = s.replace(/&nbsp;/gi, ' ');
  s = s.replace(/&lt;/gi, '<');
  s = s.replace(/&gt;/gi, '>');
  s = s.replace(/&quot;/gi, '"');
  s = s.replace(/&#39;|&apos;/gi, "'");
  s = s.replace(/&amp;/gi, '&');
  s = s.replace(/[ \t]+\n/g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

function dektBodyText(detail) {
  var d = detail || {};
  for (var i = 0; i < DEKT_BODY_KEYS.length; i++) {
    var raw = d[DEKT_BODY_KEYS[i]];
    if (typeof raw !== 'string') continue;
    var text = dektStripHtml(raw);
    if (text) return text;
  }
  return '';
}

// 通知展示用：只输出真实活动时间（无显式区间不编造结束时刻）。
function formatCourseActivityTime(row, nowMs) {
    const r = row || {};
    const anchor = dektAnchorDate(r, nowMs == null ? Date.now() : nowMs);
    for (const key of DEKT_TEXT_KEYS) {
        const raw = r[key];
        if (typeof raw !== "string" || !raw.trim()) continue;
        const got = dektTextSlot(raw, anchor);
        if (got) {
            const start = got.date.iso + " " + dektFmtMinute(got.startMin);
            return got.endMin != null && got.endMin > got.startMin
                ? start + "-" + dektFmtMinute(got.endMin)
                : start;
        }
    }
    const st = dektStructuredTime(r.activity_start_time);
    if (st) {
        const start = st.iso + " " + dektFmtMinute(st.startMin);
        if (st.endMin != null && st.endMin > st.startMin) return start + "-" + dektFmtMinute(st.endMin);
        const en = dektStructuredTime(r.activity_end_time);
        if (en && en.iso === st.iso) {
            const eb = en.endMin != null && en.endMin > st.startMin ? en.endMin : en.startMin;
            if (eb > st.startMin) return start + "-" + dektFmtMinute(eb);
        }
        return start;
    }
    return "";
}

// 通知展示用：结构化地址 -> time_place 文本提取 -> 纯地点行兜底 -> 签到围栏兜底（围栏常只是校区级）。
var SC_PLACE_PLACEHOLDER_RE = /^(?:略|无|待定|暂无|未知|1|0|\/|-|—|~|。|、|,|，|\s)+$/i;

function scCleanPlace(text) {
    return dektCleanPlace(String(text == null ? "" : text).replace(/良乡(?:北|南|东|西)?校区/g, ""));
}

function scStripPlaceLabel(text) {
    return String(text || "")
        .replace(/^(?:[一二三四五六七八九十]+[、.．]\s*)?(?:(?:决赛|活动|打卡)?地点|位置)\s*[:：]?\s*/, "")
        .replace(/^[\s,，、;；:：]+|[\s,，、;；:：]+$/g, "")
        .trim();
}

function scPlaceFromLine(line) {
    let text = String(line || "").trim();
    if (!text || DEKT_INSTRUCTION_RE.test(text)) return "";
    text = scStripPlaceLabel(text);
    if (!text) return "";
    const now = new Date();
    const dates = dektFindDates(text, { y: now.getFullYear(), m: now.getMonth() + 1 });
    const times = dektFindTimes(text);
    let cut = 0;
    for (const d of dates) if (d.end > cut) cut = d.end;
    for (const t of times) if (t.end > cut) cut = t.end;
    if (cut > 0) text = text.slice(cut).replace(/^[\s,，、;；:：]+/, "").trim();
    text = text.replace(/^(?:上午|下午|晚上|中午|早上|傍晚|凌晨|晚|早)\s*/, "");
    if (!text || DEKT_INSTRUCTION_RE.test(text) || SC_PLACE_PLACEHOLDER_RE.test(text)) return "";
    if (dektFindTimes(text).length || dektFindDates(text, null).length) return "";
    return scCleanPlace(text);
}

function formatCoursePlace(row) {
    const r = row || {};
    const address = scCleanPlace(typeof r.activity_address === "string" ? r.activity_address : "");
    if (address && !SC_PLACE_PLACEHOLDER_RE.test(address)) return address;
    const raw = typeof r.time_place === "string" ? dektStripHtml(r.time_place) : "";
    const fromText = scStripPlaceLabel(scCleanPlace(dektTimePlace(raw)));
    if (fromText && !SC_PLACE_PLACEHOLDER_RE.test(fromText)) return fromText;
    if (raw) {
        for (const line of raw.split(/\r?\n/)) {
            const got = scPlaceFromLine(line);
            if (got) return got;
        }
    }
    const fence = scCleanPlace(dektSignInPlace(r.sign_in_address));
    return SC_PLACE_PLACEHOLDER_RE.test(fence) ? "" : fence;
}

// 报名时间展示：0 表示已开放。
function formatCourseSignupTime(value) {
    if (value === 0 || (typeof value === "string" && value.trim() === "0")) return "已开放";
    if (value === undefined || value === null) return "未知";
    const text = String(value).trim();
    return text || "未知";
}

function parseDurationMinutes(value) {
    if (value == null) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const text = String(value).trim();
    if (!text) return null;

    if (/^\d+(?:\.\d+)?$/.test(text)) {
        const n = Number(text);
        return Number.isFinite(n) ? Math.round(n) : null;
    }

    const hourMatch = text.match(/(\d+(?:\.\d+)?)\s*小时/);
    const minuteMatch = text.match(/(\d+(?:\.\d+)?)\s*分钟/);
    if (!hourMatch && !minuteMatch) return null;

    const hours = hourMatch ? Number(hourMatch[1]) : 0;
    const minutes = minuteMatch ? Number(minuteMatch[1]) : 0;
    const total = hours * 60 + minutes;
    return Number.isFinite(total) ? Math.round(total) : null;
}

// 提取课程时长（分钟）：仅当完成标志为 time 时返回数字
function getDurationIfTime(course) {
    try {
        const flag = course && course.completion_flag;
        const typeFlag = course && course.transcript_index_type && course.transcript_index_type.completion_flag;
        if (flag === 'time' || typeFlag === 'time') {
            let d = null;
            if (course && course.duration != null) d = parseDurationMinutes(course.duration);
            if ((d == null || Number.isNaN(d)) && course && course.transcript_index_type && course.transcript_index_type.duration != null) {
                d = parseDurationMinutes(course.transcript_index_type.duration);
            }
            if ((d == null || Number.isNaN(d)) && course && typeof course.completion_flag_text === 'string') {
                d = parseDurationMinutes(course.completion_flag_text);
            }
            return Number.isNaN(d) ? null : d;
        }
    } catch (e) {}
    return null;
}

// 通过 REST 详情按需获取课程时长（仅当完成标志为 time 时返回数字）
async function getDurationByIdIfTime(courseId, headers) {
    try {
        const url = `https://qcbldekt.bit.edu.cn/api/course/info/${courseId}`;
        const resp = await httpGet(url, headers);
        const data = resp && (resp.data || resp.json && resp.json.data) || null;
        if (!data) return null;
        const flag = data.completion_flag || (data.transcript_index_type && data.transcript_index_type.completion_flag);
        if (flag !== 'time') return null;
        let d = null;
        if (data.duration != null) d = parseDurationMinutes(data.duration);
        if ((d == null || Number.isNaN(d)) && data.transcript_index_type && data.transcript_index_type.duration != null) {
            d = parseDurationMinutes(data.transcript_index_type.duration);
        }
        if ((d == null || Number.isNaN(d)) && typeof data.completion_flag_text === 'string') {
            d = parseDurationMinutes(data.completion_flag_text);
        }
        return Number.isNaN(d) ? null : d;
    } catch (e) {
        return null;
    }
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
        
        if (Number(result?.code) === 200 && result.data) {
            return result.data; // 返回 weixin://dl/business/?t=...
        } else {
            console.error('获取微信小程序链接失败:', result.message || result.msg);
            return null;
        }
    } catch (error) {
        console.error('请求微信小程序链接时发生错误:', error);
        return null;
    }
}

async function getUserIdFromApi(headers) {
    try {
        const auth = headers && headers.Authorization ? headers.Authorization : "";
        if (!auth) return "";
        const r = await httpGet("https://qcbldekt.bit.edu.cn/api/user/info", { Authorization: auth });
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
        if (e && e.budgetExhausted) throw e;
        console.log(`[monitor] 获取 user_id 失败: ${e}`);
    }
    return "";
}

// 将课程ID添加到黑名单（本文件局部实现，使用 CONFIG.blacklistKey）
function addToBlacklist(courseId) {
    try {
        const blacklistStr = $.getdata(CONFIG.blacklistKey) || "";
        // 解析已有的黑名单（支持逗号分隔或JSON数组格式）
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
            console.log(`[monitor] 课程 ${courseIdStr} 已在黑名单中，无需重复添加`);
            return "\n📝 已在黑名单中";
        }

        blacklist.push(courseIdStr);
        $.setdata(blacklist.join(","), CONFIG.blacklistKey);
        console.log(`[monitor] 已将课程 ${courseIdStr} 添加到黑名单`);
        return "\n📝 已自动添加到黑名单";
    } catch (e) {
        console.log(`[monitor] 添加黑名单失败: ${e}`);
        return "\n⚠️ 添加黑名单失败";
    }
}

// --- Env Polyfill ---
function Env(t, e) {
    class s {
        constructor(t) {
            this.env = t
        }
    }
    // $task.fetch 拒绝值安全取值：对象取 .error、字符串透传，其余/undefined 用 "UndefinedError"
    function normalizeTaskError(reason) {
        if (typeof reason === "string") return reason ? reason : "UndefinedError";
        if (reason && typeof reason === "object") {
            const err = reason.error;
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
            }, t => e(normalizeTaskError(t), null, null)))
        }
        post(t, e = (() => {})) {
            this.isQuanX && ("string" == typeof t && (t = {
                url: t
            }), t.method = "POST", $task.fetch(t).then(t => {
                e(null, t, t.body)
            }, t => e(normalizeTaskError(t), null, null)))
        }
        done(t = {}) {
            this.isQuanX && (typeof $done === 'function') && $done(t)
        }
    }(t, e)
}
