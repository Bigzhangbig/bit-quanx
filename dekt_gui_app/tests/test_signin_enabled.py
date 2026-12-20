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


def test_sign_actions_are_enabled() -> None:
    assert SIGN_ACTIONS_ENABLED is True


def test_run_sign_action_task_submits_inside_window() -> None:
    dummy = _SignWindowDummy()
    with (
        patch(
            "dekt_gui.main_window.get_checkin_info",
            return_value=(True, "OK", _window_info()),
        ) as get_info,
        patch("dekt_gui.main_window.submit_sign_action", return_value=(True, "打卡成功")) as submit,
    ):
        ok, msg = MainWindow._run_sign_action_task(
            dummy, "fixture", 2995, "signIn", {}, False,
        )
    assert ok
    assert "签到" in msg
    get_info.assert_called_once()
    submit.assert_called_once()
    assert submit.call_args.kwargs["course_id"] == 2995


def test_run_sign_action_task_refuses_outside_window() -> None:
    dummy = _SignWindowDummy()
    with (
        patch(
            "dekt_gui.main_window.get_checkin_info",
            return_value=(True, "OK", _window_info(offset_start=-600, offset_end=-300)),
        ),
        patch("dekt_gui.main_window.submit_sign_action", return_value=(True, "打卡成功")) as submit,
    ):
        ok, msg = MainWindow._run_sign_action_task(
            dummy, "fixture", 2995, "signIn", {}, False,
        )
    assert not ok
    assert "时间窗口" in msg
    submit.assert_not_called()


def test_on_sign_action_starts_worker_when_enabled() -> None:
    dummy = MagicMock()
    dummy.sign_table.currentRow.return_value = 0
    with patch("dekt_gui.main_window.QMessageBox") as msg_box:
        MainWindow.on_sign_action(dummy, "signIn")
        assert not msg_box.information.called
        assert not msg_box.warning.called
    dummy.pool.start.assert_called_once()


def test_calendar_do_checkin_submits_inside_window() -> None:
    with (
        patch(
            "dekt_gui.calendar_mixin.get_checkin_info",
            return_value=(True, "OK", _window_info()),
        ) as get_info,
        patch("dekt_gui.calendar_mixin.submit_sign_action", return_value=(True, "打卡成功")) as submit,
    ):
        ok, msg, _ = CalendarMixin._do_checkin(SimpleNamespace(), "fixture", 2995, False)
    assert ok
    get_info.assert_called_once()
    submit.assert_called_once()
    assert submit.call_args.args[1] == 2995


def test_calendar_do_checkin_refuses_outside_window() -> None:
    with (
        patch(
            "dekt_gui.calendar_mixin.get_checkin_info",
            return_value=(True, "OK", _window_info(offset_start=-600, offset_end=-300)),
        ),
        patch("dekt_gui.calendar_mixin.submit_sign_action", return_value=(True, "打卡成功")) as submit,
    ):
        ok, msg, _ = CalendarMixin._do_checkin(SimpleNamespace(), "fixture", 2995, False)
    assert not ok
    assert "时间窗口" in msg
    submit.assert_not_called()
