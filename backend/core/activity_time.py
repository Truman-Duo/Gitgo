"""Comparisons for recorded History and Trace timestamps, preserving the original text."""
from datetime import datetime, timezone


def activity_instant(value: str | datetime) -> datetime | None:
    # Legacy History stored the writer's local wall clock. Resolve the
    # machine's offset for that date, never the offset at the time of reading.
    try:
        stamp = value if isinstance(value, datetime) else datetime.fromisoformat(value)
        return stamp.astimezone(timezone.utc)
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def activity_time_key(value: str) -> str:
    """SQLite and Python must agree at cursor boundaries, including microseconds."""
    instant = activity_instant(value)
    return instant.isoformat(timespec="microseconds") if instant is not None else ""
