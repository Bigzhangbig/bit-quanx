from __future__ import annotations

from datetime import datetime, timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from dekt_gui.calendar_mixin import CalendarMixin
from dekt_gui.constants import SIGN_ACTIONS_ENABLED
from dekt_gui.main_window import MainWindow


class _SignWindowDummy:
    """只提供 MainWindow 打卡路径用到的辅助方法。"""

    _parse_time = MainWindow._parse_time
    _within_window = MainWindow._within_window
    _first_non_empty = MainWindow._first_non_empty


def _window_info(offset_start: int = -60, offset_end: int = 60) -> dict:
    now = datetime.now()
    start = (now + timedelta(minutes=offset_start)).strftime("%Y-%m-%d %H:%M:%S")
    end = (now + timedelta(minutes=offset_end)).strftime("%Y-%m-%d %H:%M:%S")
    return {
        "sign_in_start_time": start,
        "sign_in_end_time": end,
        "sign_out_start_time": "",
        "sign_out_end_time": "",
        "sign_in_address": [
            {"address": "良乡校区综合教学楼", "latitude": 39.9, "longitude": 116.3}
        ],
    }


def _context(course_id: int = 2995, action: str = "signIn") -> dict:
    return {
        "course_id": course_id,
        "action": action,
        "address": "良乡校区综合教学楼",
        "latitude": 39.9,
        "longitude": 116.3,
        "info": _window_info(),
        "title": "测试活动",
    }


def _gui_dummy() -> MagicMock:
    dummy = MagicMock()
    dummy.token_input.text.return_value = "fixture-token"
    dummy.tls_insecure_checkbox.isChecked.return_value = False
    return dummy


def test_sign_actions_are_enabled() -> None:
    assert SIGN_ACTIONS_ENABLED is True


# ====== 第一阶段：只取详情，不提交 ======
def test_prepare_sign_action_task_resolves_context_without_submitting() -> None:
    dummy = _SignWindowDummy()
    with (
        patch(
            "dekt_gui.main_window.get_checkin_info",
            return_value=(True, "OK", _window_info()),
        ) as get_info,
        patch("dekt_gui.main_window.submit_sign_action", return_value=(True, "打卡成功")) as submit,
    ):
        ok, _msg, context = MainWindow._prepare_sign_action_task(
            dummy, "fixture", 2995, "signIn", {}, False,
        )
    assert ok
    assert context["course_id"] == 2995
    assert context["action"] == "signIn"
    assert context["latitude"] == 39.9
    assert context["longitude"] == 116.3
    get_info.assert_called_once()
    submit.assert_not_called()


def test_prepare_sign_action_task_refuses_outside_window() -> None:
    dummy = _SignWindowDummy()
    with (
        patch(
            "dekt_gui.main_window.get_checkin_info",
            return_value=(True, "OK", _window_info(offset_start=-600, offset_end=-300)),
        ),
        patch("dekt_gui.main_window.submit_sign_action", return_value=(True, "打卡成功")) as submit,
    ):
        ok, msg, _ = MainWindow._prepare_sign_action_task(
            dummy, "fixture", 2995, "signIn", {}, False,
        )
    assert not ok
    assert "时间窗口" in msg
    submit.assert_not_called()


def test_submit_sign_action_task_posts_with_resolved_context() -> None:
    dummy = _SignWindowDummy()
    with patch("dekt_gui.main_window.submit_sign_action", return_value=(True, "打卡成功")) as submit:
        ok, msg = MainWindow._submit_sign_action_task(
            dummy, "fixture", 2995, "signIn", _context(), False,
        )
    assert ok
    assert "签到" in msg
    submit.assert_called_once()
    assert submit.call_args.kwargs["course_id"] == 2995
    assert submit.call_args.kwargs["latitude"] == 39.9


# ====== 确认窗口：确认后才放行 ======
def test_on_sign_action_ready_requires_confirmation_before_submit() -> None:
    dummy = _gui_dummy()
    with patch("dekt_gui.main_window.confirm_sign_action", return_value=False) as confirm:
        MainWindow._on_sign_action_ready(dummy, (True, "OK", _context()))
    confirm.assert_called_once()
    dummy.pool.start.assert_not_called()
    assert any("已取消" in str(call) for call in dummy._set_status.call_args_list)


def test_on_sign_action_ready_submits_after_confirmation() -> None:
    dummy = _gui_dummy()
    with patch("dekt_gui.main_window.confirm_sign_action", return_value=True) as confirm:
        MainWindow._on_sign_action_ready(dummy, (True, "OK", _context()))
    confirm.assert_called_once()
    dummy.pool.start.assert_called_once()


def test_on_sign_action_ready_does_not_confirm_when_prepare_failed() -> None:
    dummy = _gui_dummy()
    with patch("dekt_gui.main_window.confirm_sign_action", return_value=True) as confirm:
        MainWindow._on_sign_action_ready(dummy, (False, "当前不在签到时间窗口", {}))
    confirm.assert_not_called()
    dummy.pool.start.assert_not_called()


def test_on_sign_action_starts_worker_when_enabled() -> None:
    dummy = _gui_dummy()
    dummy.sign_table.currentRow.return_value = 0
    dummy.sign_table.item.return_value.text.return_value = "2995"
    dummy.sign_table.item.return_value.data.return_value = {}
    with patch("dekt_gui.main_window.QMessageBox") as msg_box:
        MainWindow.on_sign_action(dummy, "signIn")
        assert not msg_box.information.called
        assert not msg_box.warning.called
    dummy.pool.start.assert_called_once()


# ====== 日历打卡：同样需要确认 ======
def test_calendar_prepare_checkin_resolves_context_without_submit() -> None:
    with (
        patch(
            "dekt_gui.calendar_mixin.get_checkin_info",
            return_value=(True, "OK", _window_info()),
        ) as get_info,
        patch("dekt_gui.calendar_mixin.submit_sign_action", return_value=(True, "打卡成功")) as submit,
    ):
        ok, _msg, context = CalendarMixin._prepare_checkin(SimpleNamespace(), "fixture", 2995, False)
    assert ok
    assert context["course_id"] == 2995
    assert context["latitude"] == 39.9
    get_info.assert_called_once()
    submit.assert_not_called()


def test_calendar_prepare_checkin_refuses_outside_window() -> None:
    with (
        patch(
            "dekt_gui.calendar_mixin.get_checkin_info",
            return_value=(True, "OK", _window_info(offset_start=-600, offset_end=-300)),
        ),
        patch("dekt_gui.calendar_mixin.submit_sign_action", return_value=(True, "打卡成功")) as submit,
    ):
        ok, msg, _ = CalendarMixin._prepare_checkin(SimpleNamespace(), "fixture", 2995, False)
    assert not ok
    assert "时间窗口" in msg
    submit.assert_not_called()


def test_calendar_checkin_ready_requires_confirmation_before_submit() -> None:
    dummy = _gui_dummy()
    with patch("dekt_gui.calendar_mixin.confirm_sign_action", return_value=False) as confirm:
        CalendarMixin._on_calendar_checkin_ready(dummy, (True, "OK", _context()))
    confirm.assert_called_once()
    dummy.pool.start.assert_not_called()
    assert any("已取消" in str(call) for call in dummy._set_status.call_args_list)


def test_calendar_checkin_ready_submits_after_confirmation() -> None:
    dummy = _gui_dummy()
    with patch("dekt_gui.calendar_mixin.confirm_sign_action", return_value=True) as confirm:
        CalendarMixin._on_calendar_checkin_ready(dummy, (True, "OK", _context()))
    confirm.assert_called_once()
    dummy.pool.start.assert_called_once()


def test_calendar_checkin_ready_does_not_confirm_when_prepare_failed() -> None:
    dummy = _gui_dummy()
    with patch("dekt_gui.calendar_mixin.confirm_sign_action", return_value=True) as confirm:
        CalendarMixin._on_calendar_checkin_ready(dummy, (False, "当前不在签到/签退时间窗口", {}))
    confirm.assert_not_called()
    dummy.pool.start.assert_not_called()
