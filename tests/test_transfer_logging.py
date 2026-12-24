"""Local, no-network tests of transfer diagnostics using mock Drive responses."""
import ast
import tempfile
import time
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import Mock

from test_stream_recovery import fixture, N

SOURCE = Path(__file__).resolve().parents[1] / 'py' / 'curl.py'


def isolate(*names, extra=None):
    """Load selected code without the application startup's real Drive requests."""
    tree = ast.parse(SOURCE.read_text())
    wanted = set(names)
    subset = ast.Module(
        body=[n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
              and n.name in wanted],
        type_ignores=[],
    )
    diag = Mock()
    ns = {'_bolt_diag': diag, 'time': time, 'sys': sys}
    ns.update(extra or {})
    exec(compile(subset, str(SOURCE), 'exec'), ns)
    return ns, diag


class TransferLoggingTests(unittest.TestCase):
    def test_operation_failure_only_passes_numeric_status_and_exception(self):
        ns, diag = isolate('_operation_start', '_operation_end', '_operation_failure')
        started = ns['_operation_start']('BOLT_TRANSFER_TEST_STARTED')
        class UpstreamFailure(Exception):
            response = types.SimpleNamespace(status_code=503)
        try:
            raise UpstreamFailure('https://private.invalid/token')
        except UpstreamFailure:
            ns['_operation_failure']('BOLT_TRANSFER_TEST_FAILED', started, bytes_transferred=12)
        code, level = diag.event.call_args.args
        fields = diag.event.call_args.kwargs
        self.assertEqual((code, level), ('BOLT_TRANSFER_TEST_FAILED', 'error'))
        self.assertEqual(fields['status'], 503)
        self.assertEqual(fields['bytes_transferred'], 12)
        self.assertIsInstance(fields['error'], UpstreamFailure)
        self.assertNotIn('message', fields)
        self.assertNotIn('url', fields)

    def test_upload_failure_is_not_logged_as_completed(self):
        class FakeMedia:
            def __init__(self, *args, **kwargs): pass
            def size(self): return 42
        class Upload:
            calls = 0
            def next_chunk(self):
                self.calls += 1
                if self.calls == 1:
                    return types.SimpleNamespace(resumable_progress=7), None
                raise OSError('private path not included in diagnostics')
        drive = Mock()
        drive.files.return_value.create.return_value = Upload()
        ns, diag = isolate('_operation_start', '_operation_end', '_operation_failure',
                           'upload_file_to_drive', extra={
                               'get_gdrive_service': lambda: drive,
                               'get_or_create_downloads_folder': lambda: 'private-folder-id',
                               'mimetypes': __import__('mimetypes'), 'os': __import__('os'),
                               'active_downloads': {}, 'MediaFileUpload': FakeMedia, 'logger': Mock(),
                           })
        self.assertIsNone(ns['upload_file_to_drive']('/private/path', 'private-name', 'job'))
        events = [c.args[0] for c in diag.event.call_args_list]
        self.assertIn('BOLT_TRANSFER_UPLOAD_FAILED', events)
        self.assertNotIn('BOLT_TRANSFER_UPLOAD_COMPLETED', events)
        failed = next(c.kwargs for c in diag.event.call_args_list if c.args[0] == 'BOLT_TRANSFER_UPLOAD_FAILED')
        self.assertEqual(failed['bytes_transferred'], 7)
        self.assertEqual(failed['total_bytes'], 42)

    def test_stream_byte_counts_and_consumer_close(self):
        ns, diag = isolate('_drive_reader_generator', extra={'_release_drive_reader': Mock(), 'logger': Mock()})
        class Reader:
            file_id = 'private-id'
            pos = 0
            def __init__(self, chunks): self.chunks = iter(chunks)
            def read(self, remaining): return next(self.chunks, b'')
        complete = Reader([b'1234', b'56'])
        self.assertEqual(b''.join(ns['_drive_reader_generator'](complete, 6)), b'123456')
        call = diag.event.call_args
        self.assertEqual(call.args[0], 'BOLT_DRIVE_STREAM_BODY_COMPLETED')
        self.assertEqual(call.kwargs['bytes_transferred'], 6)
        self.assertEqual(call.kwargs['total_bytes'], 6)
        incomplete = Reader([b'12'])
        self.assertEqual(b''.join(ns['_drive_reader_generator'](incomplete, 6)), b'12')
        self.assertEqual(diag.event.call_args.args[0], 'BOLT_DRIVE_STREAM_BODY_INCOMPLETE')
        closed = Reader([b'12', b'3456'])
        generator = ns['_drive_reader_generator'](closed, 6)
        next(generator)
        generator.close()
        self.assertEqual(diag.event.call_args.args[0], 'BOLT_DRIVE_STREAM_BODY_CONSUMER_CLOSED')
        self.assertEqual(diag.event.call_args.kwargs['bytes_transferred'], 2)

    def test_range_error_contains_no_raw_header(self):
        ns, req, calls = fixture()
        req.headers = {'Range': f'bytes={N+1}-'}
        upstream = Mock(status_code=416, headers={'Content-Range': f'bytes */{N}', 'Content-Type':'video/mp4'})
        ns['_open_upstream'] = Mock(return_value=upstream)
        diag = Mock()
        ns['_bolt_diag'] = diag
        resp = ns['_stream_drive_response']('private-id')
        self.assertEqual(resp.status, 416)
        record = next(c for c in diag.event.call_args_list if c.args[0] == 'BOLT_DRIVE_STREAM_RANGE_UNSATISFIABLE')
        self.assertEqual(record.kwargs['status'], 416)
        self.assertEqual(record.kwargs['offset_bytes'], N+1)
        self.assertNotIn('Range', record.kwargs)

if __name__ == '__main__':
    unittest.main()
