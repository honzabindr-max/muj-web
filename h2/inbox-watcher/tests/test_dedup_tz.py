"""Planning OS v0.30 §10a body 1-2: duplicate check before EVENT/BLOCK insert
and explicit Europe/Prague time zone incl. the spring-forward gap."""

from __future__ import annotations

import copy
from datetime import datetime, timedelta

import httpx
import pytest
from conftest import NOW

from h2iw import config, dedup
from h2iw.gcal import GCalClient, GCalError, event_id_for
from h2iw.validate import Invalid, Valid, validate

PRIMARY = config.PRIMARY_CALENDAR_ID
TZ = config.TZ


def _p(y, mo, d, h, mi=0):
    return datetime(y, mo, d, h, mi, tzinfo=TZ)


def _mock(**over) -> dict:
    base = {"type": "EVENT", "title": "Zubař", "context": None, "area": "zdravi",
            "due_date": None, "due_time": None, "deadline_date": None,
            "start": "2026-09-28T14:30", "end": None, "all_day_date": None,
            "all_day_end_date": None, "reason": "test", "note_subtype": None,
            "multiple_items": False, "life": "povinnost", "duration_min": None}
    base.update(over)
    return base


def _dictate(env, tid, text, mock):
    env.clf.by_text[text] = mock
    env.todoist.add(tid, text)
    return env.runner.run_once(NOW)


def _comments(env, tid):
    return [c[2] for c in env.todoist.calls if c[0] == "comment" and c[1] == tid]


def _assert_held_as_duplicate(env, tid, link):
    assert env.gcal.events == {}, "no new event may be created"
    assert _comments(env, tid) == [f"❓ možná duplicita: {link}"]
    task = env.todoist.tasks[tid]
    assert task["project_id"] == "inbox-1", "stays in the Inbox for the Planner"
    # nothing else written for the item: no rename, no close, no move
    assert [c[0] for c in env.todoist.calls if c[1] == tid] == ["comment"]
    assert env.store.get(tid)["status"] == "UNKNOWN_MARKED"


# --- 1) duplicate dictation: same name ±1 day ------------------------------

def test_same_name_next_day_is_not_created(env):
    seeded = env.gcal.seed(PRIMARY, "🩺 Zubař", _p(2026, 9, 29, 9), _p(2026, 9, 29, 10))
    r = _dictate(env, "d1", "zubař v pondělí ve 14:30", _mock())
    _assert_held_as_duplicate(env, "d1", seeded["htmlLink"])
    assert "možná duplicita" in r.lines[0]


def test_same_name_compared_without_emoji_and_case(env):
    seeded = env.gcal.seed(PRIMARY, "ZUBAŘ ✅🦷", _p(2026, 9, 27, 18), _p(2026, 9, 27, 19))
    _dictate(env, "d2", "zubař v pondělí ve 14:30", _mock())
    _assert_held_as_duplicate(env, "d2", seeded["htmlLink"])


def test_same_name_on_a_celodenni_event_counts_too(env):
    seeded = env.gcal.seed(PRIMARY, "Zubař", "2026-09-28", "2026-09-29")
    _dictate(env, "d3", "zubař v pondělí ve 14:30", _mock())
    _assert_held_as_duplicate(env, "d3", seeded["htmlLink"])


def test_same_name_late_on_the_next_day_is_still_in_the_window(env):
    seeded = env.gcal.seed(PRIMARY, "Zubař", _p(2026, 9, 29, 22), _p(2026, 9, 29, 23))
    _dictate(env, "d7", "zubař v pondělí ve 14:30", _mock())
    _assert_held_as_duplicate(env, "d7", seeded["htmlLink"])


def test_same_name_two_days_away_is_created(env):
    env.gcal.seed(PRIMARY, "🩺 Zubař", _p(2026, 9, 30, 15), _p(2026, 9, 30, 16))
    _dictate(env, "d4", "zubař v pondělí ve 14:30", _mock())
    assert len(env.gcal.events) == 1
    assert not any("duplicita" in c for c in _comments(env, "d4"))


def test_same_name_in_another_calendar_is_created(env):
    env.gcal.seed("cal-lide", "Zubař", _p(2026, 9, 28, 14, 30), _p(2026, 9, 28, 15, 30))
    _dictate(env, "d5", "zubař v pondělí ve 14:30", _mock())
    assert len(env.gcal.events) == 1


def test_search_reads_the_target_calendar_in_a_plus_minus_one_day_window(env):
    _dictate(env, "d6", "zubař v pondělí ve 14:30", _mock())
    (cal, t_min, t_max), = env.gcal.list_calls
    assert cal == PRIMARY
    assert t_min == _p(2026, 9, 27, 0)  # whole Prague days: 27. 9. 0:00 ..
    assert t_max == _p(2026, 9, 30, 0)  # .. end of 29. 9.


# --- 1) overlap >= 50 % of the same activity ---------------------------------

BLOCK_TEXT = "v sobotu 10 až 12 dělám na H2"
BLOCK = {"type": "BLOCK", "title": "Práce na H2", "area": "projekty", "life": "fokus",
         "due_date": "2026-09-26", "start": "2026-09-26T10:00", "end": "2026-09-26T12:00"}


def test_block_overlapping_75_percent_same_activity_is_not_created(env):
    seeded = env.gcal.seed("cal-fokus", "🚀 H2 — dopsat spec",
                           _p(2026, 9, 26, 10, 30), _p(2026, 9, 26, 12, 30))
    _dictate(env, "b1", BLOCK_TEXT, _mock(**BLOCK))
    _assert_held_as_duplicate(env, "b1", seeded["htmlLink"])


def test_overlap_exactly_50_percent_shared_word_is_a_duplicate(env):
    seeded = env.gcal.seed("cal-fokus", "Práce — rešerše",
                           _p(2026, 9, 26, 11), _p(2026, 9, 26, 13))
    _dictate(env, "b2", BLOCK_TEXT, _mock(**BLOCK))
    _assert_held_as_duplicate(env, "b2", seeded["htmlLink"])


def test_overlap_below_50_percent_is_created(env):
    env.gcal.seed("cal-fokus", "🚀 H2 — dopsat spec", _p(2026, 9, 26, 11, 30), _p(2026, 9, 26, 13, 30))
    _dictate(env, "b3", BLOCK_TEXT, _mock(**BLOCK))
    assert len(env.gcal.events) == 1
    assert env.todoist.tasks["b3"]["project_id"] == config.H2_PROJECT_ID


def test_full_overlap_of_a_different_activity_is_created(env):
    env.gcal.seed("cal-fokus", "📞 Telefonáty", _p(2026, 9, 26, 10), _p(2026, 9, 26, 12))
    _dictate(env, "b4", BLOCK_TEXT, _mock(**BLOCK))
    assert len(env.gcal.events) == 1


def test_event_overlap_with_placeholder_of_same_thing(env):
    """A '⏳ … — čas ❓' 8-18 placeholder exists; the exact time is dictated."""
    seeded = env.gcal.seed(PRIMARY, "⏳ 🩺 Kontrola na chirurgii — čas ❓",
                           _p(2026, 9, 29, 8), _p(2026, 9, 29, 18))
    _dictate(env, "e1", "kontrola chirurgie v úterý v 10",
             _mock(title="Kontrola chirurgie", start="2026-09-29T10:00"))
    _assert_held_as_duplicate(env, "e1", seeded["htmlLink"])


# --- robustness ------------------------------------------------------------

def test_crash_resume_does_not_flag_its_own_insert(env):
    """gcal insert succeeded, process died before the step was recorded."""
    text = "zubař v pondělí ve 14:30"
    env.clf.by_text[text] = _mock()
    env.todoist.add("r1", text)
    own = {"id": event_id_for("r1", "EVENT"), "summary": "🩺 Zubař",
           "start": {"dateTime": _p(2026, 9, 28, 14, 30).isoformat()},
           "end": {"dateTime": _p(2026, 9, 28, 15, 30).isoformat()}}
    env.gcal.events[(PRIMARY, own["id"])] = own
    env.runner.run_once(NOW)
    assert not any("duplicita" in c for c in _comments(env, "r1"))
    assert env.store.get("r1")["status"] == "APPLIED"


def test_unreadable_calendar_creates_nothing(env):
    def boom(*a):
        raise GCalError("events.list -> 503")
    env.gcal.list_events = boom
    _dictate(env, "f1", "zubař v pondělí ve 14:30", _mock())
    assert env.gcal.events == {}
    assert env.todoist.tasks["f1"]["project_id"] == "inbox-1"
    assert env.store.get("f1")["status"] == "CLASSIFIED"  # retried next run


def test_duplicate_check_never_modifies_existing_events(env):
    env.gcal.seed(PRIMARY, "Zubař", _p(2026, 9, 28, 14), _p(2026, 9, 28, 15))
    before = copy.deepcopy(env.gcal.existing)
    _dictate(env, "m1", "zubař v pondělí ve 14:30", _mock())
    assert env.gcal.existing == before


# --- 2) explicit Europe/Prague; non-existent time -----------------------------

def _body_for(env, tid):
    (_, eid), ev = next(iter(env.gcal.events.items()))
    assert eid == event_id_for(tid, "EVENT")
    return ev


def test_winter_event_written_with_explicit_zone(env):
    _dictate(env, "w1", "zubař 15. 1. 2027 ve 14:00",
             _mock(start="2027-01-15T14:00"))
    ev = _body_for(env, "w1")
    assert ev["start"] == {"dateTime": "2027-01-15T14:00:00+01:00", "timeZone": "Europe/Prague"}
    assert ev["end"] == {"dateTime": "2027-01-15T15:00:00+01:00", "timeZone": "Europe/Prague"}


def test_summer_event_written_with_explicit_zone(env):
    _dictate(env, "s1", "zubař 15. 7. 2027 ve 14:00",
             _mock(start="2027-07-15T14:00"))
    ev = _body_for(env, "s1")
    assert ev["start"] == {"dateTime": "2027-07-15T14:00:00+02:00", "timeZone": "Europe/Prague"}
    assert ev["end"] == {"dateTime": "2027-07-15T15:00:00+02:00", "timeZone": "Europe/Prague"}


def test_event_at_230_on_spring_forward_day_is_not_created(env):
    _dictate(env, "g1", "rehabilitace 28. 3. 2027 ve 2:30",
             _mock(title="Rehabilitace", start="2027-03-28T02:30"))
    assert env.gcal.events == {}
    assert env.gcal.list_calls == []
    (comment,) = _comments(env, "g1")
    assert comment.startswith("❓ čas 2:30 v ne 28. 3. neexistuje")
    assert comment.endswith("?")
    assert env.todoist.tasks["g1"]["project_id"] == "inbox-1"


def test_spring_forward_gap_rejected_for_every_kind_of_time():
    now = NOW
    gap_end = validate(_mock(start="2027-03-28T01:30", end="2027-03-28T02:15"), now)
    assert isinstance(gap_end, Invalid) and "2:15" in gap_end.reason
    task = validate(_mock(type="TASK", start=None, due_date="2027-03-28", due_time="02:30",
                          life="fokus"), now)
    assert isinstance(task, Invalid) and "neexistuje" in task.reason
    # 3:00 exists (first minute after the gap), so does the doubled October hour
    assert isinstance(validate(_mock(start="2027-03-28T03:00"), now), Valid)
    assert isinstance(validate(_mock(start="2026-10-25T02:30"), now), Valid)


def test_block_task_due_converted_with_dst_offset(env):
    _dictate(env, "bt1", "v pátek 16. 7. 2027 10 až 12 dělám na H2",
             _mock(**dict(BLOCK, due_date="2027-07-16", start="2027-07-16T10:00",
                          end="2027-07-16T12:00")))
    assert env.todoist.tasks["bt1"]["due_datetime"] == "2027-07-16T08:00:00Z"
    (_, _), ev = next(iter(env.gcal.events.items()))
    assert ev["start"]["timeZone"] == "Europe/Prague"


# --- pure helpers ----------------------------------------------------------

def test_normalize_title():
    assert dedup.normalize_title("🩺 Zubař") == "zubař"
    assert dedup.normalize_title("⏳ ZUBAŘ — čas ❓") == "zubař — čas"
    assert dedup.normalize_title("👨‍👩‍👧‍👦  Mám   kluky ") == "mám kluky"
    assert dedup.normalize_title("❤️ Večer s Markétkou") == "večer s markétkou"


def test_overlap_is_real_time_across_dst():
    # 25. 10. 2026: 0:00-4:00 local lasts 5 real hours (2:00-3:00 happens twice)
    a = dedup.Interval(_p(2026, 10, 25, 0), _p(2026, 10, 25, 4))
    b = dedup.Interval(_p(2026, 10, 25, 1), _p(2026, 10, 25, 4))
    assert dedup.overlap_ratio(a, b) == 1.0
    c = dedup.Interval(_p(2026, 10, 25, 3), _p(2026, 10, 25, 6))
    assert dedup.overlap_ratio(a, c) == pytest.approx(1 / 3)


def test_multi_day_placeholder_intervals_stay_local_8_to_18_across_dst():
    body = {"start": {"dateTime": "2026-10-24T08:00:00+02:00"},
            "end": {"dateTime": "2026-10-24T18:00:00+02:00"},
            "recurrence": ["RRULE:FREQ=DAILY;COUNT=3"]}
    ivs = dedup.new_intervals(body)
    assert [i.start.isoformat() for i in ivs] == [
        "2026-10-24T08:00:00+02:00", "2026-10-25T08:00:00+01:00", "2026-10-26T08:00:00+01:00"]


def test_gcal_list_events_is_read_only_paginated_and_expands_series():
    seen = []

    def handler(req: httpx.Request):
        if req.url.path.endswith("/token"):
            return httpx.Response(200, json={"access_token": "a"})
        seen.append(req)
        assert req.method == "GET"
        if "pageToken" not in req.url.params:
            return httpx.Response(200, json={"items": [{"id": "x"}, {"id": "c", "status": "cancelled"}],
                                             "nextPageToken": "p2"})
        return httpx.Response(200, json={"items": [{"id": "y"}]})

    g = GCalClient("i", "s", "r", http=httpx.Client(transport=httpx.MockTransport(handler)))
    out = g.list_events("cal", _p(2026, 9, 27, 14), _p(2026, 9, 29, 15) + timedelta(0))
    assert [e["id"] for e in out] == ["x", "y"]
    p = seen[0].url.params
    assert p["singleEvents"] == "true" and p["timeMin"] == "2026-09-27T12:00:00+00:00"

    def broken(req):
        if req.url.path.endswith("/token"):
            return httpx.Response(200, json={"access_token": "a"})
        return httpx.Response(200, json={"unexpected": True})

    g2 = GCalClient("i", "s", "r", http=httpx.Client(transport=httpx.MockTransport(broken)))
    with pytest.raises(GCalError):
        g2.list_events("cal", _p(2026, 9, 27, 14), _p(2026, 9, 29, 15))
