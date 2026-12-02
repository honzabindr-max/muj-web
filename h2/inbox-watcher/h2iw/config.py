"""Static configuration and env loading for the H2 Inbox Watcher.

Secrets come only from the process environment (systemd EnvironmentFile on
the VPS). Nothing here ever logs or prints a secret value.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from zoneinfo import ZoneInfo

# Planning OS v0.30 §10a.1: every time is written as local Europe/Prague time
# with an explicit timeZone (never a bare UTC offset that goes stale at DST).
TZ_NAME = "Europe/Prague"
TZ = ZoneInfo(TZ_NAME)

# Planning OS v0.3 targets (verified live 2026-09-23 via Todoist + Calendar MCP).
H2_PROJECT_ID = "6hc925WcvFQ34pp6"
# COMMAND items are handed to the Planner (chat with Claude) through this project.
COMMANDS_PROJECT_NAME = "H2 · Příkazy"
PRIMARY_CALENDAR_ID = "honza.bindr@gmail.com"
INFO_CALENDAR_NAME = "H2 · Info"

# Planning OS v0.4 §2: calendar = time map of life. What Honzík DOES in that
# time decides the calendar. name None = primary calendar (Hlavní / Povinnosti).
# life -> (colour prefix for Telegram, calendar name, display name)
LIFE_CALENDARS = {
    "povinnost": ("🔴", None, "Hlavní"),
    "fokus": ("🟣", "H2 · Fokus", "H2 · Fokus"),
    "regenerace": ("🌿", "H2 · Regenerace", "H2 · Regenerace"),
    "lide": ("🩷", "H2 · Lidé", "H2 · Lidé"),
    "domov": ("🟤", "H2 · Domov", "H2 · Domov"),
    "zazitky": ("🟡", "H2 · Zážitky", "H2 · Zážitky"),
}
INFO_COLOUR = "⚪"
# Todoist labels for life on tasks (same names as `life`, no diacritics).
# "top" (⭐ 1–3 of the day, formerly "focus") is chosen by the Planner, never here.
NEVER_ASSIGNED_LABELS = ("top", "focus")
TASK_DURATIONS_MIN = (15, 30, 60, 120)
LIVES = list(LIFE_CALENDARS)
TELEGRAM_CHAT_ID = 6034875251

MODEL = "claude-haiku-4-5"
# Anthropic first-party pricing for Claude Haiku 4.5, USD per million tokens.
PRICE_INPUT_PER_MTOK = 1.00
PRICE_OUTPUT_PER_MTOK = 5.00
# Prompt caching multipliers on the input price (5-minute TTL) and batch discount.
CACHE_WRITE_MULT = 1.25
CACHE_READ_MULT = 0.10
BATCH_DISCOUNT = 0.50


def cost_usd(in_tok: int, out_tok: int, cache_write: int = 0, cache_read: int = 0,
             batch: bool = False) -> float:
    """Real cost from API usage. `in_tok` is the uncached input (usage.input_tokens)."""
    usd = (in_tok * PRICE_INPUT_PER_MTOK
           + cache_write * PRICE_INPUT_PER_MTOK * CACHE_WRITE_MULT
           + cache_read * PRICE_INPUT_PER_MTOK * CACHE_READ_MULT
           + out_tok * PRICE_OUTPUT_PER_MTOK) / 1_000_000
    return usd * (BATCH_DISCOUNT if batch else 1.0)

DAILY_LLM_CALL_CAP = 200
MONTHLY_USD_CAP = 3.00
MAX_CLASSIFY_ATTEMPTS = 3
RAW_TEXT_RETENTION_DAYS = 30
FAILURE_ALERT_THRESHOLD = 5
# A write that keeps failing (plan limits, malformed field) must not retry
# every minute forever, and must not look like the watcher itself is down.
APPLY_QUARANTINE_ATTEMPTS = 3
QUARANTINE_LABEL = "k-triazi"

EVENT_DEFAULT_MINUTES = 60
BLOCK_DEFAULT_MINUTES = 60
EVENT_REMINDER_MINUTES = 60  # povinnost only
LIFE_REMINDER_MINUTES = 15   # every other life calendar

# Planning OS v0.11 §1/§3/§4: the watcher never creates a celodenní ("date")
# calendar event. A day known but no exact time -> this placeholder window.
ALL_DAY_START_HOUR = 8
ALL_DAY_END_HOUR = 18

DEFAULT_DB_PATH = "/var/lib/h2-inbox-watcher/state.db"


class ConfigError(RuntimeError):
    pass


@dataclass(frozen=True)
class Secrets:
    todoist_token: str
    anthropic_key: str
    google_client_id: str
    google_client_secret: str
    google_refresh_token: str
    telegram_token: str


REQUIRED_ENV = (
    "TODOIST_API_TOKEN",
    "ANTHROPIC_API_KEY",
    "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET",
    "GOOGLE_REFRESH_TOKEN",
    "H2_TELEGRAM_BOT_TOKEN",
)


def load_secrets(env: dict[str, str] | None = None) -> Secrets:
    env = os.environ if env is None else env
    missing = [k for k in REQUIRED_ENV if not env.get(k)]
    if missing:
        # Names only, never values.
        raise ConfigError(f"missing env: {', '.join(missing)}")
    return Secrets(
        todoist_token=env["TODOIST_API_TOKEN"],
        anthropic_key=env["ANTHROPIC_API_KEY"],
        google_client_id=env["GOOGLE_CLIENT_ID"],
        google_client_secret=env["GOOGLE_CLIENT_SECRET"],
        google_refresh_token=env["GOOGLE_REFRESH_TOKEN"],
        telegram_token=env["H2_TELEGRAM_BOT_TOKEN"],
    )


def db_path() -> str:
    return os.environ.get("H2IW_DB", DEFAULT_DB_PATH)
