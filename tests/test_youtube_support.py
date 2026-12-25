import ast
import os
import tempfile
import threading
import youtube_queue
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import youtube_support as yt


def stream(height=None, vcodec="none", acodec="none", ext="mp4", **meta):
    return dict(height=height, vcodec=vcodec, acodec=acodec, ext=ext,
                url="https://example.invalid/fixture", **meta)


class YoutubeSupportTests(unittest.TestCase):
    def test_video_urls(self):
        for url in ("https://youtu.be/abcdefghijk?t=2", "https://www.youtube.com/watch?v=abcdefghijk&list=123",
                    "https://m.youtube.com/shorts/abcdefghijk", "https://youtube.com/live/abcdefghijk"):
            self.assertEqual(yt.normalize_youtube_url(url), "https://www.youtube.com/watch?v=abcdefghijk")
        for url in ("", None, "https://youtube.com.evil/watch?v=abcdefghijk", "http://127.0.0.1",
                    "https://youtube.com/playlist?list=abc", "https://other@youtube.com/watch?v=abcdefghijk",
                    "https://youtube.com:444/watch?v=abcdefghijk", "https://youtube.com:bad/watch?v=abcdefghijk",
                    "https://youtube.com/watch?v=abc\ndefghijk"):
            with self.assertRaises(ValueError):
                yt.normalize_youtube_url(url)

    def test_dynamic_formats_and_unknown_size(self):
        info = {"duration": 60, "formats": [
            stream(360, "avc1", "mp4a", filesize=1024 * 1024 * 10, format_id="22"),
            stream(720, "vp9", ext="webm", format_id="247"),
            stream(acodec="opus", ext="webm", format_id="251"),
            stream(1080, "avc1", filesize=1024 * 1024 * 20, format_id="999", has_drm=True),
            stream(480, "none", "none", ext="mhtml"),
        ]}
        self.assertEqual(yt.available_formats(info), [
            {"res": "360p", "size": "10.00 MB"},
            {"res": "720p", "size": "Unknown size"},
            {"res": "Audio Only", "size": "Unknown size"},
        ])
        self.assertEqual(yt.available_formats({"formats": [stream(360, "avc1")]}), [])

    def test_separate_video_audio_size(self):
        formats = [stream(1080, "avc1", filesize=20 * 1048576),
                   stream(acodec="mp4a", ext="m4a", filesize_approx=2 * 1048576)]
        self.assertEqual(yt.available_formats({"formats": formats}), [{"res": "1080p", "size": "~22.00 MB"}, {"res": "Audio Only", "size": "~2.00 MB"}])

    def test_selector_never_silently_chooses_different_height(self):
        selector = yt.format_selector("720p")
        self.assertEqual(selector.count("height=720"), 4)
        self.assertEqual(yt.validate_quality("Audio Only"), "Audio Only")
        self.assertEqual(yt.format_selector("Audio Only"), "ba[ext=m4a]/ba/b")
        for value in ("best", "720p]/best", "0p", "9999p", None):
            with self.assertRaises(ValueError):
                yt.format_selector(value)

    def test_final_media_after_merge(self):
        with tempfile.TemporaryDirectory() as tmp:
            final = Path(tmp) / "video.mkv"
            final.write_bytes(b"fixture")
            intermediate = Path(tmp) / "video.f137.mp4"
            intermediate.write_bytes(b"part")
            self.assertEqual(yt.final_media_file(tmp, {"requested_downloads":[{"filepath": str(final)}]}), str(final))
            self.assertEqual(yt.final_media_file(tmp, {}), str(final))
            audio = Path(tmp) / "output.m4a"
            audio.write_bytes(b"audio fixture")
            self.assertEqual(yt.final_media_file(tmp, {}, audio_only=True), str(audio))

    def test_bot_refusal_is_reported_without_raw_urls_or_credentials(self):
        code, message = yt.public_error(RuntimeError("Sign in to confirm you’re not a bot https://example.invalid/token=secret"))
        self.assertEqual(code, "verification_required")
        self.assertNotIn("secret", message)
        self.assertIn("verification", message)


class YoutubeRouteContractTests(unittest.TestCase):
    """Execute the real route functions with isolated mocked dependencies."""
    def setUp(self):
        tree = ast.parse((Path(__file__).resolve().parents[1] / "py" / "curl.py").read_text())
        names = {"fetch_info", "youtube_download_task", "YoutubeTransferCancelled", "_youtube_task",
                 "_youtube_store", "_youtube_status", "_youtube_controller", "_submit_youtube_controller",
                 "_pause_youtube_controller", "_resume_youtube_controller", "_cancel_youtube_controller",
                 "_restore_youtube_queue", "youtube_queue_status"}
        nodes = [node for node in tree.body if getattr(node, "name", None) in names]
        for node in nodes:
            node.decorator_list = []
        self.request = SimpleNamespace(get_json=lambda **_: {"url": "https://youtu.be/abcdefghijk"})
        self.mock_ydl = Mock()
        self.yt = Mock(YoutubeDL=Mock(return_value=self.mock_ydl))
        self.mock_ydl.__enter__ = Mock(return_value=self.mock_ydl)
        self.mock_ydl.__exit__ = Mock(return_value=False)
        self.ns = dict(youtube_support=yt, youtube_queue=youtube_queue, _youtube_lock=threading.RLock(),
                       request=self.request, jsonify=lambda *a, **k: a[0] if a else k,
                       yt_dlp=self.yt, get_ydl_opts=lambda **kw: kw, _bolt_diag=Mock(), _operation_start=Mock(return_value=0),
                       _operation_end=Mock(), _operation_failure=Mock(), time=__import__("time"))
        exec(compile(ast.Module(body=nodes, type_ignores=[]), "youtube_routes", "exec"), self.ns)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.ns["_youtube_store_instance"] = youtube_queue.YoutubeJobStore(Path(self.tmp.name) / "jobs.db")
        self.ns["_youtube_executor"] = None
        self.ns["uuid"] = __import__("uuid")
        self.ns["os"] = os
        self.ns["socketio_instance"] = None
        self.ns["active_downloads"] = {}
        self.ns["_youtube_restored"] = False
        self.executor = Mock()
        self.executor.submit.side_effect = lambda fn: (fn(), Mock())[1]
        self.ns["_youtube_executor"] = self.executor
        self.ns["DownloadController"] = lambda did, url, mode: SimpleNamespace(download_id=did,url=url,is_paused=False,is_cancelled=False,last_status=None,final_filename=None,mode=mode)

    def test_fetch_returns_combined_format_even_without_size(self):
        self.mock_ydl.extract_info.return_value = {"title":"Fixture","duration":12,"formats":[stream(360,"avc1","mp4a")]}
        result = self.ns["fetch_info"]()
        self.assertTrue(result["success"])
        self.assertEqual(result["formats"], [{"res":"360p","size":"Unknown size"}, {"res":"Audio Only","size":"Unknown size"}])
        self.mock_ydl.extract_info.assert_called_once_with("https://www.youtube.com/watch?v=abcdefghijk", download=False)

    def test_fetch_reports_source_denial_without_downloading(self):
        self.mock_ydl.extract_info.side_effect = RuntimeError("Sign in to confirm you're not a bot")
        result = self.ns["fetch_info"]()
        self.assertFalse(result["success"])
        self.assertEqual(result["error_code"], "verification_required")

    def test_download_worker_uses_exact_resolution_and_uploads_merged_output(self):
        self.request.get_json = lambda **_: {"url":"https://youtu.be/abcdefghijk","resolution":"720p"}
        active = {}
        socket = Mock()
        upload = Mock(return_value={"id":"fixture-drive","folder_id":"fixture-folder"})
        with tempfile.TemporaryDirectory() as tmp:
            def make_output(url, download):
                directory = self.yt.YoutubeDL.call_args.args[0]["output_dir"]
                hook = self.yt.YoutubeDL.call_args.args[0]["progress_hook"]
                hook({"status":"downloading","downloaded_bytes":1,"total_bytes":2,"speed":2,"eta":1,"info_dict":{"title":"Fixture"}})
                output = Path(directory) / "Fixture.mkv"
                output.write_bytes(b"test")
                return {"filepath": str(output)}
            self.mock_ydl.extract_info.side_effect = make_output
            self.ns.update(active_downloads=active, socketio_instance=socket, DOWNLOAD_DIR=tmp,
                           DownloadController=lambda did, url, mode: SimpleNamespace(download_id=did,url=url,is_paused=False,is_cancelled=False,last_status=None,final_filename=None,mode=mode),
                           uuid=__import__("uuid"), tempfile=tempfile, os=os, shutil=__import__("shutil"),
                           format_speed=lambda n: str(n), format_time=lambda n: str(n),
                           upload_file_to_drive=upload, download_history=[], sync_history_to_drive=Mock(),
                           datetime=__import__("datetime").datetime)
            result = self.ns["youtube_download_task"]()
            self.assertTrue(result["success"])
            self.assertEqual(self.yt.YoutubeDL.call_args.args[0]["resolution"],"720p")
            self.assertEqual(upload.call_args.args[1],"Fixture.mkv")
            self.assertEqual(self.ns["download_history"][0]["gdrive_id"],"fixture-drive")
            self.assertEqual(active,{})
            jobs = self.ns["_youtube_store"]().public_snapshot()
            self.assertEqual(jobs[0]["state"], "completed")
            self.assertNotIn("url",jobs[0])
            events = [call.args[0] for call in socket.emit.call_args_list]
            self.assertIn("download_progress",events)
            self.assertIn("download_complete",events)
            self.assertEqual(list(Path(tmp).iterdir()),[])

    def test_audio_only_job_uploads_m4a_not_intermediate(self):
        self.request.get_json = lambda **_: {"url":"https://youtu.be/abcdefghijk","resolution":"Audio Only"}
        upload = Mock(return_value={"id":"fixture-drive","folder_id":"fixture-folder"})
        with tempfile.TemporaryDirectory() as tmp:
            def make_output(url, download):
                directory = self.yt.YoutubeDL.call_args.args[0]["output_dir"]
                output = Path(directory) / "fixture.m4a"
                output.write_bytes(b"fake m4a fixture")
                (Path(directory) / "fixture.webm").write_bytes(b"intermediate")
                return {"filepath":str(output)}
            self.mock_ydl.extract_info.side_effect = make_output
            self.ns.update(DOWNLOAD_DIR=tmp, tempfile=tempfile, shutil=__import__("shutil"),
                           format_speed=lambda n: str(n), format_time=lambda n: str(n),
                           upload_file_to_drive=upload, download_history=[], sync_history_to_drive=Mock(),
                           datetime=__import__("datetime").datetime)
            result = self.ns["youtube_download_task"]()
            self.assertTrue(result["success"])
            self.assertEqual(self.yt.YoutubeDL.call_args.args[0]["resolution"],"Audio Only")
            self.assertEqual(upload.call_args.args[1],"fixture.m4a")
            self.assertEqual(self.ns["_youtube_store"]().public_snapshot()[0]["state"],"completed")

    def test_queued_pause_resume_cancel_never_runs_duplicate_worker(self):
        self.request.get_json = lambda **_: {"url":"https://youtu.be/abcdefghijk","resolution":"720p"}
        self.executor.submit.side_effect = None
        first = Mock()
        first.cancel.return_value = True
        self.executor.submit.return_value = first
        result = self.ns["youtube_download_task"]()
        did = result["download_id"]
        c = self.ns["active_downloads"][did]
        self.ns["_pause_youtube_controller"](c)
        self.assertTrue(c.is_paused)
        self.assertIsNone(c.youtube_future)
        self.assertEqual(self.ns["_youtube_store"]().public_snapshot()[0]["state"],"paused")
        second = Mock()
        second.cancel.return_value = True
        self.executor.submit.return_value = second
        self.ns["_resume_youtube_controller"](c)
        self.ns["_resume_youtube_controller"](c)
        self.assertEqual(self.executor.submit.call_count,2)
        self.ns["_cancel_youtube_controller"](c)
        self.assertNotIn(did,self.ns["active_downloads"])
        self.assertEqual(self.ns["_youtube_store"]().public_snapshot()[0]["state"],"cancelled")

    def test_restarted_download_requires_explicit_resume(self):
        store = self.ns["_youtube_store"]()
        store.add("recover-job","https://www.youtube.com/watch?v=abcdefghijk","Audio Only")
        store.set_state("recover-job","running")
        store.add("upload-job","https://www.youtube.com/watch?v=abcdefghijk","720p")
        store.set_state("upload-job","uploading")
        self.ns["_restore_youtube_queue"]()
        self.ns["_restore_youtube_queue"]()
        self.assertEqual(set(self.ns["active_downloads"]),{"recover-job"})
        self.assertTrue(self.ns["active_downloads"]["recover-job"].is_paused)
        self.executor.submit.assert_not_called()
        self.assertEqual({j["id"]:j["state"] for j in store.public_snapshot()}["upload-job"],"upload_interrupted")

    def test_download_rejects_bad_resolution_before_worker(self):
        self.request.get_json = lambda **_: {"url":"https://youtu.be/abcdefghijk","resolution":"best"}
        self.assertFalse(self.ns["youtube_download_task"]()["success"])


if __name__ == "__main__":
    unittest.main()
