import io
import json
import logging
import sys
import types
import unittest
from unittest.mock import patch
import diagnostics as d

class DiagnosticTests(unittest.TestCase):
    def setUp(self):
        self.out=io.StringIO()
        self.old_handlers=d._LOGGER.handlers[:]
        self.old_level=d._LOGGER.level
        d._LOGGER.handlers[:]=[logging.StreamHandler(self.out)]
        d._LOGGER.setLevel(logging.INFO)
        d._RECENT.clear()
        d._RATE_WINDOW.clear()
        d._INFO_RATE_WINDOW.clear()
        d._INGRESS_RATE_WINDOW.clear()
    def tearDown(self):
        d._LOGGER.handlers[:]=self.old_handlers
        d._LOGGER.setLevel(self.old_level)
    def records(self):
        return [json.loads(x) for x in self.out.getvalue().splitlines()]
    def test_sensitive_arguments_are_not_recorded(self):
        try: raise ValueError("secret-token-123 https://private.example")
        except ValueError: d.exception("BOLT_PY_TEST_CAUGHT")
        d.event("BOLT_PY_TEST_SAFE", url="https://secret", token="private", attempt=2, buffer_seconds=12.34567)
        data=self.records()
        self.assertEqual(data[0]["error_type"],"ValueError")
        self.assertIn("stack",data[0]);self.assertNotIn("secret",self.out.getvalue())
        self.assertEqual(data[1]["attempt"],2)
        self.assertEqual(data[1]["buffer_seconds"],12.346)
    def test_trace_default_off_and_enabled(self):
        d.trace("BOLT_PY_TEST_FUNCTION");self.assertEqual(self.records(),[])
        d._LOGGER.setLevel(logging.DEBUG);d.trace("BOLT_PY_TEST_FUNCTION")
        self.assertEqual(self.records()[0]["code"],"BOLT_PY_TEST_FUNCTION")
    def test_duplicate_errors_limited(self):
        d.event("BOLT_PY_TEST_REPEAT","error");d.event("BOLT_PY_TEST_REPEAT","error")
        self.assertEqual(len(self.records()),1)
    def test_three_stalls_are_logged_separately(self):
        for n in range(1,4):d.event("BOLT_PLAYBACK_STALL_DETECTED","warning",playback_id="b"*32,stall_count=n)
        self.assertEqual([x["stall_count"] for x in self.records()],[1,2,3])
    def test_request_id_propagates_without_request_object(self):
        rid="a"*32;token=d._REQUEST_ID.set(rid)
        try: fn=d.bind_request(lambda:d.event("BOLT_PY_TEST_BOUND"))
        finally:d._REQUEST_ID.reset(token)
        fn()
        self.assertEqual(self.records()[0]["request_id"],rid)
        self.assertIsNone(d._REQUEST_ID.get())
    def test_http_and_client_receiver_contract(self):
        class Response:
            def __init__(self,status=200):self.status_code=status;self.headers={}
        class Signal:
            def connect(self,*args,**kwargs):pass
        class App:
            def __init__(self):self.config={}
            def before_request(self,fn):self.before=fn;return fn
            def after_request(self,fn):self.after=fn;return fn
            def teardown_request(self,fn):self.teardown=fn;return fn
            def route(self,*args,**kwargs):
                def register(fn):self.receiver=fn;return fn
                return register
        flask=types.ModuleType("flask")
        flask.g=types.SimpleNamespace()
        flask.request=types.SimpleNamespace(endpoint="curl.stream_drive",headers={},mimetype="application/json",content_length=None)
        flask.Response=Response;flask.got_request_exception=Signal()
        app=App()
        with patch.dict(sys.modules,flask=flask),patch.object(d,"_CLIENT_LOGS",True):
            d.install_http_diagnostics(app);app.before()
            try:
                response=app.after(Response(502))
                self.assertEqual(response.headers["X-Bolt-Error-Code"],"BOLT_HTTP_502")
                self.assertEqual(len(response.headers["X-Bolt-Request-ID"]),32)
                flask.request.stream=io.BytesIO(json.dumps({"code":"BOLT_PLAYBACK_STALL_DETECTED","level":"warning","position_seconds":12,"token":"secret"}).encode())
                self.assertEqual(app.receiver().status_code,204)
                self.assertNotIn("secret",self.out.getvalue())
                flask.request.stream=io.BytesIO(json.dumps({"code":"BOLT_TRANSFER_UI_DIRECT_STARTED","level":"info","bytes_transferred":1024,"drift_ms":12.25,"dropped_frames":4,"total_frames":600,"media_error_code":2,"track_count":1,"private_url":"https://secret.invalid"}).encode())
                self.assertEqual(app.receiver().status_code,204)
                row=self.records()[-1]
                self.assertEqual(row["bytes_transferred"],1024)
                self.assertEqual(row["drift_ms"],12.25)
                self.assertEqual(row["dropped_frames"],4)
                self.assertNotIn("private_url",row)
                # High-frequency informational events leave room for actual errors.
                for n in range(100):
                    flask.request.stream=io.BytesIO(json.dumps({"code":"BOLT_TRANSFER_UI_TEST","level":"info","attempt":n}).encode())
                    self.assertEqual(app.receiver().status_code,204)
                flask.request.stream=io.BytesIO(json.dumps({"code":"BOLT_PLAYBACK_TEST_ERROR","level":"error","error_type":"AbortError"}).encode())
                self.assertEqual(app.receiver().status_code,204)
                self.assertEqual(self.records()[-1]["code"],"BOLT_PLAYBACK_TEST_ERROR")
                self.assertEqual(len(d._INFO_RATE_WINDOW),80)
                flask.request.headers={"Sec-Fetch-Site":"cross-site"}
                self.assertEqual(app.receiver().status_code,403)
                flask.request.headers={};flask.request.content_length=2049
                self.assertEqual(app.receiver().status_code,413)
                flask.request.content_length=None;flask.request.stream=io.BytesIO(b'{"code":"BAD","level":"error"}')
                self.assertEqual(app.receiver().status_code,400)
            finally:app.teardown(None)
        self.assertIsNone(d._REQUEST_ID.get())

if __name__=="__main__":unittest.main()

