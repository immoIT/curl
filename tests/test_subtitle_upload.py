"""Synthetic subtitle API tests without startup, Google credentials or network calls."""
import ast
import io
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from flask import Flask, Blueprint, request, jsonify
import subtitle_upload

class SubtitleRoutes(unittest.TestCase):
    def setUp(self):
        self.service = Mock()
        self.files = self.service.files.return_value
        self.files.get.return_value.execute.return_value = {"parents":["base-folder"],"trashed":False}
        self.files.create.return_value.execute.return_value = {"id":"new-sub"}
        self.service.reset_mock()
        self.media = Mock()
        # Compile the actual route definitions, without importing server startup.
        source = Path(__file__).resolve().parents[1] / "py" / "curl.py"
        module = ast.parse(source.read_text(encoding="utf-8"))
        routes = [node for node in module.body if isinstance(node, ast.FunctionDef)
                  and node.name in ("upload_sub", "get_subs")]
        blueprint = Blueprint("curl", __name__)
        self.namespace = {
            "curl_bp":blueprint, "request":request, "jsonify":jsonify,
            "subtitle_upload":subtitle_upload, "get_gdrive_service":lambda:self.service,
            "MediaIoBaseUpload":self.media, "_bolt_diag":Mock(), "logger":Mock(),
            "_operation_start":Mock(), "_operation_end":Mock(), "_operation_failure":Mock()
        }
        exec(compile(ast.Module(body=routes, type_ignores=[]), str(source), "exec"), self.namespace)
        app = Flask(__name__)
        app.register_blueprint(blueprint)
        self.client = app.test_client()

    SRT = b"1\n00:00:01,000 --> 00:00:02,000\nHello\n"

    def post(self, name="test.srt", payload=None, route="upload_sub_native"):
        return self.client.post(f"/{route}/fake-video", data={
            "file": (io.BytesIO(self.SRT if payload is None else payload),name)
        })

    def test_exact_base_and_nested_parent_no_public_permissions(self):
        for parent, route in [("base-folder","upload_sub"),("nested-folder","upload_sub_native")]:
            self.files.get.return_value.execute.return_value = {"parents":[parent]}
            r = self.post(route=route)
            self.assertEqual(r.status_code,200)
            self.assertEqual(r.json,{"success":True,"name":"test.srt","file_id":"new-sub"})
            self.files.create.assert_called_with(body={"name":"test.srt","parents":[parent]},
                 media_body=self.media.return_value,fields="id,name")
            self.assertEqual(self.media.call_args.args[0].getvalue(),self.SRT)
            self.assertEqual(self.media.call_args.kwargs,{"mimetype":"text/plain","resumable":False})
        self.service.permissions.assert_not_called()

    def test_supported_formats(self):
        examples = [
          ("test.VTT",b"WEBVTT\n\n00:01.000 --> 00:02.000\nHi\n","text/vtt"),
          ("test.ass",b"[Script Info]\n[Events]\nDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,Hi\n","text/plain"),
          ("test.ssa",b"[Events]\nDialogue: Marked=0,0:00:00.00,0:00:01.00,Default,,0,0,0,,Hi\n","text/plain"),
          ("Hindi.srt",self.SRT.decode().encode("utf-16"),"text/plain"),
        ]
        for name,payload,mime in examples:
            with self.subTest(name=name):
                self.assertTrue(self.post(name,payload).json["success"])
                self.assertEqual(self.media.call_args.kwargs["mimetype"],mime)

    def test_invalid_or_oversized_never_calls_drive(self):
        for name,payload in [("../escape.srt",self.SRT),("C:\\escape.srt",self.SRT),
                            ("test.zip",self.SRT),("test.srt",b"<html>error</html>"),
                            ("test.srt",b"")]:
            with self.subTest(name=name):
                r = self.post(name,payload)
                self.assertEqual(r.status_code,400)
                self.assertFalse(r.json["success"])
        # Test the exact limit check with a smaller cap to avoid disk spooling.
        with patch.object(subtitle_upload, "MAX_SUBTITLE_BYTES", 16):
            self.assertEqual(self.post(payload=b"A"*17).status_code,400)
        self.service.files.assert_not_called()
        self.media.assert_not_called()

    def test_missing_or_ambiguous_parent_no_fallback(self):
        for metadata in [{"parents":[]},{"parents":["base","nested"]},{"parents":["base"],"trashed":True}]:
            self.files.get.return_value.execute.return_value = metadata
            self.assertEqual(self.post().status_code,404)
        self.files.create.assert_not_called()
        self.service.permissions.assert_not_called()

    def test_pagination_and_filter(self):
        self.files.list.return_value.execute.side_effect = [
          {"files":[{"id":"video","name":"film.mp4","mimeType":"video/mp4"},
                    {"id":"one","name":"first.srt"}],"nextPageToken":"page2"},
          {"files":[{"id":"two","name":"second.vtt"},{"id":"one","name":"first.srt"}]},
        ]
        response = self.client.get("/get_subs/fake-video")
        self.assertEqual(response.json,[{"id":"one","name":"first.srt"},{"id":"two","name":"second.vtt"}])
        self.assertEqual(self.files.list.call_args.kwargs["pageToken"], "page2")
        self.assertEqual(self.files.list.call_args.kwargs["q"], "'base-folder' in parents and trashed = false")

    def test_no_service_and_drive_failure(self):
        self.namespace["get_gdrive_service"] = lambda:None
        self.assertEqual(self.post().status_code,503)
        self.namespace["get_gdrive_service"] = lambda:self.service
        self.files.create.return_value.execute.side_effect = RuntimeError("private-drive-error")
        r = self.post()
        self.assertEqual(r.status_code,502)
        self.assertNotIn("private-drive-error",r.get_data(as_text=True))
        self.service.permissions.assert_not_called()

if __name__ == "__main__":
    unittest.main()
