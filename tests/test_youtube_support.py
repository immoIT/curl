import ast
import os
import tempfile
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
                    "https://youtube.com/playlist?list=abc", "https://other@youtube.com/watch?v=abcdefghijk"):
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
        ])
        self.assertEqual(yt.available_formats({"formats": [stream(360, "avc1")]}), [])

    def test_separate_video_audio_size(self):
        formats = [stream(1080, "avc1", filesize=20 * 1048576),
                   stream(acodec="mp4a", ext="m4a", filesize_approx=2 * 1048576)]
        self.assertEqual(yt.available_formats({"formats": formats}), [{"res": "1080p", "size": "~22.00 MB"}])

    def test_selector_never_silently_chooses_different_height(self):
        selector = yt.format_selector("720p")
        self.assertEqual(selector.count("height=720"), 4)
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

    def test_bot_refusal_is_reported_without_raw_urls_or_credentials(self):
        code, message = yt.public_error(RuntimeError("Sign in to confirm you’re not a bot https://example.invalid/token=secret"))
        self.assertEqual(code, "verification_required")
        self.assertNotIn("secret", message)
        self.assertIn("verification", message)


class YoutubeRouteContractTests(unittest.TestCase):
    """Execute the real route functions with isolated mocked dependencies."""
    def setUp(self):
        tree = ast.parse((Path(__file__).resolve().parents[1] / "py" / "curl.py").read_text())
        names = {"fetch_info", "youtube_download_task", "YoutubeTransferCancelled"}
        nodes = [node for node in tree.body if getattr(node, "name", None) in names]
        for node in nodes:
            node.decorator_list = []
        self.request = SimpleNamespace(get_json=lambda **_: {"url": "https://youtu.be/abcdefghijk"})
        self.mock_ydl = Mock()
        self.yt = Mock(YoutubeDL=Mock(return_value=self.mock_ydl))
        self.mock_ydl.__enter__ = Mock(return_value=self.mock_ydl)
        self.mock_ydl.__exit__ = Mock(return_value=False)
        self.ns = dict(youtube_support=yt, request=self.request, jsonify=lambda *a, **k: a[0] if a else k,
                       yt_dlp=self.yt, get_ydl_opts=lambda **kw: kw, _bolt_diag=Mock(), _operation_start=Mock(return_value=0),
                       _operation_end=Mock(), _operation_failure=Mock(), time=__import__("time"))
        exec(compile(ast.Module(body=nodes, type_ignores=[]), "youtube_routes", "exec"), self.ns)

    def test_fetch_returns_combined_format_even_without_size(self):
        self.mock_ydl.extract_info.return_value = {"title":"Fixture","duration":12,"formats":[stream(360,"avc1","mp4a")]}
        result = self.ns["fetch_info"]()
        self.assertTrue(result["success"])
        self.assertEqual(result["formats"], [{"res":"360p","size":"Unknown size"}])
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
                           DownloadController=lambda did, url, mode: SimpleNamespace(is_paused=False,is_cancelled=False,last_status=None,final_filename=None,mode=mode),
                           uuid=__import__("uuid"), tempfile=tempfile, os=os, shutil=__import__("shutil"),
                           threading=SimpleNamespace(Thread=lambda target,daemon: SimpleNamespace(start=target)),
                           format_speed=lambda n: str(n), format_time=lambda n: str(n),
                           upload_file_to_drive=upload, download_history=[], sync_history_to_drive=Mock(),
                           datetime=__import__("datetime").datetime)
            result = self.ns["youtube_download_task"]()
            self.assertTrue(result["success"])
            self.assertEqual(self.yt.YoutubeDL.call_args.args[0]["resolution"],"720p")
            self.assertEqual(upload.call_args.args[1],"Fixture.mkv")
            self.assertEqual(self.ns["download_history"][0]["gdrive_id"],"fixture-drive")
            self.assertEqual(active,{})
            events = [call.args[0] for call in socket.emit.call_args_list]
            self.assertIn("download_progress",events)
            self.assertIn("download_complete",events)
            self.assertEqual(list(Path(tmp).iterdir()),[])

    def test_download_rejects_bad_resolution_before_worker(self):
        self.request.get_json = lambda **_: {"url":"https://youtu.be/abcdefghijk","resolution":"best"}
        self.assertFalse(self.ns["youtube_download_task"]()["success"])


class YoutubeMetadataViewTests(unittest.TestCase):
    def test_metadata_view_is_isolated_and_no_store(self):
        tree = ast.parse((Path(__file__).resolve().parents[1] / "py" / "curl.py").read_text())
        route = next(node for node in tree.body if getattr(node, "name", None) == "youtube_metadata_view")
        route.decorator_list = []
        render = Mock(return_value="metadata page")
        response = SimpleNamespace(headers={})
        namespace = {"Response": Mock(return_value=response), "render_template": render,
                     "os": SimpleNamespace(environ={"BOLT_YOUTUBE_OAUTH_CLIENT_ID":"public-client-id"})}
        exec(compile(ast.Module(body=[route],type_ignores=[]),"metadata_view","exec"),namespace)
        self.assertIs(namespace["youtube_metadata_view"](),response)
        render.assert_called_once_with("youtube_metadata.html",client_id="public-client-id")
        self.assertEqual(response.headers["Cache-Control"],"no-store")
        self.assertEqual(response.headers["Referrer-Policy"],"no-referrer")
        self.assertIn("frame-ancestors 'none'",response.headers["Content-Security-Policy"])
        self.assertIn("https://youtube.googleapis.com",response.headers["Content-Security-Policy"])


if __name__ == "__main__":
    unittest.main()
