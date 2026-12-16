/*
 * 北理工校园卡 · 可选本地重写
 * 仅为本机余额监控保存必要的两个字段，不读取 Gist 配置、不入队、不联网。
 * 旧定时任务和响应重写即使仍然存在，也只会结束，不会补发历史数据。
 */
(() => {
    'use strict';
    try {
        if (typeof $request === 'undefined' || typeof $response !== 'undefined') return;
        const { url, headers: reqHeaders, body } = $request;
        if (!/^https:\/\/dkykt\.info\.bit\.edu\.cn(?::443)?\/(?:home\/(?:openDingtalkLoginNew|openDingTalkHomePage)|myaccount\/querywechatUserLastInfo|selftrade\/queryCardSelfTradeList)(?:[?#]|$)/i.test(url)) return;

        const jsessionid = extractJsessionId(reqHeaders);
        const openid = extractOpenId({ url, reqHeaders, reqBody: typeof body === 'string' ? body : '' });
        if (jsessionid) $prefs.setValueForKey(jsessionid, 'bit_card_jsessionid');
        if (openid) $prefs.setValueForKey(openid, 'bit_card_openid');
    } catch {
        // 不记录含有凭据的原始请求、异常或响应。
        console.log('校园卡：本地更新失败');
    } finally {
        $done({});
    }
})();

function extractJsessionId(reqHeaders) {
    const cookie = pickHeader(reqHeaders, 'cookie');
    if (cookie) {
        const m = /JSESSIONID=([^;]+)/i.exec(cookie);
        if (m) return m[1];
    }
    return null;
}

function extractOpenId({ url, reqHeaders, reqBody }) {
    // 严格按抓包字段：先读请求 URL 参数 openid，再读请求 Cookie openid，最后读请求体 openid。
    let m = /[?&#]openid=([^&\s"'>]+)/i.exec(url || "");
    if (m) return decodeURIComponent(m[1]);

    const cookie = pickHeader(reqHeaders, 'cookie');
    if (cookie) {
        m = /(?:^|;\s*)openid=([^;]+)/i.exec(cookie);
        if (m) return m[1];
    }

    if (reqBody) {
        m = /(?:^|[&\s])openid=([^&\s]+)/i.exec(reqBody);
        if (m) return decodeURIComponent(m[1]);
    }

    return null;
}

function pickHeader(headers, key) {
    if (!headers) return null;
    const lower = Object.create(null);
    for (const k in headers) lower[k.toLowerCase()] = headers[k];
    return lower[key.toLowerCase()] || null;
}
