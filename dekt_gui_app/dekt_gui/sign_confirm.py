"""签到/签退确认窗口。

GUI 侧的签到与签退必须经过一次人工确认：
1. 第一阶段在后台线程拉取活动详情（窗口、打卡坐标、现场统计）；
2. 回到 GUI 线程弹出确认窗口，展示活动、时间窗口、现场计数与打卡位置；
3. 用户选择「是」才会提交打卡请求，选择「否」/关闭窗口一律不放行。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

from PySide6.QtWidgets import QMessageBox

_SHANGHAI = ZoneInfo("Asia/Shanghai")
_TIME_FORMATS = ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M")


def _parse_time(value: object) -> datetime | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    for fmt in _TIME_FORMATS:
        try:
            return datetime.strptime(text, fmt).replace(tzinfo=_SHANGHAI)
        except ValueError:
            continue
    return None


def current_sign_window(info: object) -> str | None:
    """返回当前所处窗口：'签到' / '签退' / None（不在任何窗口或没有窗口信息）。"""
    if not isinstance(info, dict):
        return None
    now = datetime.now(_SHANGHAI)
    for label, start_key, end_key in (
        ("签到", "sign_in_start_time", "sign_in_end_time"),
        ("签退", "sign_out_start_time", "sign_out_end_time"),
    ):
        start = _parse_time(info.get(start_key))
        end = _parse_time(info.get(end_key))
        if start is None or end is None:
            continue
        if start <= now <= end:
            return label
    return None


def sign_action_label(info: object) -> str:
    """确认窗口用的动作标签：按当前窗口判断，判不出时按签到展示。"""
    return current_sign_window(info) or "签到"


def _count_text(info: object, key: str) -> str:
    if not isinstance(info, dict):
        return "未知"
    raw = info.get(key)
    if raw is None or raw == "":
        return "未知"
    try:
        return str(int(raw))
    except (TypeError, ValueError):
        return str(raw)


def _address_text(info: object) -> str:
    if not isinstance(info, dict):
        return ""
    arr = info.get("sign_in_address")
    if isinstance(arr, list) and arr and isinstance(arr[0], dict):
        return str(arr[0].get("address") or "")
    return ""


def build_sign_confirm_text(
    course_id: int,
    action_label: str,
    title: str = "",
    info: object = None,
) -> str:
    """拼装确认窗口正文。"""
    lines: list[str] = []
    if title:
        lines.append(f"活动: {title}")
    lines.append(f"活动 ID: {course_id}")
    lines.append(f"动作: {action_label}")

    if isinstance(info, dict):
        si_start = str(info.get("sign_in_start_time") or "")
        si_end = str(info.get("sign_in_end_time") or "")
        so_start = str(info.get("sign_out_start_time") or "")
        so_end = str(info.get("sign_out_end_time") or "")
        if si_start or si_end:
            lines.append(f"签到窗口: {si_start or '未设置'} ~ {si_end or '未设置'}")
        if so_start or so_end:
            lines.append(f"签退窗口: {so_start or '未设置'} ~ {so_end or '未设置'}")

    lines.append(
        f"现场统计: 已签到 {_count_text(info, 'sign_in_count')}, "
        f"已签退 {_count_text(info, 'sign_out_count')}"
    )

    address = _address_text(info)
    if address:
        lines.append(f"打卡位置: {address}")

    count_key = "sign_out_count" if action_label == "签退" else "sign_in_count"
    raw = info.get(count_key) if isinstance(info, dict) else None
    try:
        count_value = int(raw) if raw is not None and raw != "" else None
    except (TypeError, ValueError):
        count_value = None
    if count_value == 0:
        lines.append(
            f"⚠ {action_label}人数为 0，该活动的{action_label}流程可能尚未开放，"
            "确认后提交仍可能被判为无效。"
        )

    lines.append("")
    lines.append("确认后才会提交打卡请求。")
    return "\n".join(lines)


def confirm_sign_action(
    parent: Any,
    course_id: int,
    action_label: str,
    title: str = "",
    info: object = None,
) -> bool:
    """弹出确认窗口；只有用户明确选择「是」才返回 True。"""
    text = build_sign_confirm_text(course_id, action_label, title, info)
    choice = QMessageBox.question(
        parent,
        f"确认{action_label}",
        text,
        QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
        QMessageBox.StandardButton.No,
    )
    return choice == QMessageBox.StandardButton.Yes
