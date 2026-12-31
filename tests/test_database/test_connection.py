import contextlib
import os
import sqlite3
from datetime import date, timedelta

import pytest

import database.connection
from database.connection import move_db, snapshot_db


@pytest.fixture
def db_file(tmp_path, monkeypatch):
    """A small database of its own, so backups land in a folder the test can list."""
    path = tmp_path / "xbox.db"
    with contextlib.closing(sqlite3.connect(path)) as conn:
        conn.execute("CREATE TABLE games (name TEXT)")
        conn.execute("INSERT INTO games VALUES ('Backup Me')")
        conn.commit()
    monkeypatch.setattr(database.connection, "DB_PATH", path)
    return path


def _backup(db_file, days_ago: int = 0):
    return db_file.with_name(f"xbox.db.{date.today() - timedelta(days=days_ago)}.bak")


def _games_in(path) -> list[str]:
    with contextlib.closing(sqlite3.connect(path)) as conn:
        return [r[0] for r in conn.execute("SELECT name FROM games")]


@pytest.mark.asyncio
async def test_snapshot_db_writes_consistent_copy(db_file):
    """snapshot_db() should produce a standalone .bak file containing committed data,
    rows that are still only in the WAL included."""
    with contextlib.closing(sqlite3.connect(db_file)) as live:
        live.execute("PRAGMA journal_mode=WAL")
        live.execute("INSERT INTO games VALUES ('In the WAL')")
        live.commit()
        assert await snapshot_db() == _backup(db_file)
    assert _games_in(_backup(db_file)) == ["Backup Me", "In the WAL"]
    assert {p.name for p in db_file.parent.iterdir()} == {"xbox.db", _backup(db_file).name}


@pytest.mark.asyncio
async def test_snapshot_db_replaces_the_same_days_backup(db_file):
    """Today's earlier .bak, and a temporary file a killed run left, must not make VACUUM INTO fail."""
    _backup(db_file).write_text("stale junk, not a database")
    db_file.with_name("xbox.db.tmp.bak").write_text("half a backup")
    assert await snapshot_db() == _backup(db_file)
    assert _games_in(_backup(db_file)) == ["Backup Me"]
    assert not db_file.with_name("xbox.db.tmp.bak").exists()


@pytest.mark.asyncio
async def test_failed_snapshot_keeps_the_earlier_backups(db_file):
    for days_ago in (0, 1, 9):
        _backup(db_file, days_ago).write_text("good")
    db_file.write_text("not a database, so VACUUM fails" * 100)
    assert await snapshot_db() is None
    assert all(_backup(db_file, days_ago).read_text() == "good" for days_ago in (0, 1, 9))
    assert not db_file.with_name("xbox.db.tmp.bak").exists()


@pytest.mark.asyncio
async def test_snapshot_db_keeps_seven_days_and_touches_nothing_else(db_file):
    for days_ago in range(1, 10):
        _backup(db_file, days_ago).write_text("old")
    others = ["xbox.db.bak", "xbox.db.2020-01-01.bak.txt", "xbox.db.before-move.bak", "other.db.2020-01-01.bak"]
    for name in others:
        db_file.with_name(name).write_text("not ours")
    await snapshot_db()
    kept = {_backup(db_file, days_ago).name for days_ago in range(7)}
    assert {p.name for p in db_file.parent.iterdir()} == {"xbox.db", *kept, *others}


@pytest.mark.asyncio
async def test_snapshot_db_keeps_old_backups_after_a_long_gap(db_file):
    for days_ago in range(60, 66):
        _backup(db_file, days_ago).write_text("old")
    await snapshot_db()
    assert all(_backup(db_file, days_ago).exists() for days_ago in [0, *range(60, 66)])


@pytest.mark.asyncio
async def test_read_pool_is_read_only_and_sees_committed_writes():
    """Read-pool connections are distinct from the writer, reject writes, and
    observe data as soon as the writer commits (WAL snapshot isolation)."""
    from database.connection import get_connection, get_read_connection

    write_conn = await get_connection()
    read_conn = await get_read_connection()
    assert read_conn is not write_conn

    # PRAGMA query_only=ON: any write through a reader must fail.
    with pytest.raises(sqlite3.OperationalError):
        await read_conn.execute("INSERT INTO settings (key, value) VALUES ('ro_probe', 'x')")

    await write_conn.execute("INSERT INTO settings (key, value) VALUES ('rp_key', 'rp_value')")
    await write_conn.commit()
    cursor = await read_conn.execute("SELECT value FROM settings WHERE key = 'rp_key'")
    row = await cursor.fetchone()
    assert row is not None
    assert row["value"] == "rp_value"


@pytest.fixture
def in_project(tmp_path, monkeypatch):
    """A database where it used to be, with a change that waits in its -wal, and the place it goes to."""
    old, home = tmp_path / "project/data/xbox.db", tmp_path / "local/xbox-dashboard/xbox.db"
    old.parent.mkdir(parents=True)
    for name, value in (("_IN_PROJECT", old), ("_HOME", home), ("DB_PATH", home)):
        monkeypatch.setattr(database.connection, name, value)
    writer = sqlite3.connect(old)
    writer.execute("PRAGMA journal_mode=WAL")
    writer.execute("CREATE TABLE games (name TEXT)")
    writer.execute("INSERT INTO games VALUES ('In the WAL')")
    writer.commit()
    yield old, home, writer
    writer.close()


async def test_the_database_moves_out_of_the_project_once(in_project):
    old, home, writer = in_project
    writer.close()
    move_db()
    assert _games_in(home) == ["In the WAL"] and home == database.connection.DB_PATH
    assert _games_in(old.with_name("xbox.db.before-move.bak")) == ["In the WAL"]
    assert not old.exists() and not home.with_name("xbox.db.tmp").exists()
    # A file that turns up there again (OneDrive brings old ones back) is not taken for the database.
    old.write_text("an old one")
    move_db()
    assert _games_in(home) == ["In the WAL"] and old.read_text() == "an old one"
    # The backups stay in the project's folder.
    assert not database.connection.has_backup_of_today()
    backup = await snapshot_db()
    assert backup and backup.parent == old.parent
    assert database.connection.has_backup_of_today()


@pytest.mark.skipif(os.name != "nt", reason="only Windows keeps an open file where it is")
def test_a_database_somebody_has_open_stays_where_it_is(in_project):
    old, home, writer = in_project
    move_db()
    assert old == database.connection.DB_PATH and not home.exists() and not home.with_name("xbox.db.tmp").exists()
    writer.execute("INSERT INTO games VALUES ('Later')")
    writer.commit()
    assert _games_in(old) == ["In the WAL", "Later"]


def test_a_damaged_database_is_not_moved(in_project):
    old, home, writer = in_project
    writer.close()
    junk = b"not a database" * 500
    old.write_bytes(junk)
    move_db()
    assert old.read_bytes() == junk and not home.exists() and old == database.connection.DB_PATH


async def test_the_backup_of_the_day_is_made_once(db_file):
    from scheduler import scheduled_backup

    await scheduled_backup()
    first = _backup(db_file).stat().st_mtime_ns
    await scheduled_backup()
    assert _backup(db_file).stat().st_mtime_ns == first
