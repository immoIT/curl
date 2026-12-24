"""Read-only QA checks. Never call the real Drive API or use user credentials."""
import os
import unittest
from unittest.mock import Mock, patch

from flask import Blueprint, Flask
from google.auth.credentials import AnonymousCredentials
from googleapiclient.discovery import build
import preview_guard as guard


class PreviewGuardTests(unittest.TestCase):
    def test_production_service_keeps_existing_behavior(self):
        factory = Mock()
        credentials = object()
        with patch.dict(os.environ, {"BOLT_PREVIEW_READ_ONLY": "0"}):
            guard.drive_service(factory, credentials)
        factory.assert_called_once_with("drive", "v3", credentials=credentials)

    def test_preview_service_rejects_drive_mutations_before_network(self):
        with patch.dict(os.environ, {"BOLT_PREVIEW_READ_ONLY": "1"}):
            service = guard.drive_service(build, AnonymousCredentials())
            # Requests are constructed only. No .execute() or network access.
            self.assertEqual(service.files().list().method, "GET")
            self.assertEqual(service.files().get_media(fileId="fixture").method, "GET")
            for create_request in (
                lambda: service.files().create(body={"name": "fixture"}),
                lambda: service.files().update(fileId="fixture", body={"name": "changed"}),
                lambda: service.files().delete(fileId="fixture"),
                lambda: service.permissions().create(fileId="fixture", body={"type": "anyone", "role": "reader"}),
            ):
                with self.assertRaises(PermissionError):
                    create_request()

    def test_preview_blueprint_only_allows_browsing_stream_and_local_settings(self):
        app = Flask(__name__)
        bp = Blueprint("curl", __name__)
        guard.install_blueprint_guard(bp)
        bp.add_url_rule("/list_files", "list_files_route", lambda: "read", methods=["GET"])
        bp.add_url_rule("/stream_drive/<file_id>", "stream_drive", lambda file_id: "stream", methods=["GET"])
        bp.add_url_rule("/download_drive/<file_id>", "download_drive", lambda file_id: "download", methods=["GET"])
        bp.add_url_rule("/delete_file", "delete_file_route", lambda: "delete", methods=["POST"])
        bp.add_url_rule("/stream_settings", "save_stream_settings_route", lambda: "local", methods=["POST"])
        bp.add_url_rule("/future_get_mutation", "future_get_mutation", lambda: "unsafe", methods=["GET"])
        app.register_blueprint(bp)
        with app.test_client() as client:
            with patch.dict(os.environ, {"BOLT_PREVIEW_READ_ONLY": "1"}):
                self.assertEqual(client.get("/list_files").status_code, 200)
                self.assertEqual(client.get("/stream_drive/fixture").status_code, 200)
                self.assertEqual(client.post("/stream_settings").status_code, 200)
                self.assertEqual(client.get("/download_drive/fixture").status_code, 403)
                self.assertEqual(client.post("/delete_file").status_code, 403)
                self.assertEqual(client.get("/future_get_mutation").status_code, 403)
            with patch.dict(os.environ, {"BOLT_PREVIEW_READ_ONLY": "0"}):
                self.assertEqual(client.post("/delete_file").status_code, 200)

    def test_token_path_can_be_mounted_as_directory(self):
        with patch.dict(os.environ, {"BOLT_TOKEN_PATH": "/run/bolt-drive/token.json"}):
            self.assertEqual(guard.token_path(), "/run/bolt-drive/token.json")


if __name__ == "__main__":
    unittest.main()
