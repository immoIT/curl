# Run: python -m unittest discover -s tests -p test_stream_recovery.py
import diagnostics as _bolt_diag
import hashlib
import logging
import queue
import re
import threading
import time
import types
import unittest
from pathlib import Path

DATA = (bytes(range(251)) * (12 * 1024 * 1024 // 251 + 1))[:12 * 1024 * 1024]
N = len(DATA)
SOURCE = Path(__file__).resolve().parents[1] / 'py' / 'curl.py'
class Response:
    def __init__(self, body=(), status=200, headers=None):
        self.body, self.status, self.headers = body, status, headers or {}
class Upstream:
    def __init__(self, start, end, drop=None):
        self.start,self.end,self.drop=start,end,drop
        self.status_code=206
        self.headers={'Content-Type':'video/mp4','Content-Range':f'bytes {start}-{end-1}/{N}','Content-Length':str(end-start),'ETag':'abc'}
    def iter_content(self, chunk_size):
        for i in range(self.start,self.end,chunk_size):
            if self.drop is not None and i>=self.drop:
                raise OSError('mock Drive disconnected')
            yield DATA[i:min(i+chunk_size,self.end)]
    def close(self): pass

def fixture(drop_at=None, fail_forever=False):
    cfg=dict(max_range_bytes=4*1024*1024,chunk_size=256*1024,prefetch_queue_size=8,max_retries=3,retry_chunks=4)
    calls=[]
    req=types.SimpleNamespace(method='GET',headers={})
    def upstream(fid, headers, cfg):
        raw=headers['Range']; match=re.fullmatch(r'bytes=(\d+)-(\d*)',raw)
        start=int(match[1]); end=min(N,int(match[2])+1) if match[2] else N
        calls.append(raw)
        if fail_forever and len(calls)>1: return None
        scheduled = drop_at if isinstance(drop_at, list) else [drop_at]
        drop = scheduled[len(calls)-1] if len(calls)<=len(scheduled) else None
        return Upstream(start,end,drop)
    ns=dict(_bolt_diag=_bolt_diag,re=re,time=time,queue=queue,threading=threading,logger=logging.getLogger('mock-drive'),Response=Response,
            stream_with_context=lambda v:v,request=req,get_stream_config=lambda:cfg,_stream_auth_headers=lambda:{'Authorization':'mock'},
            _open_upstream=upstream,_get_stream_metadata=lambda _: {'size':str(N),'mimeType':'video/mp4','name':'sample.mp4'})
    text=SOURCE.read_text()
    start=text.index('def _parse_range_header(');end=text.index("@curl_bp.route('/stream/<filename>')",start)
    exec(compile('\n' * text[:start].count('\n') + text[start:end],str(SOURCE),'exec'),ns)
    return ns,req,calls

class StreamRecoveryTests(unittest.TestCase):
    def consume(self,ns,req):
        pos=0;digest=hashlib.sha256()
        while pos<N:
            req.headers={'Range':f'bytes={pos}-'}
            resp=ns['_stream_drive_response']('test')
            self.assertEqual(resp.status,206)
            body=b''.join(resp.body)
            self.assertEqual(len(body),int(resp.headers['Content-Length']))
            digest.update(body);pos+=len(body)
        self.assertEqual(digest.digest(),hashlib.sha256(DATA).digest())
    def test_persistent_reader(self):
        ns,req,calls=fixture()
        self.consume(ns,req)
        self.assertEqual(len(calls),1)
    def test_reconnect_without_corruption(self):
        for drop in [1024*1024,5*1024*1024,9*1024*1024]:
            with self.subTest(drop=drop):
                ns,req,calls=fixture(drop)
                self.consume(ns,req)
                self.assertEqual(len(calls),2)
    def test_three_disconnects_in_same_stream(self):
        ns,req,calls=fixture([1024*1024,5*1024*1024,9*1024*1024])
        self.consume(ns,req)
        self.assertEqual(len(calls),4)
    def test_failed_warm_reader_is_not_reused(self):
        ns,req,calls=fixture(drop_at=5*1024*1024,fail_forever=True)
        req.headers={'Range':'bytes=0-'}
        resp=ns['_stream_drive_response']('test')
        self.assertEqual(len(b''.join(resp.body)),4*1024*1024)
        reader=ns['_drive_readers'][0]
        deadline=time.monotonic()+6
        while not reader.upstream_failed and time.monotonic()<deadline: time.sleep(.05)
        self.assertTrue(reader.upstream_failed)
        self.assertIsNone(ns['_take_drive_reader']('test',4*1024*1024))
    def test_head_download_never_opens_stream(self):
        ns,req,calls=fixture(); req.method='HEAD'
        resp=ns['_stream_drive_response']('test',as_attachment=True)
        self.assertEqual(resp.status,200)
        self.assertEqual(resp.headers['Content-Length'],str(N))
        self.assertEqual(calls,[])
    def test_reader_limit_applies_after_release(self):
        ns,_,_=fixture()
        class Fake:
            def __init__(self,i):
                self.file_id='same';self.closed=False;self.in_use=True;self.finished=False;self.upstream_failed=False;self.pos=0;self.total=100;self.last_used=i
            def close(self): self.closed=True
        ns['_drive_readers'][:]=[Fake(i) for i in range(12)]
        for reader in list(ns['_drive_readers']): ns['_release_drive_reader'](reader,True)
        self.assertLessEqual(len(ns['_drive_readers']),ns['READER_MAX_PER_FILE'])
if __name__=='__main__': unittest.main()
