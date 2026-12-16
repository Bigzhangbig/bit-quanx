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

前缀: `card_`

*   **`card_cookie.js` (获取 Cookie)**
    *   **功能**: 监听校园卡查询页面的请求，获取 Session ID 和 OpenID。
    *   **使用**: 进入"北理工校园卡"微信公众号 -> 账单查询，触发重写。
    *   **特性**: 从 URL/Cookie/Referer/Location/响应体多信源提取凭证。

*   **`card_balance.js` (余额监控)**
    *   **功能**: 定时查询校园卡余额，低于设定值时发送通知。
    *   **特性**: 支持 Gist 兜底读取凭证。

*   **`card_query_trade.py` (交易查询)**
    *   **功能**: Python 脚本，用于查询校园卡交易流水并导出为 CSV/Excel。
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
*   **`local_card_probe.js`**: 校园卡凭证探测工具，通过学工号获取 openid/JSESSIONID。
    *   用法: 配置 `.env` 中的 `bit_card_idserial`，运行 `node scripts/local_card_probe.js`
*   **`local_card_gist_check.js`**: 校园卡 Gist 校验工具，拉取并展示已存储的凭证。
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

### 二课 BoxJS 配置同步

修改 BoxJS 后，重新打开二课小程序，触发 `/api/user/info` 时由 `dekt_cookie.js` 检查变更。即使 Token 不变，也会将变更同步到已配置的 Gist 文件（默认 `bit_cookies.json`）的 `boxjs` 对象。保存 BoxJS 时不会立即上传。

同步项包括 ID 黑名单、标题/正文/地点关键词、最低分值、栏目黑名单、学院/年级/类型筛选、捡漏、自动签到、调试、无更新通知和随机延迟。保留原有待报名列表与指定签到 ID 字段。键名去掉 `bit_sc_` 前缀，空字符串会清空对应值，未设置的键保留远端值。读取失败时不覆盖远端，写入失败后下次触发重试。该功能仅从手机备份到 Gist，不自动恢复到手机。
