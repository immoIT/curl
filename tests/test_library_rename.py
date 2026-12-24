"""Isolated Drive rename route tests (no production credentials required)."""
import ast
import re
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

class RenameTests(unittest.TestCase):
    def setUp(self):
        path = Path(__file__).resolve().parents[1] / "py" / "curl.py"
        module = ast.parse(path.read_text())
        route = next(n for n in module.body if isinstance(n, ast.FunctionDef) and n.name == "rename_file_route")
        route.decorator_list = []
        self.files = Mock()
        self.files.list.return_value.execute.return_value = {"files": [{"id": "root"}]}
        self.files.get.return_value.execute.return_value = {"id": "file", "name": "old.mp4", "parents": ["root"]}
        self.history = [{"gdrive_id": "file", "name": "old.mp4"}]
        self.request = Mock()
        self.request.get_json.return_value = {"file_id": "file", "name": "new.mp4"}
        self.sync = Mock()
        ns = dict(request=self.request, jsonify=lambda **k: k, re=re,
                  get_gdrive_service=lambda: SimpleNamespace(files=lambda: self.files),
                  DOWNLOADS_FOLDER_NAME="Bolt Downloads", _bolt_diag=Mock(),
                  download_history=self.history, load_history_from_drive=Mock(),
                  sync_history_to_drive=self.sync)
        exec(compile(ast.Module(body=[route], type_ignores=[]), str(path), "exec"), ns)
        self.rename = ns["rename_file_route"]

    def test_rename_in_library(self):
        self.assertTrue(self.rename()["success"])
        self.files.update.assert_called_once_with(fileId="file", body={"name": "new.mp4"}, fields="id,name")
        self.assertEqual(self.history[0]["name"], "new.mp4")
        self.sync.assert_called_once()

    def test_noop(self):
        self.request.get_json.return_value["name"] = "old.mp4"
        self.assertTrue(self.rename()["success"])
        self.files.update.assert_not_called()

    def test_invalid_name_rejected(self):
        for name in ("../bad", "<script>", "", "audio-track-en", '"bad', "x\ny"):
            self.request.get_json.return_value["name"] = name
            self.assertEqual(self.rename()[1], 400)
        self.files.update.assert_not_called()

    def test_outside_library(self):
        self.files.get.return_value.execute.return_value = {"id": "file", "name": "old.mp4", "parents": ["other"]}
        self.assertEqual(self.rename()[1], 403)
        self.files.update.assert_not_called()

    def test_root_rejected(self):
        self.request.get_json.return_value["file_id"] = "root"
        self.assertEqual(self.rename()[1], 403)
        self.files.update.assert_not_called()

    def test_drive_error(self):
        self.files.update.return_value.execute.side_effect = RuntimeError("fixture")
        self.assertEqual(self.rename()[1], 502)
        self.sync.assert_not_called()

if __name__ == "__main__":
    unittest.main()
