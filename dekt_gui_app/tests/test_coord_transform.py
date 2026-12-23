from __future__ import annotations

import os

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

from dekt_gui.image_mixin import ImageMixin


def test_gcj02_to_wgs84_liangxiang_south_playground() -> None:
    # 来自 tests/_raw_target_1134.json（北京理工大学良乡校区南区，GCJ-02）
    gcj_lat, gcj_lon = 39.729494059637744, 116.1687341285051
    wgs_lat, wgs_lon = ImageMixin._gcj02_to_wgs84(gcj_lat, gcj_lon)

    assert abs(wgs_lat - 39.728194) < 1e-5
    assert abs(wgs_lon - 116.162571) < 1e-5
    # 确认确实修正了偏移
    assert wgs_lat < gcj_lat
    assert wgs_lon < gcj_lon


def test_gcj02_to_wgs84_out_of_china_unchanged() -> None:
    lat, lon = 35.6762, 139.6503  # 东京
    assert ImageMixin._gcj02_to_wgs84(lat, lon) == (lat, lon)
