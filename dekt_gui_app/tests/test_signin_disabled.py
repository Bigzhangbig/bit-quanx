from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from dekt_gui.calendar_mixin import CalendarMixin
from dekt_gui.main_window import MainWindow


def test_run_sign_action_task_does_not_call_api_when_disabled() -> None:
    with (
        patch("dekt_gui.main_window.get_checkin_info", return_value=(True, "OK", {})) as get_info,
        patch("dekt_gui.main_window.submit_sign_action", return_value=(True, "OK")) as submit,
    ):
        ok, msg = MainWindow._run_sign_action_task(
            SimpleNamespace(), "fixture", 2995, "signIn", {}, False,
        )
        assert not ok
        assert "禁用" in msg
        get_info.assert_not_called()
        submit.assert_not_called()


def test_on_sign_action_shows_disabled_notice_without_starting_worker() -> None:
    dummy = MagicMock()
    dummy.sign_table.currentRow.return_value = 0
    with patch("dekt_gui.main_window.QMessageBox") as msg_box:
        MainWindow.on_sign_action(dummy, "signIn")
        dummy.pool.start.assert_not_called()
        assert msg_box.information.called or msg_box.warning.called
        text = " ".join(str(call.args) for call in msg_box.information.call_args_list + msg_box.warning.call_args_list)
        assert "禁用" in text


def test_calendar_do_checkin_does_not_call_api_when_disabled() -> None:
    with (
        patch("dekt_gui.calendar_mixin.get_checkin_info", return_value=(True, "OK", {})) as get_info,
        patch("dekt_gui.calendar_mixin.submit_sign_action", return_value=(True, "OK")) as submit,
    ):
        ok, msg, _ = CalendarMixin._do_checkin(SimpleNamespace(), "fixture", 2995, False)
        assert not ok
        assert "禁用" in msg
        get_info.assert_not_called()
        submit.assert_not_called()
