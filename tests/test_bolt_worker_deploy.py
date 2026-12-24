"""No live Cloudflare credentials or network calls required."""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import bolt_deploy_worker as worker

class WorkerDeployTests(unittest.TestCase):
    def test_select_expected_account(self):
        first, second = "1"*32, "2"*32
        def fake(method, path, token):
            if path.startswith("/accounts?"):
                return {"result":[{"id":first}, {"id":second}]}
            subdomain = "bsr-builds" if second in path else "other"
            return {"result":{"subdomain":subdomain}}
        with patch.object(worker,"call",side_effect=fake):
            self.assertEqual(worker.find_account("fixture"),second)

    def test_existing_unrelated_worker_rejected(self):
        with patch.object(worker,"call",side_effect=[{"result":[{"id":"tg"}]}, {"result":{"bindings":[]}}]):
            with self.assertRaises(worker.APIError):
                worker.ensure_owned("fixture","fixture")

    def test_owned_worker_accepted(self):
        replies=[{"result":[{"id":"tg"}]}, {"result":{"bindings":[{"name":"BOLT_QA_OWNER","type":"plain_text","text":worker.OWNER}]}}]
        with patch.object(worker,"call",side_effect=replies):
            worker.ensure_owned("fixture","fixture")

    def test_multipart_module(self):
        body, ctype=worker.multipart({"main_module":"worker.mjs"},b"fixture")
        self.assertIn(b"application/javascript+module",body)
        self.assertIn(b"fixture",body)
        self.assertIn("boundary=",ctype)

if __name__ == "__main__":
    unittest.main()
