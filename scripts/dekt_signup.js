/*
 * 脚本名称：北理工第二课堂-自动报名
 * 作者：Gemini for User
 * 描述：从BoxJS读取待报名列表，自动等待并报名，成功后通知。
 * 
 * [task_local]
 * 0 0-23/1 * * * https://github.com/Bigzhangbig/bit-dekt-quanx/raw/refs/heads/main/scripts/dekt_signup.js, tag=第二课堂自动报名, enabled=true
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
    blacklistKeywordsKey: "bit_sc_blacklist_keywords", // 标题黑名单关键词
    blacklistBodyKeywordsKey: "bit_sc_blacklist_body_keywords", // 正文黑名单关键词
    blacklistPlaceKeywordsKey: "bit_sc_blacklist_place_keywords", // 地点黑名单关键词
    
    // APIs
    applyUrl: "https://qcbldekt.bit.edu.cn/api/course/apply",
    // OLD: myListUrl: "https://qcbldekt.bit.edu.cn/api/transcript/course/signIn/list?page=1&limit=20&type=1",
    myListUrl: "https://qcbldekt.bit.edu.cn/api/course/list/my?page=1&limit=20",
    infoUrl: "https://qcbldekt.bit.edu.cn/api/transcript/checkIn/info",
    
    // Constants
    templateId: "2GNFjVv2S7xYnoWeIxGsJGP1Fu2zSs28R6mZI7Fc2kU",
    maxWaitTime: 20 * 60 * 1000, // 20 minutes
    checkInterval: 30 * 1000, // 30 seconds log interval
    requestTimeoutMs: 15000,
    requestRetries: 1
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
    try {
        await main();
    } catch (e) {
        let openUrl = "weixin://";
        try {
            const dynamicUrl = await getWechatJumpLink();
            if (dynamicUrl) openUrl = dynamicUrl;
        } catch (_) {}
        log(`未捕获异常: ${e}`);
        $.msg($.name, "❌ 脚本异常", String(e), { "open-url": openUrl });
    } finally {
        finishOnce();
    }
})();

async function main() {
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
    const isNotifyNoUpdate = $.getdata(CONFIG.notifyNoUpdateKey) === "true";
    let hasNotified = false;
    
    if (!token) {
        $.msg($.name, "❌ 未找到 Token", "请先运行 bit_cookie.js 获取 Token", { "open-url": openUrl });
        return;
    }

    const authToken = normalizeAuthToken(token);
    if (!authToken) {
        $.msg($.name, "❌ Token 无效", "请重新运行 bit_cookie.js 获取 Token", { "open-url": openUrl });
        return;
    }

    const headers = {};
    headers['Authorization'] = authToken;
    headers['Content-Type'] = 'application/json;charset=utf-8';

    // user_id 仅通过 token 对应的用户信息接口获取，不读取手动配置。
    const userId = await getUserIdFromApi(headers);

    // 1. 获取待报名列表
    let signupList = [];
    try {
        const listStr = $.getdata(CONFIG.signupListKey) || "[]";
        signupList = JSON.parse(listStr);
    } catch (e) {
        console.log("解析待报名列表失败: " + e);
        signupList = [];
    }

    if (!Array.isArray(signupList) || signupList.length === 0) {
        console.log("待报名列表为空");
        return;
    }

    log(`待报名任务数: ${signupList.length}`);

    // 2. 获取已报名列表 (用于去重)
    const myCourses = await getMyCourses(headers);
    const myCourseIdsSet = new Set(
        myCourses
            .map(c => (c && c.course_id != null ? c.course_id : c && c.id != null ? c.id : null))
            .filter(v => v != null)
            .map(v => String(v))
    );

    let newList = [];
    let hasChange = false;

    for (let item of signupList) {
        const courseId = item.id;
        const title = item.title || "未知课程";
        const timeStr = item.time; // 格式如 "2025-11-21 10:00:00"

        log(`\n[Course] 处理: ${title} (ID: ${courseId})`);

        // 检查是否已报名
        if (myCourseIdsSet.has(String(courseId))) {
            log(`✅ 已在“我的活动”列表中，跳过并移除`);
            hasChange = true;
            continue;
        }

        // 解析时间
        let targetTime = 0;
        if (timeStr) {
            targetTime = new Date(timeStr.replace(/-/g, '/')).getTime();
        }
        
        const now = Date.now();
        const diff = targetTime - now;

        if (isNaN(targetTime)) {
            log(`⚠️ 时间格式错误: ${timeStr}，保留在列表中`);
            newList.push(item);
            continue;
        }

        // 逻辑判断
        if (diff > CONFIG.maxWaitTime) {
            log(`⏳ 距离报名开始还有 ${Math.round(diff / 60000)} 分钟，超过20分钟，跳过本次执行`);
            newList.push(item);
        } else {
            if (Date.now() < targetTime) await waitAndLog(targetTime);
            const skipReason = await shouldSkipBlacklistedSignup(courseId, title, headers);
            if (skipReason) {
                log(`🚫 命中${skipReason}，移出待报名列表，不提交报名: ${courseId}`);
                hasChange = true;
                $.msg($.name, "🚫 已按黑名单跳过", `课程: ${title}\nID: ${courseId}\n原因: ${skipReason}`, { "open-url": openUrl });
                hasNotified = true;
                continue;
            }
            const result = await autoSignup(courseId, headers);

            if (result.success) {
                log(`✅ 报名成功: ${result.message}`);
                hasChange = true;
                
                // 存储最后一次成功报名的课程（JSON 对象）
                try {
                    const lastObj = { id: courseId, title: title, time: (new Date()).toISOString(), user_id: userId || null };
                    $.setdata(JSON.stringify(lastObj), CONFIG.lastSignupKey);
                    log(`📝 已记录最后成功报名: ${JSON.stringify(lastObj)}`);
                } catch (e) { log(`记录最后报名失败: ${e}`); }
                // 报名成功后自动加入黑名单，防止重复处理
                try {
                    const blMsg = addToBlacklist(courseId);
                    log(`addToBlacklist: ${blMsg}`);
                } catch (e) { log(`添加黑名单失败: ${e}`); }
                
                // 报名成功后，获取课程详情查看状态
                await new Promise(r => setTimeout(r, 2000));
                const courseInfo = await getCourseInfo(courseId, headers);
                const { statusMsg, subMsg } = computeCourseInfoMessage(courseInfo, title, courseId);
                $.msg($.name, `✅ ${statusMsg}`, `课程: ${title}\nID: ${courseId}${subMsg}`, { "open-url": openUrl });
                hasNotified = true;

            } else if (result.alreadyEnrolled) {
                hasChange = true;
                log("已报名，未提交请求");
            } else if (result.skipped) {
                newList.push(item);
                log("无法确认报名状态，保留任务，未提交请求");
            } else {
                log(`❌ 报名失败: ${result.message}`);
                // 失败后直接移除课程，不再重试
                hasChange = true;
                log(`🗑 报名失败，移除课程: ${courseId}`);
                $.msg($.name, "❌ 报名失败", `课程: ${title}\nID: ${courseId}\n原因: ${result.message}\n重试状态: 0`, { "open-url": openUrl });
                hasNotified = true;
            }
        }
    }

    // 更新列表
    if (hasChange) {
        $.setdata(JSON.stringify(newList), CONFIG.signupListKey);
        log("已更新待报名列表");
    }
    
    return;
}

async function waitAndLog(targetTime) {
    while (true) {
        const now = Date.now();
        const remaining = targetTime - now;
        
        if (remaining <= 0) break;

        console.log(`[Running] 等待报名... 剩余 ${Math.round(remaining / 1000)} 秒`);
        
        const waitTime = Math.min(remaining, CONFIG.checkInterval);
        await new Promise(r => setTimeout(r, waitTime));
    }
}

async function getMyCourses(headers) {
    try {
        const res = await httpGet(CONFIG.myListUrl, headers);
        if (res && res.code === 200 && res.data && res.data.items) {
            return res.data.items;
        }
    } catch (e) {
        console.log("获取我的课程失败: " + e);
    }
    return [];
}

async function getCourseInfo(courseId, headers) {
    const url = `${CONFIG.infoUrl}?course_id=${courseId}`;
    try {
        const data = await httpGet(url, headers);
        if (data && data.code === 200) {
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
    return null;
}

async function matchCourseBlacklist(course, titleKeywords, bodyKeywords, placeKeywords, headers, detailCache) {
    if (!course) return null;
    const titles = (Array.isArray(titleKeywords) ? titleKeywords : []).map(kw => String(kw).trim()).filter(Boolean);
    const bodies = (Array.isArray(bodyKeywords) ? bodyKeywords : []).map(kw => String(kw).trim()).filter(Boolean);
    const places = (Array.isArray(placeKeywords) ? placeKeywords : []).map(kw => String(kw).trim()).filter(Boolean);

    if (titles.length > 0) {
        const titleHit = findKeywordInFields(collectCourseTextFields(course, "title"), titles);
        if (titleHit) return { ...titleHit, scope: "title" };
    }
    if (bodies.length === 0 && places.length === 0) return null;

    if (bodies.length > 0) {
        const bodyHit = findKeywordInFields(collectCourseTextFields(course, "body"), bodies);
        if (bodyHit) return { ...bodyHit, scope: "body" };
    }
    if (places.length > 0) {
        const placeHit = findKeywordInFields(collectCourseTextFields(course, "place"), places);
        if (placeHit) return { ...placeHit, scope: "place" };
    }

    const hasEmbeddedBody = COURSE_BODY_FIELDS.some(
        key => key in course && course[key] != null && (typeof course[key] === "object" || String(course[key]).trim() !== "")
    );
    if (hasEmbeddedBody || !headers) return null;

    const detail = await fetchCourseDetailForBlacklist(course.id, headers, detailCache);
    if (!detail) return null;
    if (bodies.length > 0) {
        const detailBodyHit = findKeywordInFields(collectCourseTextFields(detail, "body"), bodies);
        if (detailBodyHit) return { ...detailBodyHit, scope: "body" };
    }
    if (places.length > 0) {
        const detailPlaceHit = findKeywordInFields(collectCourseTextFields(detail, "place"), places);
        if (detailPlaceHit) return { ...detailPlaceHit, scope: "place" };
    }
    return null;
}

async function fetchCourseDetailForBlacklist(courseId, headers, detailCache) {
    const id = String(courseId);
    if (!/^[1-9]\d*$/.test(id)) return null;
    if (detailCache && typeof detailCache.get === "function" && detailCache.has(id)) {
        return detailCache.get(id);
    }
    let detail = null;
    try {
        const resp = await httpGet(`https://qcbldekt.bit.edu.cn/api/course/info/${id}`, headers);
        if (resp && resp.code === 200 && resp.data && typeof resp.data === "object") {
            detail = resp.data;
        }
    } catch (e) {
        log(`[ID:${id}] 获取课程详情以匹配黑名单失败: ${e}`);
    }
    if (detailCache && typeof detailCache.set === "function") {
        detailCache.set(id, detail);
    }
    return detail;
}

// 到点报名前兜底检查：ID 黑名单、标题黑名单、正文黑名单、地点黑名单
async function shouldSkipBlacklistedSignup(courseId, title, headers) {
    const idStr = String(courseId);
    const idBlacklist = String($.getdata(CONFIG.blacklistKey) || "").split(/[,，]/).map(s => s.trim()).filter(Boolean);
    if (idBlacklist.includes(idStr)) return "ID黑名单";
    const titles = String($.getdata(CONFIG.blacklistKeywordsKey) || "").split(/[,，]/).map(s => s.trim()).filter(Boolean);
    const bodies = String($.getdata(CONFIG.blacklistBodyKeywordsKey) || "").split(/[,，]/).map(s => s.trim()).filter(Boolean);
    const places = String($.getdata(CONFIG.blacklistPlaceKeywordsKey) || "").split(/[,，]/).map(s => s.trim()).filter(Boolean);
    if (titles.length === 0 && bodies.length === 0 && places.length === 0) return null;
    const hit = await matchCourseBlacklist({ id: courseId, title }, titles, bodies, places, headers, null);
    if (!hit) return null;
    const scopeLabel = ({title: "标题", body: "正文", place: "地点"})[hit.scope] || hit.scope;
    return `${scopeLabel}黑名单[${hit.keyword}]`;
}

// 接口只读；确认不到状态时不提交报名。
async function getPersonalEnrollment(courseId, headers) {
    const id = String(courseId);
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return null;
    try {
        const result = await httpGet(
            `https://qcbldekt.bit.edu.cn/api/course/status?course_id=${id}`, headers,
        );
        const data = result?.data;
        if (result?.code !== 200 || String(data?.course_id) !== id ||
            typeof data?.is_apply !== "boolean") return null;
        return data.is_apply;
    } catch (_) {
        return null;
    }
}

async function autoSignup(courseId, headers) {
    const enrollment = await getPersonalEnrollment(courseId, headers);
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

    try {
        const result = await httpPost(options, CONFIG.requestTimeoutMs, 0);
        const msg = result?.message ? String(result.message) : '';
        if (result?.code === 200) {
            return { success: true, message: msg || "报名成功" };
        } else {
            return { success: false, message: msg || "未知错误" };
        }
    } catch (e) {
        return { success: false, message: `请求异常: ${e}` };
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

        const attempt = (remaining) => {
            const req = Object.assign({}, options || {});
            req.timeout = timeout;
            sender(req, (err, resp, data) => {
                if (err) {
                    if (remaining > 0) {
                        log(`[http${method}] 请求失败，重试中(剩余${remaining}次): ${err}`);
                        setTimeout(() => attempt(remaining - 1), 800);
                        return;
                    }
                    reject(err);
                    return;
                }

                const status = Number(resp && (resp.statusCode ?? resp.status));
                if (status && (status < 200 || status >= 300)) {
                    reject(new Error(`HTTP ${status}`));
                    return;
                }
                try { resolve(JSON.parse(data)); }
                catch (e) { resolve(data); }
            });
        };

        attempt(retries);
    });
}

function computeCourseInfoMessage(courseInfo, title, courseId) {
    if (!courseInfo) {
        return { statusMsg: '报名成功', subMsg: '' };
    }
    const statusLabel = courseInfo.status_label || '报名成功';
    let subMsg = '';
    // 如果存在签到 / 签退时间则列出
    if (courseInfo.sign_in_start_time && courseInfo.sign_in_end_time) {
        subMsg += `\n⏰ 签到: ${courseInfo.sign_in_start_time} - ${courseInfo.sign_in_end_time}`;
    }
    if (courseInfo.sign_out_start_time && courseInfo.sign_out_end_time) {
        subMsg += `\n⏰ 签退: ${courseInfo.sign_out_start_time} - ${courseInfo.sign_out_end_time}`;
    }
    return { statusMsg: statusLabel, subMsg };
}

async function getUserIdFromApi(headers) {
    try {
        const auth = headers && headers.Authorization ? headers.Authorization : "";
        if (!auth) return "";
        const r = await httpGet("https://qcbldekt.bit.edu.cn/api/user/info", { Authorization: auth });
        if (r && r.code === 200 && r.data && r.data.id != null) return String(r.data.id);
        if (r && r.id != null) return String(r.id);
    } catch (e) {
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
            }, t => e(t.error, null, null)))
        }
        post(t, e = (() => {})) {
            this.isQuanX && ("string" == typeof t && (t = {
                url: t
            }), t.method = "POST", $task.fetch(t).then(t => {
                e(null, t, t.body)
            }, t => e(t.error, null, null)))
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
