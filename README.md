# 北理工 自用学习脚本合集

本项目包含 Quantumult X 脚本。

# 你需要在 24 小时内删除本仓库！！！！！！！！
# 本仓库 不含 任何修改数据的代码！！！！！！！
# 本仓库 不会 提供教程！！！！！！！！！！！！
# 本仓库 不能 帮你修改余额！！！！！！！！！！

## 脚本列表

说明：仓库中的 JS 脚本已统一整理到 `scripts/` 目录。

### 1. 你懂的

前缀: `dekt_`

*   **`dekt_cookie.js` (获取 Token)**
    *   **功能**: 监听小程序的网络请求，自动提取并保存 Token 和 Headers。
    *   **使用**: 配置 Rewrite 规则，进入小程序刷新列表即可触发。
    *   **Gist 同步**: 支持将 Token 同步到 GitHub Gist。

*   **`dekt_monitor.js` (监控)**
    *   **功能**: 定时监控的新活动。
    *   **特性**: 支持按学院/年级筛选过滤。
    *   在 BoxJS 的「北理工第二课堂 → 自动报名最低分值」拖动滑块（`bit_sc_min_score`）。范围为 0～8 分，每格 1 分，默认 0 表示不限制。例如滑到 4，低于 4 分的活动不报名、不捡漏、不加入待报名列表，恰好 4 分仍按其他规则处理。
    *   分值只取活动列表的 `score`，不会把低分活动写进 ID 黑名单。监控会更新已入队活动的分值，报名脚本到点按当前门槛复查。开启筛选后，分值未知的活动不入队，旧任务到点仍缺分会等待列表更新，连续 24 小时无法核实后移出队列。

*   **`dekt_my_activities.js` (我的活动)**
    *   **功能**: 定时检查"我的活动"列表，在签到/签退时间内发送通知。

*   **`dekt_unenroll.js` (取消报名)**
    *   **功能**: 取消已报名的第二课堂课程。
    *   **使用**: 手动运行，可在 BoxJS 配置取消报名课程 ID（`bit_sc_unenroll_course_id`）；留空时仅在最后成功报名记录带有与当前账号一致的 `user_id` 时回退使用该记录。

*   **`dekt_clean_blacklist.js` (清理黑名单)**
    *   **功能**: 自动移除黑名单中已结束/已取消的课程 ID，保持黑名单整洁。

### 2. 校园卡 (Campus Card)

**本版不向 Gist 上传校园卡凭据、请求头、学工号、余额或流水。** 第二课堂和社会实践仍可同步。旧的校园卡上传队列不会被读取或补发，已有的本地数据和 Gist 文件不会被删除。

**从旧版升级**：请先停用原来的校园卡远程重写和同步任务（包括指向 `main` 的旧脚本），再更新本版 `boxjs.json` 订阅。更新分支不会自动替换设备里的旧脚本。只用浏览器 SSO 时，不需要校园卡重写。若使用本仓库的 BoxJS 实现，请同时更新 `scripts/chavy.box.js`；其他版本或第三方全量备份可能包含旧凭据，请勿把旧的会话、缓存或全量备份上传到 Gist。

#### 校园卡 SSO（QX 手动入口）

`scripts/card_sso.js` 让你从 QX 打开学校的校园卡认证入口。认证和查询都在浏览器内完成；**登录态留在浏览器，不会传给 QX 或 Gist**。不需要 Python、BoxJS、凭据、HTTPS 解密或重写。

1. 若已启用旧的校园卡抓取/同步规则，先停用这些规则，并确保校园卡和统一认证域名不经过 HTTPS 解密。仅使用这个脚本时不要导入整套重写。
2. 把 `scripts/card_sso.js` 放到 Quantumult X 的 `Scripts` 目录，在已有 `[task_local]` 段添加这一行（没有该段才新建）：

```ini
event-interaction card_sso.js, tag=校园卡 SSO, enabled=true
```

3. 启动 QX 隧道，在 QX **策略组页面长按策略**，从 UIAction 菜单中选「校园卡 SSO」。在结果弹窗点「打开校园卡」，也可以轻点系统通知。若客户端不显示可点击链接，可在浏览器打开[校园卡入口](https://dkykt.info.bit.edu.cn/home/openHomePageByCas)。若要求登录，在学校官方页面完成验证，不向脚本提供密码或回跳链接。
4. 以浏览器显示的校园卡首页、余额和流水为准。若学校要求在指定应用内使用，回到官方应用；若取消登录、验证过期或页面打不开，不会触发自动重试。

入口先到校园卡，再由学校发起 CAS。已观察到的正常回跳来自已有 SSO 会话；普通浏览器首次登录、iOS 弹窗与通知点击行为和业务查询仍需真机验证。未发现官方支持的浏览器会话交回 QX 的接口，因此脚本只提示打开，不报告登录成功。**原有脚本独立运行，浏览器登录不会修复已有任务的凭据过期。**

离线测试：`node --test scripts/tests/card_*.test.cjs`。使用模拟请求、偏好和文件，不访问真实账号。参考：[QX 手动任务](https://github.com/crossutility/Quantumult-X/blob/master/sample-fetch-opts-policy.js#L23-L53)、[CAS 服务登录](https://apereo.github.io/cas/development/protocol/CAS-Protocol-Specification.html)。

#### 既有校园卡脚本

*   **`card_cookie.js` (获取 Cookie)**
    *   **功能**: 仅将余额查询需要的 JSESSIONID 和 OpenID 保存到本机 QX，不联网、不排队。
    *   **可选**: 需要本地余额监控时，用本版 `scripts/card_cookie.js` 覆盖 QX 的 `Scripts` 目录内的同名文件，并使用本版 `card_rewrite.snippet`。BoxJS 一键安装只添加第二课堂和社会实践重写。

*   **`card_balance.js` (余额监控)**
    *   **功能**: 定时查询校园卡余额，低于设定值时发送通知。
    *   **特性**: 本地凭据缺失时仍可只读已有 Gist 备份，不写回。历史凭据可能过期。

*   **`card_query_trade.py` (交易查询)**
    *   **功能**: 只读已有 Gist 凭据，失败时回退到环境变量；流水导出为本地 CSV/Excel。
    *   **使用**: `python card_query_trade.py -d 60 -o output.xlsx`

### 3. 本地调试工具 (Node.js)

前缀: `local_`

*   **`local_env.js`**: 本地 Env 环境模拟模块，为其他本地脚本提供配置读写和网络请求能力。
*   **`local_dekt_monitor.js`**: 本地运行 `dekt_monitor.js` 的封装。
    *   用法: `node scripts/local_dekt_monitor.js [--enrollId=123]`
*   **`local_dekt_my_activities.js`**: 本地运行我的活动脚本，验证时长字段获取逻辑。
    *   用法: `node scripts/local_dekt_my_activities.js`
*   **`local_dekt_unenroll.js`**: 本地取消报名工具。
    *   用法: `node scripts/local_dekt_unenroll.js [--course=451]`
*   **`local_dekt_signin_loop.js`**: 本地循环检测签到/签退工具，自动处理今天窗口内全部课程。
    *   用法: `node scripts/local_dekt_signin_loop.js [--interval=60] [--max-loops=20]`
*   **`local_sync_gist.js`**: 从 Gist 同步配置到本地 `.env`。
    *   用法: `node scripts/local_sync_gist.js`
*   **`local_card_probe.js`**: 校园卡探测结果仅在本机保存，即使配置了 Gist 也不上传。
    *   用法: 配置 `.env` 中的 `bit_card_idserial`，运行 `node scripts/local_card_probe.js`
*   **`local_card_gist_check.js`**: 只读检查历史校园卡 Gist 备份，不会更新备份。
    *   用法: `node scripts/local_card_gist_check.js`

## 使用说明

### 第二课堂最小鉴权结论（实测）

* `GET /api/user/info`：仅需 `Authorization: Bearer <token>`，可从返回的 `data.id` 获取当前 `user_id`。
* `POST /api/course/apply`（报名）：不强制要求 `user_id`。
* `POST /api/course/cancelApply`（取消报名）：HAR 实测请求体仅 `{ "course_id": <int> }` 即可成功返回 `{ "code": 200, "message": "取消成功" }`，不需要 `user_id`。
* 回退约定：未填写取消报名课程 ID 时，仅当最后成功报名记录（`bit_sc_last_signup`）带有与当前账号一致的 `user_id`，且这次记录还没被用过一次取消，才回退取消。成功取消后再次空白运行不会改取消另一门课。

### Copilot 提示词

- 说明文件：`.github/copilot-instructions.md`
- 用法：在 Copilot Chat 提问时可加上“请遵循仓库的 copilot-instructions.md”，或使用 `@workspace` 让其读取仓库上下文。
- 建议：在需要更强上下文的脚本顶部加入短注释块，声明目标、环境（QX/本地）、约束（不泄露敏感信息、CommonJS 等）。

# 声明
根据计算机软件保护条例
(2001年12月20日中华人民共和国国务院令第339号公布　根据2011年1月8日《国务院关于废止和修改部分行政法规的决定》第一次修订　根据2013年1月30日《国务院关于修改〈计算机软件保护条例〉的决定》第二次修订)
第十七条 为了学习和研究软件内含的设计思想和原理，通过安装、显示、传输或者存储软件等方式使用软件的，可以不经软件著作权人许可，不向其支付报酬。
请在24小时内删除本仓库
仅供学习交流使用，请勿用于非法用途。
