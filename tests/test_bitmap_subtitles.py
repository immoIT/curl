"""Synthetic DVD bitmap tests: never use user media or a real Drive account."""
import ast
import io
import json
import logging
import os
from pathlib import Path
import selectors
import shutil
import struct
import subprocess
import tempfile
import threading
import time
import unittest
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from unittest.mock import Mock

import bitmap_subtitles as bitmap


def _fixture(folder):
    """Create an authored DVD SPU bitmap with a single timed TEST CAPTION cue."""
    from PIL import Image, ImageDraw, ImageFont
    folder = Path(folder)
    image = Image.new("L", (360, 56), 0)
    draw = ImageDraw.Draw(image)
    try:
        font = ImageFont.truetype("DejaVuSans-Bold.ttf", 36)
    except OSError:
        font = ImageFont.load_default(size=36)
    draw.text((8, 4), "TEST CAPTION", font=font, fill=255)
    image = image.point(lambda x: 1 if x >= 128 else 0)

    def rle(row):
        words = []
        i = 0
        while i < len(row):
            value = row[i]
            j = i + 1
            while j < len(row) and row[j] == value and j - i < 255:
                j += 1
            code = (j - i) * 4 + value
            length = 1 if code < 16 else 2 if code < 64 else 3 if code < 256 else 4
            words.extend((code >> (4 * n)) & 15 for n in range(length - 1, -1, -1))
            i = j
        if len(words) % 2:
            words.append(0)
        return bytes(words[i] * 16 + words[i+1] for i in range(0, len(words), 2))

    raw = image.tobytes()
    rows = [raw[i:i+image.width] for i in range(0, len(raw), image.width)]
    even = b"".join(rle(row) for row in rows[::2])
    odd = b"".join(rle(row) for row in rows[1::2])
    control = 4 + len(even) + len(odd)
    be16 = lambda n: struct.pack(">H", n)

    def axis(a, b):
        return bytes((a >> 4, (a & 15) << 4 | b >> 8, b & 255))

    commands = (b"\x01\x03\x32\x10\x04\xff\xf0\x05"
                + axis(20, 20 + image.width - 1) + axis(400, 400 + image.height - 1)
                + b"\x06" + be16(4) + be16(4 + len(even)) + b"\xff")
    stop = control + 4 + len(commands)
    ctl = be16(0) + be16(stop) + commands + be16(175) + be16(stop) + b"\x02\xff"
    spu = be16(control + len(ctl)) + be16(control) + even + odd + ctl
    pts = 90000
    timestamp = bytes((0x21 | ((pts >> 29) & 0x0e), (pts >> 22) & 0xff,
                       1 | ((pts >> 14) & 0xfe), (pts >> 7) & 0xff, 1 | ((pts << 1) & 0xfe)))
    payload = b"\x80\x80\x05" + timestamp + b"\x20" + spu
    pack = b"\x00\x00\x01\xba\x44\x00\x04\x00\x04\x01\x89\xc3\xf8\x00"
    (folder / "source.sub").write_bytes(pack + b"\x00\x00\x01\xbd" + be16(len(payload))
                                        + payload + b"\x00\x00\x01\xb9")
    (folder / "source.idx").write_text(
        "# VobSub index file, v7 (do not modify this line!)\nsize: 720x480\n"
        "palette: " + ", ".join(["000000", "ffffff", "aaaaaa", "777777"] + ["000000"] * 12)
        + "\nid: en, index: 0\ntimestamp: 00:00:01:000, filepos: 000000000\n",
        encoding="ascii")
    intermediate = folder / "sample.mks"
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", str(folder / "source.idx"),
                    "-map", "0:s:0", "-vn", "-an", "-c:s", "copy", "-f", "matroska", str(intermediate)],
                   check=True, timeout=20)
    return intermediate


def _entry_points():
    """Load exact backend functions without importing server credentials/services."""
    source = Path(__file__).resolve().parents[1] / "py" / "curl.py"
    module = ast.parse(source.read_text())
    names = {"TEXT_SUBTITLE_CODECS", "SUBTITLE_LANG_MAP", "_normalize_subtitle_lang",
             "probe_subtitles_from_url", "extract_subtitles_from_url", "subtitle_extraction_task"}
    nodes = []
    for node in module.body:
        if isinstance(node, ast.FunctionDef) and node.name in names:
            nodes.append(node)
        elif isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id in names
                                                 for t in node.targets):
            nodes.append(node)
    env = dict(os=os, re=__import__("re"), tempfile=tempfile, selectors=selectors,
               subprocess=subprocess, json=json, time=time, shutil=shutil, threading=threading,
               FFMPEG_AVAILABLE=True, FFPROBE_AVAILABLE=True, _bolt_bitmap=bitmap,
               _bolt_diag=Mock(), logger=logging.getLogger("bitmap-fixture-test"),
               _operation_start=Mock(), _operation_end=Mock(), _operation_failure=Mock(),
               format_speed=lambda _: "speed", format_time=lambda _: "1s")
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), env)
    return env


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe") and shutil.which("mkvextract"),
                     "FFmpeg and MKVToolNix required for actual bitmap fixture")
class BitmapIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.folder = Path(self.tmp.name)
        self.fixture = _fixture(self.folder)

    def test_lossless_pair_round_trip(self):
        files, warning = bitmap.bitmap_outputs(self.fixture, "vobsub", "ENG")
        self.assertEqual([Path(f).suffix for f in files], [".idx", ".sub"])
        self.assertIsNone(warning)
        probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_name",
                                "-of", "json", files[0]], capture_output=True, text=True,
                               check=True, timeout=20)
        self.assertEqual(json.loads(probe.stdout)["streams"][0]["codec_name"], "dvd_subtitle")

    @unittest.skipUnless("eng" in bitmap.installed_ocr_languages(), "English OCR engine required")
    def test_actual_ocr_retains_pair_and_timing(self):
        files, warning = bitmap.bitmap_outputs(self.fixture, "srt_ocr", "ENG")
        self.assertIsNone(warning)
        self.assertEqual(len(files), 3)
        self.assertIn("TEST CAPTION", Path(files[2]).read_text())
        self.assertIn("00:00:01,000 --> 00:00:02,991", Path(files[2]).read_text())

    def test_unsupported_ocr_returns_explicit_original_fallback(self):
        files, warning = bitmap.bitmap_outputs(self.fixture, "srt_ocr", "ZZZ")
        self.assertEqual(len(files), 2)
        self.assertIn("OCR", warning)
        self.assertFalse(self.fixture.with_suffix(".ocr.srt").exists())

    def test_cancelled_does_not_leave_half_pair(self):
        with self.assertRaises(bitmap.BitmapSubtitleCancelled):
            bitmap.extract_original_pair(self.fixture, lambda: True)
        self.assertFalse(self.fixture.with_suffix(".idx").exists())
        self.assertFalse(self.fixture.with_suffix(".sub").exists())

    def test_real_probe_and_existing_extraction_entry_point(self):
        class QuietHandler(SimpleHTTPRequestHandler):
            def log_message(self, *_):
                pass
        server = ThreadingHTTPServer(("127.0.0.1", 0),
                                     partial(QuietHandler, directory=str(self.folder)))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            # Actual mixed subtitle input: bitmap index 0, separately authored text index 1.
            srt = self.folder / "text.srt"
            srt.write_text("1\n00:00:00,500 --> 00:00:01,500\nTEXT TRACK\n\n")
            mixed = self.folder / "mixed.mkv"
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error",
                            "-i", str(self.fixture), "-i", str(srt),
                            "-map", "0:s:0", "-map", "1:s:0", "-c:s", "copy",
                            "-metadata:s:s:1", "language=eng", str(mixed)],
                           check=True, timeout=20)
            url = f"http://127.0.0.1:{server.server_port}/mixed.mkv"
            backend = _entry_points()
            tracks, duration, size = backend["probe_subtitles_from_url"](url)
            self.assertEqual([t["codec"] for t in tracks], ["DVD_SUBTITLE", "SUBRIP"])
            self.assertEqual([t["index"] for t in tracks], [0, 1])
            self.assertIn("vobsub", tracks[0]["formats"])
            self.assertEqual(tracks[1]["formats"], ["srt"])
            tracks[0].update(filename="ENG.mks", selected_format="vobsub")
            tracks[1].update(filename="ENG_2.srt", selected_format="srt")
            controller = SimpleNamespace(is_cancelled=False, process=None)
            files = backend["extract_subtitles_from_url"](
                url, tracks, duration, size, controller=controller,
                output_dir=str(self.folder / "out"))
            self.assertEqual({Path(f).name for f in files}, {"ENG.idx", "ENG.sub", "ENG_2.srt"})
            self.assertIn("TEXT TRACK", (self.folder / "out/ENG_2.srt").read_text())
            self.assertEqual(controller.subtitle_warnings, [])
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=3)

    def test_task_uploads_original_pair_and_ocr_without_overwriting(self):
        # Mocks replace only server/Drive integration; extraction uses the real
        # synthetic bitmap and verified OCR engine. No network to Google Drive.
        backend = _entry_points()
        files_api = Mock()
        files_api.get.return_value.execute.return_value = {"parents": ["folder-1"], "size": 1000}
        files_api.list.side_effect = [
            SimpleNamespace(execute=lambda: {"files": [{"name": "ENG.idx"}], "nextPageToken": "p2"}),
            SimpleNamespace(execute=lambda: {"files": [{"name": "other.srt"}]}),
        ]
        seq = iter(("id-1", "id-2", "id-3"))
        files_api.create.side_effect = lambda **kwargs: SimpleNamespace(
            execute=lambda: {"id": next(seq), "name": kwargs["body"]["name"]})
        service = Mock()
        service.files.return_value = files_api
        controller = SimpleNamespace(is_cancelled=False, process=None)
        active = {}
        history = []
        sent = []
        tracks = [{"index": 0, "lang": "ENG", "codec": "DVD_SUBTITLE",
                   "formats": ["vobsub", "srt_ocr"], "filename": "ENG.idx"}]
        def extract(_url, selected, **kwargs):
            selected_track = selected[0]
            self.assertEqual(selected_track["selected_format"], "srt_ocr")
            self.assertEqual(selected_track["filename"], "ENG.mks")
            dest = Path(kwargs["output_dir"]) / "ENG.mks"
            shutil.copyfile(self.fixture, dest)
            result, warning = bitmap.bitmap_outputs(dest, "srt_ocr", "ENG")
            kwargs["controller"].subtitle_warnings = [warning] if warning else []
            return result
        def emit(event, payload=None):
            sent.append((event, dict(payload or {})))
            if event == "download_progress" and payload.get("phase") == "select_subs":
                current = active[payload["download_id"]]
                current.selected_sub_indices = {0}
                current.selected_sub_formats = {"0": "srt_ocr"}
                current.selection_event.set()
        backend.update(DownloadController=lambda *a, **k: controller,
                       active_downloads=active, download_history=history,
                       get_gdrive_service=lambda: service,
                       get_credentials=lambda: SimpleNamespace(token="synthetic-token"),
                       DOWNLOAD_DIR=str(self.folder), MediaFileUpload=Mock(),
                       sync_history_to_drive=Mock(), datetime=__import__("datetime").datetime,
                       probe_subtitles_from_url=lambda *a, **k: (tracks, 3.0, 1000),
                       extract_subtitles_from_url=extract)
        backend["subtitle_extraction_task"]("synthetic-task", "fake-file", "fixture", SimpleNamespace(emit=emit))
        names = [call.kwargs["body"]["name"] for call in files_api.create.call_args_list]
        self.assertIn("ENG_2.idx", names)
        self.assertIn("ENG_2.sub", names)
        if "eng" in bitmap.installed_ocr_languages():
            self.assertIn("ENG_2.ocr.srt", names)
        else:
            payload = next(payload for event, payload in sent if event == "download_complete")
            self.assertIn("OCR", payload["warning"])
        for call in files_api.create.call_args_list:
            self.assertEqual(call.kwargs["body"]["parents"], ["folder-1"])
        files_api.update.assert_not_called()
        service.permissions.assert_not_called()
        self.assertTrue(any(event == "download_complete" for event, _ in sent))
        self.assertFalse(active)


class BitmapFormatTests(unittest.TestCase):
    def test_legacy_selection_default_and_rejection(self):
        self.assertEqual(bitmap.normalize_selected_format({"formats": ["vobsub"]}, ""), "vobsub")
        self.assertEqual(bitmap.normalize_selected_format({"formats": ["srt"]}, None), "srt")
        with self.assertRaises(bitmap.BitmapSubtitleError):
            bitmap.normalize_selected_format({"formats": ["vobsub"]}, "srt_ocr")

    def test_pair_safe_filename_collision(self):
        self.assertEqual(bitmap.unique_artifact_names(
            ["ENG.idx", "ENG.sub", "ENG.ocr.srt"], {"eng.IDX"}),
            {"ENG.idx": "ENG_2.idx", "ENG.sub": "ENG_2.sub", "ENG.ocr.srt": "ENG_2.ocr.srt"})

    def test_existing_pair_is_never_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "track.mks"
            source.write_bytes(b"fixture")
            idx = root / "track.idx"
            idx.write_bytes(b"existing")
            with self.assertRaises(bitmap.BitmapSubtitleError):
                bitmap.extract_original_pair(source)
            self.assertEqual(idx.read_bytes(), b"existing")


if __name__ == "__main__":
    unittest.main()
