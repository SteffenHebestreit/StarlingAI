"""Shared pieces: the error a tool reports, page lists, millimetres, and where things go on a page.

Positions are given the way a person sees the page: millimetres from its top-left corner, on the page as
shown (a page with /Rotate 90 is measured after turning it). `Frame` turns that into PDF user space, which
starts bottom-left on the unturned page, so a box lands where it was meant on any page.
"""

from __future__ import annotations

import datetime as _dt
import os
import re
from dataclasses import dataclass
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

MM = 72.0 / 25.4  # points per millimetre

POSITIONS = (
    "top-left", "top-center", "top-right",
    "center-left", "center", "center-right",
    "bottom-left", "bottom-center", "bottom-right",
)
ANCHOR_PLACES = ("above", "below", "left", "right", "over")


class PdfToolError(Exception):
    """A request the tool will not or cannot carry out; the message goes back to the caller as is."""


def now_in(zone: str | None) -> _dt.datetime:
    """Now, in the zone a request names (the person's), else the server's own (TZ); always aware, so a
    written time can name its zone."""
    if zone:
        try:
            return _dt.datetime.now(ZoneInfo(zone))
        except (ZoneInfoNotFoundError, ValueError):
            pass
    return _dt.datetime.now().astimezone()


def parse_pages(spec: str | None, count: int) -> list[int]:
    """'1-3,5,8-', 'last', 'all' or empty -> 0-based page indexes in the order given.

    A range may run backwards ('5-3' -> 5,4,3) and a page may repeat; a page outside the document is
    an error that names the page count, so a caller can correct itself.
    """
    if count <= 0:
        raise PdfToolError("the PDF has no pages")
    text = (spec or "").strip().lower()
    if text in ("", "all"):
        return list(range(count))

    def number(token: str) -> int:
        token = token.strip()
        if token == "last":
            return count
        if not token.isdigit():
            raise PdfToolError(f"'{spec}' is not a page list: use numbers, ranges like 2-5 or 3-, and 'last'")
        value = int(token)
        if not 1 <= value <= count:
            raise PdfToolError(f"page {value} does not exist: the PDF has {count} page{'s' if count != 1 else ''}")
        return value

    pages: list[int] = []
    for part in text.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            start_text, end_text = part.split("-", 1)
            start = number(start_text) if start_text.strip() else 1
            end = number(end_text) if end_text.strip() else count
            step = 1 if end >= start else -1
            pages.extend(range(start - 1, end - 1 + step, step))
        else:
            pages.append(number(part) - 1)
    if not pages:
        raise PdfToolError(f"'{spec}' names no page")
    return pages


@dataclass(frozen=True)
class Frame:
    """A page's visible area: its crop box and how far it is turned (0, 90, 180 or 270, clockwise)."""

    x0: float
    y0: float
    x1: float
    y1: float
    rotation: int = 0

    @classmethod
    def of(cls, box: tuple[float, float, float, float], rotation: int) -> "Frame":
        x0, y0, x1, y1 = (float(v) for v in box)
        return cls(min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1), int(rotation or 0) % 360)

    @property
    def width(self) -> float:
        """Visible width in points."""
        return (self.y1 - self.y0) if self.rotation in (90, 270) else (self.x1 - self.x0)

    @property
    def height(self) -> float:
        """Visible height in points."""
        return (self.x1 - self.x0) if self.rotation in (90, 270) else (self.y1 - self.y0)

    def to_user(self, u: float, v: float) -> tuple[float, float]:
        """A point measured from the visible top-left (u right, v down) -> PDF user space."""
        r = self.rotation
        if r == 90:
            return self.x0 + v, self.y0 + u
        if r == 180:
            return self.x1 - u, self.y0 + v
        if r == 270:
            return self.x1 - v, self.y1 - u
        return self.x0 + u, self.y1 - v

    def to_visible(self, x: float, y: float) -> tuple[float, float]:
        """The inverse of `to_user`."""
        r = self.rotation
        if r == 90:
            return y - self.y0, x - self.x0
        if r == 180:
            return self.x1 - x, y - self.y0
        if r == 270:
            return self.y1 - y, self.x1 - x
        return x - self.x0, self.y1 - y

    def box_to_user(self, u: float, v: float, w: float, h: float) -> tuple[float, float, float, float]:
        """A visible box (top-left u, v and size) -> (xmin, ymin, xmax, ymax) in user space."""
        ax, ay = self.to_user(u, v)
        bx, by = self.to_user(u + w, v + h)
        return min(ax, bx), min(ay, by), max(ax, bx), max(ay, by)

    def user_box_to_visible(self, rect: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
        """(xmin, ymin, xmax, ymax) in user space -> visible (u, v, w, h)."""
        ax, ay = self.to_visible(rect[0], rect[1])
        bx, by = self.to_visible(rect[2], rect[3])
        return min(ax, bx), min(ay, by), abs(bx - ax), abs(by - ay)

    def visible_matrix(self) -> tuple[float, float, float, float, float, float]:
        """The PDF matrix that maps drawing in visible coordinates (origin bottom-left, y up) to user
        space, so an overlay drawn upright appears upright on a turned page."""
        r = self.rotation
        if r == 90:
            return 0.0, 1.0, -1.0, 0.0, self.x1, self.y0
        if r == 180:
            return -1.0, 0.0, 0.0, -1.0, self.x1, self.y1
        if r == 270:
            return 0.0, -1.0, 1.0, 0.0, self.x0, self.y1
        return 1.0, 0.0, 0.0, 1.0, self.x0, self.y0


def place_box(
    frame: Frame,
    *,
    width_mm: float,
    height_mm: float,
    position: str | None = None,
    box: list[float] | None = None,
    anchor: tuple[float, float, float, float] | None = None,
    anchor_place: str | None = None,
    margin_mm: float = 15.0,
    gap_mm: float = 2.0,
) -> tuple[float, float, float, float]:
    """Where a box goes, as visible (u, v, w, h) in points.

    `box` [x, y, width, height] in mm wins; then a found anchor text (the box is centred on it, above it,
    below it or beside it); then a named position with a margin from the page edge.
    """
    if box is not None:
        if len(box) != 4:
            raise PdfToolError("box needs four numbers in millimetres: [x, y, width, height] from the top-left corner")
        x, y, w, h = (float(v) * MM for v in box)
        if w <= 0 or h <= 0:
            raise PdfToolError("box width and height must be greater than 0")
        return x, y, w, h

    w, h = width_mm * MM, height_mm * MM
    if anchor is not None:
        au, av, aw, ah = anchor
        gap = gap_mm * MM
        place = (anchor_place or "above").lower()
        if place not in ANCHOR_PLACES:
            raise PdfToolError(f"anchor_place must be one of {', '.join(ANCHOR_PLACES)}")
        if place == "above":
            return au, av - gap - h, w, h
        if place == "below":
            return au, av + ah + gap, w, h
        if place == "left":
            return au - gap - w, av + ah / 2 - h / 2, w, h
        if place == "right":
            return au + aw + gap, av + ah / 2 - h / 2, w, h
        return au + aw / 2 - w / 2, av + ah / 2 - h / 2, w, h

    name = (position or "bottom-right").lower()
    if name not in POSITIONS:
        raise PdfToolError(f"position must be one of {', '.join(POSITIONS)}")
    margin = margin_mm * MM
    vertical, _, horizontal = name.partition("-") if name != "center" else ("center", "", "center")
    if name in ("center-left", "center-right"):
        vertical, horizontal = "center", name.split("-")[1]
    if vertical == "top":
        v = margin
    elif vertical == "bottom":
        v = frame.height - margin - h
    else:
        v = (frame.height - h) / 2
    if horizontal == "left":
        u = margin
    elif horizontal == "right":
        u = frame.width - margin - w
    else:
        u = (frame.width - w) / 2
    return u, v, w, h


_FONT_CANDIDATES = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/TTF/DejaVuSans.ttf",
)
_font_name: str | None = None


def overlay_font() -> str:
    """A reportlab font name that draws more than Latin-1 when DejaVu Sans is installed, else Helvetica."""
    global _font_name
    if _font_name is None:
        _font_name = "Helvetica"
        path = os.environ.get("PDF_MCP_FONT") or next((p for p in _FONT_CANDIDATES if os.path.exists(p)), None)
        if path:
            from reportlab.pdfbase import pdfmetrics
            from reportlab.pdfbase.ttfonts import TTFont

            pdfmetrics.registerFont(TTFont("OverlaySans", path))
            _font_name = "OverlaySans"
    return _font_name


def parse_color(value: str | None, default: tuple[float, float, float]) -> tuple[float, float, float]:
    """'#c00000', 'c00000', 'red', 'gray' ... -> an RGB triple of 0..1."""
    if not value:
        return default
    named = {
        "black": "000000", "white": "ffffff", "red": "c00000", "green": "1a7f37", "blue": "1f4e9e",
        "gray": "808080", "grey": "808080", "orange": "d9822b",
    }
    text = named.get(value.strip().lower(), value.strip().lstrip("#"))
    if not re.fullmatch(r"[0-9a-fA-F]{6}", text):
        raise PdfToolError(f"'{value}' is not a colour: use a name (red, gray, blue ...) or #rrggbb")
    return tuple(int(text[i:i + 2], 16) / 255 for i in (0, 2, 4))  # type: ignore[return-value]
