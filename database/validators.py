"""SQL helpers for data validation in queries.

Centralises repeated WHERE-clause fragments so the rules for what counts as
a "valid" value are defined once and applied consistently everywhere.
"""

from config import RARITY_STEPS


def valid_ts_sql(alias: str = "") -> str:
    """Return a SQL fragment that filters out null/invalid achievement timestamps.

    Xbox returns the year 0001 for locked or unset achievements, and 1753 for some of Xbox 360 games
    (sync/achievements.py stores neither). Its first achievements are from 2005.
    Every query that filters on real unlock times must include this fragment.

    Args:
        alias: Optional table alias prefix (e.g. 'a' → 'a.time_unlocked ...').

    Example::

        WHERE progress_state = 'Achieved'
          AND {valid_ts_sql('a')}
    """
    col = f"{alias}.time_unlocked" if alias else "time_unlocked"
    return f"{col} >= '2005'"


def rarity_step_sql(alias: str = "") -> str:
    """Which of config.RARITY_STEPS an achievement is in."""
    pct = f"COALESCE(NULLIF({alias + '.' if alias else ''}rarity_percentage, 0), 100)"
    return "CASE " + " ".join(f"WHEN {pct} < {below} THEN '{name}'" for name, below, _ in RARITY_STEPS) + " END"
