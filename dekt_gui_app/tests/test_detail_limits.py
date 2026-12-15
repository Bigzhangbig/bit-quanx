from __future__ import annotations

from dekt_gui.detail_mixin import DetailMixin


class _DummyDetail(DetailMixin):
    pass


_DUMMY = _DummyDetail()


def test_captured_empty_string_arrays_render_no_limit_lines() -> None:
    assert _DUMMY._limit_lines({"college": "[]", "grade": "[]", "student_type": "[]"}) == []
    assert _DUMMY._limit_lines({"college": [], "grade": None, "student_type": ""}) == []


def test_captured_arrays_and_json_strings_render_readable_limits() -> None:
    course = {"college": ["特立书院"], "grade": [2026], "student_type": ["本科生"]}
    assert _DUMMY._limit_lines(course) == ["学院限制：特立书院", "年级限制：2026", "类型限制：本科生"]

    encoded = {"college": '["徐特立学院"]', "grade": '["2025"]', "student_type": '["本科生"]'}
    assert _DUMMY._limit_lines(encoded) == ["学院限制：徐特立学院", "年级限制：2025", "类型限制：本科生"]
