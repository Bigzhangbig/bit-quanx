"""Exercise the real profile controls with delayed, entirely local worker results."""
import os
from types import SimpleNamespace

import pytest

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
pytest.importorskip("PySide6")
from PySide6.QtWidgets import QApplication

from dekt_gui_app.dekt_gui import main_window


@pytest.fixture
def profile(monkeypatch):
    app = QApplication.instance() or QApplication([])
    monkeypatch.setattr(main_window, "load_config", lambda: main_window.AppConfig(token="acct-A"))
    win = main_window.MainWindow()
    jobs = []
    # Hold actual Worker objects without running their HTTP functions.
    win.pool = SimpleNamespace(start=jobs.append)
    try:
        yield win, win.profile_widget, jobs
    finally:
        try:
            win.close()
            win.deleteLater()
        except RuntimeError:
            pass  # window C++ object already destroyed (close-with-inflight test)
        app.processEvents()


def emit(worker, result):
    # Hold a reference to the signal owner through emission.
    worker.signals.done.emit(result)


def summary(account):
    return True, "OK", {
        "model": {"student": {"name": account, "student_no": "id-" + account}, "score": 9},
        "leaderScore": [{"name": account, "score": 5}],
        "transcriptScore": [{"transcript_name": account, "score": {"score": 7}}],
    }


def detail(account):
    return True, "OK", {"items": [{"course_name": account}], "total": 21}


def test_switch_clears_visible_data_and_allows_new_request(profile):
    win, view, jobs = profile
    win.main_tabs.setCurrentWidget(view)
    emit(jobs.pop(), summary("A"))
    view.detail_load.click()
    emit(jobs.pop(), detail("A"))
    assert view.detail_table.item(0, 0).text() == "A"
    view.detail_next.click()
    late = jobs.pop()
    win.token_input.setText("account-B")
    assert view.name_label.text() == view.student_no_label.text() == "-"
    assert view.total_score_label.text() == "-"
    assert view.radar_chart.data == []
    assert view.score_table.rowCount() == view.detail_table.rowCount() == 0
    assert view.detail_load.isEnabled() and view.detail_kind.isEnabled()
    assert not view.detail_previous.isEnabled() and not view.detail_next.isEnabled()
    win.on_profile_refresh()
    emit(jobs.pop(), summary("B"))
    late.signals.done.emit(detail("A"))
    assert view.name_label.text() == "B"
    assert view.detail_table.rowCount() == 0


@pytest.mark.parametrize("old", [detail("A"), (False, "old error", {})])
def test_old_reply_cannot_finish_new_accounts_same_page(profile, old):
    win, view, jobs = profile
    view.detail_load.click()
    first = jobs.pop()
    win._on_pull_gist_done((True, "account-B", "fixture"))
    view.detail_load.click()
    assert len(jobs) == 1
    current = jobs.pop()
    first.signals.done.emit(old)
    assert not view.detail_load.isEnabled()
    assert view.detail_status.text() == "正在加载…"
    assert view.detail_table.rowCount() == 0
    current.signals.done.emit(detail("B"))
    assert view.detail_table.item(0, 0).text() == "B"
    assert view.detail_next.isEnabled()


def test_logout_and_return_to_same_token_rejects_old_results(profile):
    win, view, jobs = profile
    win.on_profile_refresh()
    first = jobs.pop()
    view.detail_load.click()
    late = jobs.pop()
    win.token_input.clear()
    view.detail_load.click()
    assert view.detail_status.text() == "请先登录"
    assert not jobs
    win.token_input.setText("account-A")
    win.on_profile_refresh()
    emit(jobs.pop(), summary("A-new"))
    first.signals.done.emit(summary("A-old"))
    late.signals.done.emit(detail("A-old"))
    assert view.name_label.text() == "A-new"
    assert view.detail_table.rowCount() == 0


def test_independent_latest_summary_and_detail_keep_current_failure(profile):
    win, view, jobs = profile
    win.on_profile_refresh()
    stale = jobs.pop()
    view.detail_load.click()
    page = jobs.pop()
    win.on_profile_refresh()
    emit(jobs.pop(), (False, "new error", {}))
    stale.signals.done.emit(summary("stale"))
    page.signals.done.emit((False, "detail error", {}))
    assert win.status_label.text() == "加载个人成绩失败: new error"
    assert view.name_label.text() == "-"
    assert view.detail_status.text() == "detail error"
    assert view.detail_load.isEnabled() and view.detail_kind.isEnabled()
    view.detail_load.click()
    emit(jobs.pop(), detail("recovered"))
    win.on_profile_refresh()
    emit(jobs.pop(), summary("current"))
    assert view.detail_table.item(0, 0).text() == "recovered"
    assert view.name_label.text() == "current"


@pytest.mark.parametrize("old", [summary("A"), (False, "stale error", {})])
def test_delayed_summary_after_account_change(profile, old):
    win, view, jobs = profile
    win.on_profile_refresh()
    first = jobs.pop()
    win.token_input.setText("account-B")
    win.on_profile_refresh()
    emit(jobs.pop(), summary("B"))
    first.signals.done.emit(old)
    assert view.name_label.text() == "B"
    assert win.status_label.text() == "个人成绩加载完成"


def test_delayed_details_after_account_change_do_not_mix_with_new_name(profile):
    win, view, jobs = profile
    win.on_profile_refresh()
    emit(jobs.pop(), summary("A"))
    view.detail_load.click()
    first = jobs.pop()
    win.token_input.setText("account-B")
    win.on_profile_refresh()
    emit(jobs.pop(), summary("B"))
    first.signals.done.emit(detail("A"))
    assert view.name_label.text() == "B"
    assert view.detail_table.rowCount() == 0


def test_real_worker_pool_rejects_queued_callbacks_on_token_change(profile, monkeypatch):
    """Jobs finish off-thread; Qt still has their replies queued when the token changes."""
    from PySide6.QtCore import QThreadPool

    win, view, _ = profile
    win.pool = QThreadPool()
    monkeypatch.setattr(main_window, "get_transcript_score", lambda token, *_: summary(token))
    monkeypatch.setattr(main_window, "get_transcript_detail_page", lambda token, *_: detail(token))
    win.on_profile_refresh()
    view.detail_load.click()
    assert win.pool.waitForDone(3000)
    win.token_input.setText("account-B")
    QApplication.processEvents()
    assert view.name_label.text() == "-"
    assert view.detail_table.rowCount() == 0
    win.on_profile_refresh()
    view.detail_load.click()
    assert win.pool.waitForDone(3000)
    QApplication.processEvents()
    assert view.name_label.text() == "account-B"
    assert view.detail_table.item(0, 0).text() == "account-B"


def test_real_pool_queued_old_reply_never_overwrites_new_account(profile, monkeypatch):
    """A finished reply must not be shown after switching to another account.

    The old account's worker has finished, so its reply is sitting in the event
    queue unconsumed when the token changes.  Releasing the old signals object
    and allocating the new account's one can reuse the very same C++ address,
    which used to make ``self.sender()`` resolve to the new account's signals
    object and display the old account's data instead.  Both the summary reply
    and the detail reply take this path, so the loop alternates between them.
    """
    from PySide6.QtCore import QThreadPool

    win, view, _ = profile
    win.pool = QThreadPool()
    monkeypatch.setattr(main_window, "get_transcript_score", lambda token, *_: summary(token))
    monkeypatch.setattr(main_window, "get_transcript_detail_page", lambda token, *_: detail(token))

    for round_no in range(10):
        win.token_input.setText("account-A")
        if round_no % 2:
            # A's detail reply is queued but not delivered yet.
            view.detail_load.click()
            assert win.pool.waitForDone(6000)
            win.token_input.setText("account-B")
            view.detail_load.click()
            win.on_profile_refresh()
        else:
            # A's summary reply is queued but not delivered yet.
            win.on_profile_refresh()
            assert win.pool.waitForDone(6000)
            win.token_input.setText("account-B")
            win.on_profile_refresh()
            view.detail_load.click()
        assert win.pool.waitForDone(6000)
        QApplication.processEvents()
        assert view.name_label.text() == "account-B", (
            f"round {round_no}: stale account-A summary shown for account-B"
        )
        assert view.detail_table.rowCount() == 1
        assert view.detail_table.item(0, 0).text() == "account-B", (
            f"round {round_no}: stale account-A detail shown for account-B"
        )

def test_gate_old_replies_before_new_replies_stay_empty(profile):
    """U6 gate: B's workers are held by the fake pool; A's late replies must
    leave the (cleared) UI empty, and only B's replies may populate it."""
    win, view, jobs = profile
    win.on_profile_refresh()          # A summary held
    view.detail_load.click()          # A detail held
    win.token_input.setText("account-B")  # clears UI, invalidates A replies
    win.on_profile_refresh()          # B summary held (not yet delivered)
    view.detail_load.click()          # B detail held
    assert len(jobs) == 4
    summary_a, detail_a, summary_b, detail_b = list(jobs)
    # Gate: deliver ONLY A's stale replies while B is still pending.
    summary_a.signals.done.emit(summary("A"))
    detail_a.signals.done.emit(detail("A"))
    assert view.name_label.text() == "-"
    assert view.score_table.rowCount() == 0
    assert view.detail_table.rowCount() == 0
    # Release B: now B must be shown.
    summary_b.signals.done.emit(summary("B"))
    detail_b.signals.done.emit(detail("B"))
    assert view.name_label.text() == "B"
    assert view.detail_table.item(0, 0).text() == "B"


def test_close_with_inflight_workers_disconnects_replies(profile):
    """U5: closing/destroying the window with profile replies in flight must
    not let a queued reply touch the destroyed window."""
    win, view, jobs = profile
    win.show()
    win.on_profile_refresh()
    view.detail_load.click()
    workers = list(jobs)
    assert len(workers) == 2
    # Spy slot counting deliveries: connected alongside the window's own
    # slots, so it proves whether closeEvent's disconnect() took effect.
    calls = []
    for worker in workers:
        worker.signals.done.connect(lambda result: calls.append(result))
    # Baseline: while connected, each emit reaches the spy exactly once.
    workers[0].signals.done.emit(summary("A"))
    workers[1].signals.done.emit(detail("A"))
    assert len(calls) == 2
    # Delivering those replies deregistered both workers (their done
    # handlers pop _profile_inflight); restore the in-flight registry
    # that closeEvent keys its disconnect loop off.
    win._profile_inflight[("summary", win._profile_summary_seq)] = workers[0]
    win._profile_inflight[("detail", win._profile_detail_seq)] = workers[1]
    win.close()
    win.deleteLater()
    QApplication.processEvents()
    # After destruction: no exception may bubble out of emit, and the spy
    # must not be called again (a no-op disconnect would increment it).
    workers[0].signals.done.emit(summary("A"))
    workers[1].signals.done.emit(detail("A"))
    QApplication.processEvents()
    assert len(calls) == 2
