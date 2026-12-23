import pytest

from pdf_mcp.common import MM, Frame, PdfToolError, parse_pages, place_box
from pdf_mcp.files import FileAccess, clean_path


def test_page_lists():
    assert parse_pages("1-3,5", 6) == [0, 1, 2, 4]
    assert parse_pages("4-", 6) == [3, 4, 5]
    assert parse_pages("-2", 6) == [0, 1]
    assert parse_pages("3-1", 6) == [2, 1, 0]
    assert parse_pages("last", 6) == [5]
    assert parse_pages(None, 3) == [0, 1, 2]
    with pytest.raises(PdfToolError, match="has 6 pages"):
        parse_pages("7", 6)
    with pytest.raises(PdfToolError, match="not a page list"):
        parse_pages("eins", 6)


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_frame_round_trip(rotation):
    frame = Frame.of((10, 20, 605, 862), rotation)
    for u, v in [(0, 0), (100, 50), (frame.width, frame.height)]:
        x, y = frame.to_user(u, v)
        assert frame.to_visible(x, y) == pytest.approx((u, v))
    # The visible top-left corner maps to the corner a reader sees top-left.
    expected = {0: (10, 862), 90: (10, 20), 180: (605, 20), 270: (605, 862)}[rotation]
    assert frame.to_user(0, 0) == pytest.approx(expected)


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_visible_matrix_matches_to_user(rotation):
    frame = Frame.of((0, 0, 595, 842), rotation)
    a, b, c, d, e, f = frame.visible_matrix()
    for u, v in [(30, 40), (200, 500)]:
        s, t = u, frame.height - v  # visible, y up
        assert (a * s + c * t + e, b * s + d * t + f) == pytest.approx(frame.to_user(u, v))


def test_place_box():
    frame = Frame.of((0, 0, 595.28, 841.89), 0)
    u, v, w, h = place_box(frame, width_mm=60, height_mm=25, position="bottom-right")
    assert u + w == pytest.approx(frame.width - 15 * MM)
    assert v + h == pytest.approx(frame.height - 15 * MM)
    assert place_box(frame, width_mm=1, height_mm=1, box=[10, 20, 30, 40]) == pytest.approx((10 * MM, 20 * MM, 30 * MM, 40 * MM))
    anchor = (100.0, 700.0, 80.0, 10.0)
    u, v, w, h = place_box(frame, width_mm=50, height_mm=20, anchor=anchor, anchor_place="above")
    assert v + h < anchor[1] and u == anchor[0]
    with pytest.raises(PdfToolError):
        place_box(frame, width_mm=1, height_mm=1, position="middle")


def test_paths_stay_inside(tmp_path):
    assert clean_path("a\\b.pdf") == "a/b.pdf"
    for bad in ["/etc/passwd", "../x.pdf", "a/../../x.pdf", "C:/x.pdf", ""]:
        with pytest.raises(PdfToolError):
            clean_path(bad)
    outside = tmp_path.parent / "outside.pdf"
    outside.write_bytes(b"%PDF-1.4")
    (tmp_path / "link.pdf").symlink_to(outside)
    files = FileAccess.for_request({}, str(tmp_path))
    with pytest.raises(PdfToolError, match="leaves the folder"):
        files.read("link.pdf")


def test_carried_files_win_over_the_folder(tmp_path):
    (tmp_path / "a.pdf").write_bytes(b"from disk")
    files = FileAccess.for_request({"starlingai/files": {"a.pdf": "ZnJvbSByZXF1ZXN0"}}, str(tmp_path))
    assert files.read("a.pdf") == b"from request"
    with pytest.raises(PdfToolError, match="was not sent"):
        files.read("b.pdf")
    files.write("out/b.pdf", b"x")
    assert files.outputs == [("out/b.pdf", b"x", "application/pdf")]
    assert not (tmp_path / "out").exists()
