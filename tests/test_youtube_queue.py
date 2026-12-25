import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import youtube_queue


class YoutubeQueueTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "state" / "queue.sqlite3"
        self.store = youtube_queue.YoutubeJobStore(self.path, limit=3, history_limit=2)
        self.url = "https://www.youtube.com/watch?v=abcdefghijk"

    def test_queue_capacity_and_states_persist(self):
        for n in range(3):
            self.store.add(str(n), self.url, "720p")
        with self.assertRaises(youtube_queue.QueueFull):
            self.store.add("over", self.url, "720p")
        self.store.set_state("0", "completed")
        self.store.add("3", self.url, "Audio Only")
        reopened = youtube_queue.YoutubeJobStore(self.path, limit=3)
        jobs = {j["id"]:j for j in reopened.public_snapshot()}
        self.assertEqual(jobs["0"]["state"], "completed")
        self.assertEqual(jobs["3"]["quality"], "Audio Only")
        self.assertNotIn("url",jobs["3"])

    def test_restore_does_not_duplicate_upload(self):
        for n in range(3):
            self.store.add(str(n), self.url, "720p")
        self.store.set_state("0", "running")
        self.store.set_state("1", "uploading")
        self.store.set_state("2", "paused")
        restored = youtube_queue.YoutubeJobStore(self.path).recover()
        self.assertEqual({j["id"] for j in restored}, {"0","2"})
        jobs = {j["id"]:j["state"] for j in self.store.public_snapshot()}
        self.assertEqual(jobs["1"], "upload_interrupted")
        self.assertEqual(jobs["0"], "interrupted")
        self.assertEqual(jobs["2"], "interrupted")

    def test_atomic_capacity_with_concurrent_submissions(self):
        def add(i):
            try:
                self.store.add(str(i), self.url, "480p")
                return True
            except youtube_queue.QueueFull:
                return False
        with ThreadPoolExecutor(max_workers=8) as pool:
            self.assertEqual(sum(pool.map(add,range(12))), 3)
        self.assertEqual(len(self.store.public_snapshot()),3)

    def test_terminal_retention_never_drops_active_rows(self):
        self.store.add("active", self.url, "720p")
        for i in range(5):
            self.store.add(str(i), self.url, "720p")
            self.store.set_state(str(i),"completed")
        ids = {job["id"] for job in self.store.public_snapshot()}
        self.assertIn("active",ids)
        self.assertEqual(len(ids),3)

    def test_daemon_pool_concurrency_and_cancel(self):
        pool = youtube_queue.DownloadPool(max_workers=2)
        started, running = threading.Event(), []
        release = threading.Event()
        lock = threading.Lock()
        def job(i):
            with lock:
                running.append(i)
                if len(running) == 2:
                    started.set()
            release.wait(3)
            return i
        futures = [pool.submit(lambda i=i: job(i)) for i in range(4)]
        try:
            self.assertTrue(started.wait(2))
            with lock:
                self.assertEqual(len(running),2)
            self.assertTrue(futures[3].cancel())
        finally:
            release.set()
        self.assertEqual([f.result(timeout=3) for f in futures[:3]], [0,1,2])
        self.assertTrue(futures[3].cancelled())
        self.assertNotIn(3,running)

    def test_worker_limit_bounded(self):
        self.assertEqual(youtube_queue.worker_limit("0"),1)
        self.assertEqual(youtube_queue.worker_limit("100"),4)
        self.assertEqual(youtube_queue.worker_limit("bad"),2)


if __name__ == "__main__":
    unittest.main()
