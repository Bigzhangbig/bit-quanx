/**
 * 北理工校园卡 · 浏览器 SSO 入口（独立 Quantumult X 手动任务）
 *
 * [task_local]
 * event-interaction card_sso.js, tag=校园卡 SSO, enabled=true
 * 启动 QX 隧道后，在策略组页面长按策略，从 UIAction 菜单选择本任务。
 *
 * 登录在系统浏览器进行，不在脚本里模拟表单、传递凭据或确认登录。
 * 不配合抓取规则使用。启用前请检查该站点的重写、HTTPS 解密和同步配置。
 */
(() => {
  'use strict';

  // Misconfiguration as a rewrite must not interact with the intercepted request.
  if (typeof $request !== 'undefined' || typeof $response !== 'undefined') {
    $done({});
    return;
  }

  // Never use a user-supplied URL, a CAS callback or an existing session here.
  const entry = 'https://dkykt.info.bit.edu.cn/home/openHomePageByCas';
  const title = '校园卡 SSO';
  const instructions = '请在浏览器完成北理工认证。登录结果只在浏览器查看，不会同步给 QX。';
  let help = '请在浏览器打开下方地址。';

  // The result link does not depend on notification permission.
  if (typeof $notify === 'function') {
    try {
      $notify(title, '点此打开校园卡', instructions, { 'open-url': entry });
      help = '轻点通知；没有通知时，在浏览器打开下方地址。';
    } catch {
      // Do not log host errors: they can contain unrelated app or network data.
    }
  }
  $done({
    title,
    message: help + '\n' + entry + '\n\n' + instructions,
    htmlMessage: `<p><a href="${entry}">打开校园卡</a></p><p>${instructions}</p>`,
  });
})();
