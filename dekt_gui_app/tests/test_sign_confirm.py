from __future__ import annotations

from unittest.mock import patch

from dekt_gui.sign_confirm import (
    build_sign_confirm_text,
    confirm_sign_action,
    current_sign_window,
    sign_action_label,
)


def _info() -> dict:
    return {
        "title": "特立书院活动",
        "sign_in_start_time": "2026-12-24 18:00:00",
        "sign_in_end_time": "2026-12-24 19:00:00",
        "sign_out_start_time": "2026-12-24 20:30:00",
        "sign_out_end_time": "2026-12-24 22:00:00",
        "sign_in_count": 0,
        "sign_out_count": 47,
        "sign_in_address": [{"address": "良乡校区综合教学楼"}],
    }


def test_build_sign_confirm_text_contains_core_fields() -> None:
    text = build_sign_confirm_text(3098, "签到", "特立书院活动", _info())
    assert "活动 ID: 3098" in text
    assert "动作: 签到" in text
    assert "已签到 0" in text
    assert "已签退 47" in text
    assert "良乡校区综合教学楼" in text
    assert "签到窗口" in text


def test_build_sign_confirm_text_warns_when_count_is_zero() -> None:
    text = build_sign_confirm_text(3098, "签到", "特立书院活动", _info())
    assert "⚠" in text
    assert "签到人数为 0" in text


def test_build_sign_confirm_text_no_warning_when_count_positive() -> None:
    info = _info()
    info["sign_in_count"] = 12
    text = build_sign_confirm_text(3098, "签到", "特立书院活动", info)
    assert "⚠" not in text


def test_confirm_sign_action_returns_false_unless_yes() -> None:
    with patch("dekt_gui.sign_confirm.QMessageBox") as box:
        yes = box.StandardButton.Yes
        no = box.StandardButton.No
        box.question.return_value = no
        assert confirm_sign_action(None, 3098, "签到", "活动", _info()) is False
        box.question.return_value = yes
        assert confirm_sign_action(None, 3098, "签到", "活动", _info()) is True


def test_current_sign_window_returns_none_outside_windows() -> None:
    info = {
        "sign_in_start_time": "2020-01-01 00:00:00",
        "sign_in_end_time": "2020-01-01 01:00:00",
        "sign_out_start_time": "2020-01-01 02:00:00",
        "sign_out_end_time": "2020-01-01 03:00:00",
    }
    assert current_sign_window(info) is None
    assert sign_action_label(info) == "签到"
