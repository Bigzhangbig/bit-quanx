import os

import pytest

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
pytest.importorskip("PySide6")
from PySide6.QtWidgets import QApplication

from dekt_gui.profile_widget import ProfileWidget


def test_details_are_loaded_on_request_and_paginated():
    app = QApplication.instance() or QApplication([])
    widget = ProfileWidget()
    emitted = []
    widget.detail_requested.connect(lambda kind, page: emitted.append((kind, page)))
    assert emitted == []
    widget.detail_kind.setCurrentIndex(2)
    widget.detail_load.click()
    assert emitted == [("moral", 1)]
    widget.display_detail("base", 1, (True, "OK", {"items": [], "total": 0}))
    assert not widget.detail_load.isEnabled()
    widget.display_detail("moral", 1, (True, "OK", {
        "items": [{"type": {"name": "示例"}, "score": "0.25", "join_time": "2026-01-01"}], "total": 21,
    }))
    assert widget.detail_table.item(0, 0).text() == "示例"
    assert widget.detail_table.item(0, 1).text() == "0.25"
    assert widget.detail_next.isEnabled()
    widget.detail_next.click()
    assert emitted[-1] == ("moral", 2)
    widget.display_detail("moral", 2, (False, "临时错误", {}))
    assert widget.detail_load.isEnabled()
    assert widget.detail_kind.isEnabled()
    assert widget.detail_status.text() == "临时错误"
    widget.close()
    app.processEvents()
