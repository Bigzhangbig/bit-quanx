from __future__ import annotations

CATEGORIES = [
    (1, "理想信念"),
    (2, "科学素养"),
    (3, "社会贡献"),
    (4, "团队协作"),
    (5, "文化互鉴"),
    (6, "健康生活"),
]

STATUS_MAP = {
    1: "未开始",
    2: "进行中",
    3: "已结束",
}

# 新版签到接口尚未完成抓包验证，验证前统一禁用签到/签退入口。
SIGN_ACTIONS_ENABLED = False
SIGN_DISABLED_MESSAGE = "签到/签退功能已暂时禁用，待新接口验证后恢复。"
