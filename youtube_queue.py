"""Local durable job state for Bolt's YouTube queue; no credentials or media stored."""
import os
import sqlite3
import time
import threading
from collections import deque
from concurrent.futures import Future
from pathlib import Path

ACTIVE = ("queued", "running", "paused", "interrupted", "uploading")
TERMINAL = ("completed", "failed", "cancelled", "upload_interrupted")
STATES = ACTIVE + TERMINAL


class QueueFull(RuntimeError):
    pass


class YoutubeJobStore:
    def __init__(self, path, limit=64, history_limit=200):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.limit = limit
        self.history_limit = history_limit
        with self._connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS jobs (
                id TEXT PRIMARY KEY, url TEXT NOT NULL, quality TEXT NOT NULL,
                state TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL
            )""")

    def _connect(self):
        # Connection per transaction allows safe use from worker and request threads.
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        return _ClosingConnection(db)

    def add(self, job_id, url, quality):
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            count = db.execute("SELECT COUNT(*) FROM jobs WHERE state IN (?,?,?,?,?)", ACTIVE).fetchone()[0]
            if count >= self.limit:
                raise QueueFull("YouTube queue is full. Wait for an active job or cancel a queued job.")
            now = time.time()
            db.execute("INSERT INTO jobs VALUES (?,?,?,?,?,?)", (job_id, url, quality, "queued", now, now))

    def set_state(self, job_id, state):
        if state not in STATES:
            raise ValueError("Invalid job state")
        with self._connect() as db:
            result = db.execute("UPDATE jobs SET state=?, updated_at=? WHERE id=?", (state, time.time(), job_id))
            if result.rowcount != 1:
                raise KeyError("Unknown job")
            # Never discard active jobs, even if more than the retention limit.
            if state in TERMINAL:
                db.execute("""DELETE FROM jobs WHERE id IN (
                   SELECT id FROM jobs WHERE state IN (?,?,?,?)
                   ORDER BY updated_at DESC, id DESC LIMIT -1 OFFSET ?
                )""", TERMINAL + (self.history_limit,))

    def recover(self):
        """Restore interrupted pre-upload jobs; do not replay uncertain uploads."""
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            now = time.time()
            db.execute("UPDATE jobs SET state='upload_interrupted', updated_at=? WHERE state='uploading'", (now,))
            db.execute("UPDATE jobs SET state='interrupted', updated_at=? WHERE state IN ('queued','running','paused')", (now,))
            return [dict(row) for row in db.execute("SELECT * FROM jobs WHERE state='interrupted' ORDER BY created_at,id")]

    def public_snapshot(self):
        # Never expose source URLs in the public status endpoint.
        with self._connect() as db:
            return [dict(row) for row in db.execute(
                "SELECT id,quality,state,created_at,updated_at FROM jobs ORDER BY created_at DESC,id DESC LIMIT ?",
                (self.limit + self.history_limit,))]


class _ClosingConnection:
    def __init__(self, db):
        self.db = db

    def __enter__(self):
        return self.db.__enter__()

    def __exit__(self, *args):
        try:
            return self.db.__exit__(*args)
        finally:
            self.db.close()


def worker_limit(value=None):
    if value is None:
        value = os.environ.get("BOLT_YOUTUBE_CONCURRENCY", "2")
    try:
        return max(1, min(4, int(value)))
    except (ValueError, TypeError):
        return 2

class DownloadPool:
    """Bounded daemon worker pool; a paused job cannot prevent process exit."""
    def __init__(self, max_workers, max_pending=64):
        self._pending = deque()
        self._condition = threading.Condition()
        self.max_pending = max_pending
        for n in range(max_workers):
            threading.Thread(target=self._worker, name=f"bolt-youtube-{n}", daemon=True).start()

    def submit(self, fn):
        future = Future()
        with self._condition:
            self._pending = deque((f, task) for f, task in self._pending if not f.cancelled())
            if len(self._pending) >= self.max_pending:
                raise QueueFull("YouTube queue is full.")
            self._pending.append((future, fn))
            self._condition.notify()
        return future

    def _worker(self):
        while True:
            with self._condition:
                while not self._pending:
                    self._condition.wait()
                future, fn = self._pending.popleft()
            if not future.set_running_or_notify_cancel():
                continue
            try:
                result = fn()
            except BaseException as e:
                future.set_exception(e)
            else:
                future.set_result(result)
