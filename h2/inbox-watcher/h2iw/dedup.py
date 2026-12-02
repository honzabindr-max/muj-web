"""Duplicate check before a calendar insert (Planning OS v0.30 §10a.2).

Before creating an event the watcher reads the SAME target calendar in a
window of ±1 day around the new event. It does not create a new one when an
existing event there has

  * the same name -- compared without emoji, case-insensitive, or
  * a time overlap of >= 50 % with the new event and is the same activity.

"Same activity" = same calendar (the calendar is the kind of time, §3) AND the
names share an activity marker: the same leading emoji, or at least one
significant word (>= 4 letters, compared without diacritics). Overlap is
measured against the shorter of the two events, in real (UTC) time.

The watcher only creates (§1): a hit is never "fixed" here. The caller leaves
the item in the Inbox with "❓ možná duplicita: <link>" for the Planner.
Pure functions only -- no I/O, so every rule is unit-tested offline.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone

from . import config

WINDOW = timedelta(days=1)
MIN_OVERLAP = 0.5
MIN_WORD_LEN = 4

# Emoji building blocks that are not category So/Sk: variation selectors,
# zero-width joiner, combining keycap.
_EMOJI_EXTRA = {"︎", "️", "‍", "⃣"}
_WORD_RE = re.compile(r"\w+")


@dataclass(frozen=True)
class Interval:
    start: datetime  # tz-aware
    end: datetime

    def utc(self) -> tuple[datetime, datetime]:
        # Same-tzinfo aware datetimes subtract as wall clock in Python; UTC
        # makes every duration real across a DST change.
        return self.start.astimezone(timezone.utc), self.end.astimezone(timezone.utc)


@dataclass(frozen=True)
class Duplicate:
    event_id: str
    link: str
    why: str  # "název" | "překryv N %"


def _is_emoji_char(ch: str) -> bool:
    return ch in _EMOJI_EXTRA or unicodedata.category(ch) in ("So", "Sk", "Cs", "Co")


def normalize_title(title: str) -> str:
    """Name without emoji (and other pictographs like ❓ ⏳), case-folded,
    whitespace collapsed, surrounding punctuation dropped."""
    text = unicodedata.normalize("NFC", title or "")
    text = "".join(ch for ch in text if not _is_emoji_char(ch))
    text = " ".join(text.split()).casefold()
    return text.strip(" -–—·:,.;")


def _leading_emoji(title: str) -> str | None:
    t = (title or "").lstrip()
    if not t or not _is_emoji_char(t[0]):
        return None
    out = []
    for ch in t:
        if _is_emoji_char(ch):
            out.append(ch)
        else:
            break
    marker = "".join(c for c in out if c not in ("︎", "️"))
    # Status pictographs mark state, not activity (⏳ placeholder, ❓ unknown).
    return None if marker in ("⏳", "❓", "") else marker


def _words(title: str) -> set[str]:
    plain = unicodedata.normalize("NFKD", normalize_title(title))
    plain = "".join(ch for ch in plain if not unicodedata.combining(ch))
    return {w for w in _WORD_RE.findall(plain) if len(w) >= MIN_WORD_LEN and not w.isdigit()}


def same_activity(a: str, b: str) -> bool:
    ea, eb = _leading_emoji(a), _leading_emoji(b)
    if ea and eb and ea == eb:
        return True
    return bool(_words(a) & _words(b))


def overlap_ratio(a: Interval, b: Interval) -> float:
    a0, a1 = a.utc()
    b0, b1 = b.utc()
    shorter = min(a1 - a0, b1 - b0)
    if shorter <= timedelta(0):
        return 0.0
    inter = min(a1, b1) - max(a0, b0)
    return max(inter, timedelta(0)) / shorter


def _window_days(intervals: list[Interval]) -> tuple[date, date]:
    """±1 day = whole Prague days: the day before the first occurrence through
    the day after the last one."""
    first = min(i.start for i in intervals).astimezone(config.TZ).date()
    last = max((i.end - timedelta(microseconds=1)) for i in intervals).astimezone(config.TZ).date()
    return first - WINDOW, max(first, last) + WINDOW


def search_window(intervals: list[Interval]) -> tuple[datetime, datetime]:
    lo, hi = _window_days(intervals)
    return (datetime.combine(lo, time(0), tzinfo=config.TZ),
            datetime.combine(hi + timedelta(days=1), time(0), tzinfo=config.TZ))


def _parse_dt(value: str) -> datetime:
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return dt if dt.tzinfo else dt.replace(tzinfo=config.TZ)


def existing_interval(event: dict) -> Interval | None:
    """Timed events only. A celodenní event has no time to overlap -- it is
    still compared by name."""
    s, e = event.get("start") or {}, event.get("end") or {}
    if "dateTime" in s and "dateTime" in e:
        return Interval(_parse_dt(s["dateTime"]), _parse_dt(e["dateTime"]))
    return None


def _event_days(event: dict) -> tuple[date, date] | None:
    """[first, last] Prague day an existing event touches."""
    iv = existing_interval(event)
    if iv is not None:
        last = (iv.end - timedelta(microseconds=1)).astimezone(config.TZ).date()
        return iv.start.astimezone(config.TZ).date(), max(last, iv.start.astimezone(config.TZ).date())
    s, e = event.get("start") or {}, event.get("end") or {}
    if "date" in s:
        first = date.fromisoformat(s["date"])
        end_excl = date.fromisoformat(e["date"]) if "date" in e else first + timedelta(days=1)
        return first, max(first, end_excl - timedelta(days=1))
    return None


def _within_window(event: dict, intervals: list[Interval]) -> bool:
    days = _event_days(event)
    if days is None:
        return False
    lo, hi = _window_days(intervals)
    return days[0] <= hi and days[1] >= lo


def find_duplicate(titles: list[str], intervals: list[Interval], existing: list[dict],
                   own_event_id: str) -> Duplicate | None:
    """titles: the new event's rendered summary and its plain title (either
    may match). intervals: the new event's occurrence(s). own_event_id: the
    deterministic id of the event this item would create -- a crash-resume
    must not flag its own earlier insert as a duplicate."""
    names = {normalize_title(t) for t in titles if normalize_title(t)}
    for ev in existing:
        if ev.get("id") == own_event_id or ev.get("status") == "cancelled":
            continue
        if not _within_window(ev, intervals):
            continue
        summary = ev.get("summary") or ""
        link = ev.get("htmlLink") or ev.get("id") or "?"
        if normalize_title(summary) in names:
            return Duplicate(ev.get("id") or "", link, "název")
        other = existing_interval(ev)
        if other is None or not any(same_activity(summary, t) for t in titles):
            continue
        best = max(overlap_ratio(other, mine) for mine in intervals)
        if best >= MIN_OVERLAP:
            return Duplicate(ev.get("id") or "", link, f"překryv {round(best * 100)} %")
    return None


def new_intervals(body: dict) -> list[Interval]:
    """The occurrence(s) an event body would create. The watcher only ever
    writes timed events (8:00-18:00 placeholders included); a multi-day
    placeholder is a daily series -> one interval per day."""
    start = _parse_dt(body["start"]["dateTime"])
    end = _parse_dt(body["end"]["dateTime"])
    count = 1
    for rule in body.get("recurrence") or []:
        m = re.search(r"COUNT=(\d+)", rule)
        if m:
            count = int(m.group(1))
    if count <= 1:
        return [Interval(start, end)]
    # Daily series of same-day placeholders: same wall-clock time every day,
    # Google keeps it local thanks to the explicit timeZone.
    ls, le = start.astimezone(config.TZ), end.astimezone(config.TZ)
    out = []
    for i in range(count):
        d = ls.date() + timedelta(days=i)
        out.append(Interval(datetime.combine(d, time(ls.hour, ls.minute), tzinfo=config.TZ),
                            datetime.combine(d, time(le.hour, le.minute), tzinfo=config.TZ)))
    return out
