/*
 * 脚本名称：北理工第二课堂 & 社会实践平台-获取Token/Cookie
 * 作者：Gemini for User
 * 描述：监听第二课堂小程序和社会实践平台的网络请求，自动提取并保存 Token、JSESSIONID 和 Headers。
 * 
 * [rewrite_local]
 * ^https:\/\/qcbldekt\.bit\.edu\.cn\/api\/user\/info url script-request-header https://github.com/Bigzhangbig/bit-dekt-quanx/raw/refs/heads/main/scripts/dekt_cookie.js
 * ^https:\/\/xsshsj\.bit\.edu\.cn\/ url script-request-header https://github.com/Bigzhangbig/bit-dekt-quanx/raw/refs/heads/main/scripts/dekt_cookie.js
 * 
 * [mitm]
 * hostname = qcbldekt.bit.edu.cn, xsshsj.bit.edu.cn
 * */

const $ = new Env("北理工第二课堂 & 社会实践-获取Token/Cookie");

// 统一时间戳日志工具
function _nowTs() {
    const d = new Date();
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}
function log(...args) {
    console.log(`[${_nowTs()}]`, ...args);
}

// 统一通知函数
function notify(title, subtitle = "", body = "", options = {}) {
    const isDebug = String($.getdata(CONFIG.debugKey) || 'false').toLowerCase() === 'true';
    if (isDebug) {
        log(`[NOTIFY] ${title} | ${subtitle} | ${body}`);
    } else {
        $.msg(title, subtitle, body, options);
    }
}

const CONFIG = {
    tokenKey: "bit_sc_token",
    userIdKey: "bit_sc_user_id",
    socialJsessionidKey: "social_jsessionid",
    debugKey: "bit_sc_debug",
    githubTokenKey: "@gist.token", // 复用 BoxJS 内置「Gist备份」应用的 Token
    gistIdKey: "bit_sc_gist_id",
    gistFileNameKey: "bit_sc_gist_filename"
};

(async () => {
    if (typeof $request !== "undefined") {
        try {
            await getCookie();
        } catch (e) {
            console.log(`[${$.name}] 脚本执行异常: ${e}`);
        }
    }
    $done({});
})();

async function getCookie() {
    const url = $request.url;
    // 旧版或过宽的重写规则也不能把校园卡请求交给同步逻辑。
    const isSocial = /^https:\/\/xsshsj\.bit\.edu\.cn(?::443)?\//i.test(url);
    if (!isSocial && !/^https:\/\/qcbldekt\.bit\.edu\.cn(?::443)?\//i.test(url)) return;
    const isDebug = $.getdata(CONFIG.debugKey) === "true";
    
    if (isDebug) console.log(`[${$.name}] 检测到请求: ${url}`);
    
    if (!$request.headers) return;

    // ========== 社会实践平台：提取 JSESSIONID ==========
    if (isSocial) {
        const cookie = $request.headers['Cookie'] || $request.headers['cookie'] || '';
        if (cookie) {
            const match = cookie.match(/JSESSIONID=([^;]+)/);
            if (match) {
                const jsessionId = match[1];
                const oldJsessionid = $.getdata(CONFIG.socialJsessionidKey);
                if (oldJsessionid !== jsessionId) {
                    $.setdata(jsessionId, CONFIG.socialJsessionidKey);
                    log(`[社会实践] JSESSIONID 已更新`);
                    // 同步到 Gist
                    await syncToGist();
                } else {
                    if (isDebug) log(`[社会实践] JSESSIONID 未变化，跳过`);
                }
            } else {
                if (isDebug) log(`[社会实践] 请求中未找到 JSESSIONID`);
            }
        }
        return;
    }

    // ========== 第二课堂：提取 Token ==========
    const auth = $request.headers['Authorization'] || $request.headers['authorization'];
    const referer = $request.headers['Referer'] || $request.headers['referer'];

    if (isDebug) console.log(`[Debug] Auth: ${auth ? '存在' : '缺失'}, Referer: ${referer ? '存在' : '缺失'}`);

    // 必须同时存在 Authorization 和 Referer 才认为是有效请求
    if (auth && referer) {
        const oldToken = $.getdata(CONFIG.tokenKey);
        const parsedUserId = deriveUserId(auth);
        
        if (oldToken !== auth) {
            // 检查 Gist 上的 Token
            const gistResult = await getGist();
            const gistToken = gistResult && gistResult.ok && gistResult.data ? gistResult.data.token : null;
            if (gistResult && gistResult.failed) {
                notify($.name, "获取 Gist 失败", gistResult.message || "无法获取远端数据，请检查配置或网络", { force: true });
            }

            if (gistToken === auth) {
                // Token 与 Gist 一致，仅更新本地
                $.setdata(auth, CONFIG.tokenKey);
                if (parsedUserId) $.setdata(parsedUserId, CONFIG.userIdKey);
                log(`Token与Gist一致，更新本地缓存，不发送通知`);
            } else {
                // Token 不一致，更新本地和 Gist
                $.setdata(auth, CONFIG.tokenKey);
                if (parsedUserId) $.setdata(parsedUserId, CONFIG.userIdKey);
                
                // 同步到 Gist
                const gistOk = await updateGist(auth, parsedUserId);
                if (!gistOk) {
                    notify($.name, "Gist 同步失败", "Token 未能同步到 GitHub Gist，请查看日志", { force: true });
                }
                log(`Token 已更新`);
            }
        } else {
            if (isDebug) log(`Token 未变化，跳过通知`);
        }
    } else {
        if (isDebug) log(`缺少必要Header，跳过`);
    }
}

// 不覆盖默认或旧配置指定的校园卡文件；其他自定义文件名保持原样。
function dektGistFilename() {
    const filename = $.getdata(CONFIG.gistFileNameKey) || "bit_cookies.json";
    if (filename === "bit_card_cookies.json" || filename === $.getdata("bit_card_gist_filename")) return null;
    return filename;
}

// 仅同步 JSESSIONID 到 Gist（不更新 Token）
async function syncToGist() {
    const jsessionId = $.getdata(CONFIG.socialJsessionidKey);
    const githubToken = $.getdata(CONFIG.githubTokenKey);
    const gistId = $.getdata(CONFIG.gistIdKey);
    const filename = dektGistFilename();
    if (!filename) return false;

    if (!githubToken || !gistId) {
        log(`[社会实践] Gist 配置缺失，跳过同步`);
        return;
    }

    // 读取 Gist 现有内容；读取失败（ok===false）时放弃本次同步，绝不以空数据 PATCH 抹掉远端备份。
    // 文件不存在时 getGist 返回 { ok: true, data: null }，仍继续用空现有数据创建。
    const gistResult = await getGist();
    if (gistResult && gistResult.ok === false) {
        log(`[社会实践] Gist 读取失败，放弃本次同步: ${gistResult.message || ""}`);
        return;
    }
    const existingData = gistResult && gistResult.ok && gistResult.data ? gistResult.data : {};

    // 合并 social_jsessionid
    existingData.social_jsessionid = jsessionId;
    existingData.updated_at = new Date().toISOString();

    // 读取 BoxJS 配置
    const boxjsConfig = {
        blacklist: $.getdata("bit_sc_blacklist"),
        blacklist_keywords: $.getdata("bit_sc_blacklist_keywords"),
        blacklist_body_keywords: $.getdata("bit_sc_blacklist_body_keywords"),
        blacklist_place_keywords: $.getdata("bit_sc_blacklist_place_keywords"),
        signup_list: $.getdata("bit_sc_signup_list"),
        pickup_mode: $.getdata("bit_sc_pickup_mode"),
        filter_college: $.getdata("bit_sc_filter_college"),
        filter_grade: $.getdata("bit_sc_filter_grade"),
        filter_type: $.getdata("bit_sc_filter_type"),
        auto_sign_all: $.getdata("bit_sc_auto_sign_all"),
        runtime_sign_ids: $.getdata("bit_sc_runtime_sign_ids")
    };

    const content = JSON.stringify({
        token: existingData.token || null,
        user_id: existingData.user_id || null,
        social_jsessionid: jsessionId,
        updated_at: existingData.updated_at,
        boxjs: boxjsConfig
    }, null, 2);

    const url = `https://api.github.com/gists/${gistId}`;
    const headers_req = {
        "Authorization": `token ${githubToken}`,
        "User-Agent": "BIT-DEKT-Script",
        "Accept": "application/vnd.github.v3+json",
        "Content-Type": "application/json"
    };
    const body = JSON.stringify({
        files: {
            [filename]: { content: content }
        }
    });

    const myRequest = {
        url, method: "PATCH",
        headers: headers_req,
        body: body
    };

    return new Promise((resolve) => {
        if ($.isQuanX) {
            $task.fetch(myRequest).then(
                response => {
                    if (response.statusCode >= 200 && response.statusCode < 300) {
                        log(`[社会实践] JSESSIONID 同步到 Gist 成功`);
                        resolve(true);
                    } else {
                        log(`[社会实践] JSESSIONID 同步到 Gist 失败: ${response.statusCode}`);
                        resolve(false);
                    }
                },
                reason => {
                    log(`[社会实践] JSESSIONID 同步到 Gist 出错: ${reason.error}`);
                    resolve(false);
                }
            );
        } else {
            resolve(false);
        }
    });
}

async function getGist() {
    const githubToken = $.getdata(CONFIG.githubTokenKey);
    const gistId = $.getdata(CONFIG.gistIdKey);
    const filename = dektGistFilename();
    if (!filename) return { ok: false, failed: true, message: "请为第二课堂和校园卡历史备份使用不同的文件名" };

    if (!githubToken || !gistId) {
        return { ok: false, failed: true, message: "配置缺失：请在 BoxJS 内置「Gist备份」应用配置 Token，并填写 Gist ID" };
    }

    const url = `https://api.github.com/gists/${gistId}`;
    const method = "GET";
    const headers = {
        "Authorization": `token ${githubToken}`,
        "User-Agent": "BIT-DEKT-Script",
        "Accept": "application/vnd.github.v3+json"
    };

    const myRequest = {
        url: url,
        method: method,
        headers: headers
    };

    return new Promise((resolve) => {
        if ($.isQuanX) {
            $task.fetch(myRequest).then(
                response => {
                    if (response.statusCode === 200) {
                        try {
                            const body = JSON.parse(response.body);
                            if (body.files && body.files[filename]) {
                                const content = JSON.parse(body.files[filename].content);
                                resolve({ ok: true, data: content });
                            } else {
                                resolve({ ok: true, data: null });
                            }
                        } catch (e) {
                            log(`解析Gist失败: ${e}`);
                            resolve({ ok: false, failed: true, message: `解析 Gist 失败: ${e}` });
                        }
                    } else {
                        resolve({ ok: false, failed: true, message: `获取 Gist 失败: ${response.statusCode}` });
                    }
                },
                reason => {
                    console.log(`[${$.name}] 获取Gist失败: ${reason.error}`);
                    resolve({ ok: false, failed: true, message: `获取 Gist 出错: ${reason.error}` });
                }
            );
        } else {
            resolve({ ok: false, failed: true, message: "当前环境不支持网络请求" });
        }
    });
}

async function updateGist(token, userId) {
    const githubToken = $.getdata(CONFIG.githubTokenKey);
    const gistId = $.getdata(CONFIG.gistIdKey);
    const filename = dektGistFilename();
    if (!filename) return false;

    if (!githubToken || !gistId) {
        console.log(`[${$.name}] 未配置 GitHub Token 或 Gist ID，跳过 Gist 同步`);
        $.msg($.name, "配置缺失", "请在 BoxJS 内置「Gist备份」应用配置 Token，并在通用设置中填写 Gist ID");
        return false;
    }

    // 读取BoxJS相关配置项
    const boxjsConfig = {
        blacklist: $.getdata("bit_sc_blacklist"),
        blacklist_keywords: $.getdata("bit_sc_blacklist_keywords"),
        blacklist_body_keywords: $.getdata("bit_sc_blacklist_body_keywords"),
        blacklist_place_keywords: $.getdata("bit_sc_blacklist_place_keywords"),
        signup_list: $.getdata("bit_sc_signup_list"),
        pickup_mode: $.getdata("bit_sc_pickup_mode"),
        filter_college: $.getdata("bit_sc_filter_college"),
        filter_grade: $.getdata("bit_sc_filter_grade"),
        filter_type: $.getdata("bit_sc_filter_type"),
        auto_sign_all: $.getdata("bit_sc_auto_sign_all"),
        runtime_sign_ids: $.getdata("bit_sc_runtime_sign_ids")
    };

    // 保留已有的 social_jsessionid（如果存在）
    const existingJsessionId = $.getdata(CONFIG.socialJsessionidKey);

    const content = JSON.stringify({
        token: token,
        user_id: userId || null,
        social_jsessionid: existingJsessionId || null,
        updated_at: new Date().toISOString(),
        boxjs: boxjsConfig
    }, null, 2);

    const url = `https://api.github.com/gists/${gistId}`;
    const method = "PATCH";
    const headers_req = {
        "Authorization": `token ${githubToken}`,
        "User-Agent": "BIT-DEKT-Script",
        "Accept": "application/vnd.github.v3+json",
        "Content-Type": "application/json"
    };
    const body = JSON.stringify({
        files: {
            [filename]: {
                content: content
            }
        }
    });

    const myRequest = {
        url: url,
        method: method,
        headers: headers_req,
        body: body
    };

    return new Promise((resolve) => {
        if ($.isQuanX) {
            $task.fetch(myRequest).then(
                response => {
                    console.log(`[${$.name}] Gist同步响应: ${response.statusCode}`);
                    if (response.statusCode >= 200 && response.statusCode < 300) {
                        console.log(`[${$.name}] Gist 同步成功`);
                        resolve(true);
                    } else {
                        console.log(`[${$.name}] Gist 同步失败: ${response.body}`);
                        resolve(false);
                    }
                },
                reason => {
                    console.log(`[${$.name}] Gist同步出错: ${reason.error}`);
                    resolve(false);
                }
            );
        } else {
            console.log(`[${$.name}] 非QuanX环境，暂不支持Gist同步`);
            resolve(false);
        }
    });
}

function deriveUserId(authorizationHeader) {
    try {
        if (!authorizationHeader) return "";
        // 支持 "Bearer 611156|xxxx" 或 "611156|xxxx"
        let raw = String(authorizationHeader).trim();
        if (raw.toLowerCase().startsWith("bearer ")) raw = raw.slice(7).trim();
        const first = raw.split("|")[0].trim();
        return /^\d+$/.test(first) ? first : "";
    } catch (_) { return ""; }
}

// --- Env Polyfill ---
function Env(t, e) { class s { constructor(t) { this.env = t } } return new class { constructor(t) { this.name = t, this.logs = [], this.isSurge = !1, this.isQuanX = "undefined" != typeof $task, this.isLoon = !1 } getdata(t) { let e = this.getval(t); if (/^@/.test(t)) { const [, s, i] = /^@(.*?)\.(.*?)$/.exec(t), r = s ? this.getval(s) : ""; if (r) try { const t = JSON.parse(r); e = t ? i.split('.').reduce((acc, key) => acc && typeof acc === "object" ? acc[key] : void 0, t) ?? null : null } catch (t) { e = "" } } return e } setdata(t, e) { let s = !1; if (/^@/.test(e)) { const [, i, r] = /^@(.*?)\.(.*?)$/.exec(e), o = this.getval(i), h = i ? "null" === o ? null : o || "{}" : "{}"; try { const e = JSON.parse(h); this.setval(r, t, e), s = !0, this.setval(i, JSON.stringify(e)) } catch (e) { const o = {}; this.setval(r, t, o), s = !0, this.setval(i, JSON.stringify(o)) } } else s = this.setval(t, e); return s } getval(t) { return this.isQuanX ? $prefs.valueForKey(t) : "" } setval(t, e) { return this.isQuanX ? $prefs.setValueForKey(t, e) : "" } msg(e = t, s = "", i = "", r) { if (this.isQuanX) { if (typeof $notify === 'function') { $notify(e, s, i, r) } else { console.log(`[notify] ${e} | ${s} | ${i}`) } } } get(t, e = (() => { })) { this.isQuanX && ("string" == typeof t && (t = { url: t }), t.method = "GET", $task.fetch(t).then(t => { e(null, t, t.body) }, t => e(t.error, null, null))) } done(t = {}) { this.isQuanX && (typeof $done === 'function') && $done(t) } }(t, e) }
