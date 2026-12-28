"""Bounded, local VobSub extraction and optional bitmap OCR.

Only subtitle-only Matroska intermediates are decoded here; the caller controls
the authenticated media input, temporary directory, and Drive destination.
"""
import csv
import io
import math
import os
from pathlib import Path
from functools import lru_cache
import re
import shutil
import subprocess
import time

MAX_BITMAP_BYTES = 64 * 1024 * 1024
MAX_BITMAP_CUES = 5000
MAX_IMAGE_PIXELS = 2_000_000
MAX_BITMAP_TRACKS = 4
OCR_SECONDS = 900
SUPPORTED_OCR_LANGS = {"ENG": "eng", "HIN": "hin", "TAM": "tam", "TEL": "tel"}


class BitmapSubtitleError(RuntimeError):
    pass


class BitmapSubtitleCancelled(BitmapSubtitleError):
    pass


def _check_cancel(cancelled):
    if cancelled():
        raise BitmapSubtitleCancelled("Subtitle extraction cancelled")


@lru_cache(maxsize=1)
def installed_ocr_languages():
    if not shutil.which("tesseract"):
        return frozenset()
    try:
        from av.subtitles.codeccontext import SubtitleCodecContext
        from PIL import Image
        result = subprocess.run(
            ["tesseract", "--list-langs"], capture_output=True, text=True,
            check=True, timeout=5
        )
        # Require the pinned PyAV subtitle API used below.
        if not hasattr(SubtitleCodecContext, "decode2"):
            return frozenset()
        return frozenset(line.strip() for line in result.stdout.splitlines()[1:]
                         if re.fullmatch(r"[a-z]{3}", line.strip()))
    except Exception:
        return frozenset()


def bitmap_formats(lang):
    if not shutil.which("mkvextract"):
        return []
    result = ["vobsub"]
    if SUPPORTED_OCR_LANGS.get(str(lang).upper()) in installed_ocr_languages():
        result.append("srt_ocr")
    return result


def normalize_selected_format(track, requested):
    available = track.get("formats") or ["srt"]
    if requested in available:
        return requested
    if requested is None or requested == "":
        return available[0]
    raise BitmapSubtitleError("Requested subtitle format is unavailable")


def _run_process(args, cancelled, timeout, *, payload=None, capture=False, watch_paths=()):
    _check_cancel(cancelled)
    # No shell and no credential-containing command logging. Child stdin is
    # a single, bounded input image (OCR only); output is limited by timeout.
    proc = subprocess.Popen(
        args, stdin=subprocess.PIPE if payload is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env={**os.environ, "OMP_THREAD_LIMIT": "1"},
    )
    deadline = time.monotonic() + timeout
    try:
        first = True
        while True:
            _check_cancel(cancelled)
            if any(p.exists() and p.stat().st_size >= MAX_BITMAP_BYTES for p in watch_paths):
                raise BitmapSubtitleError("Bitmap subtitle output exceeds safe limits")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise BitmapSubtitleError("Subtitle processing timed out")
            try:
                out, _ = proc.communicate(input=payload if first else None,
                                          timeout=min(0.5, remaining))
                break
            except subprocess.TimeoutExpired:
                first = False
        if proc.returncode:
            raise BitmapSubtitleError("Subtitle processing tool failed")
        if capture and len(out) > 1024 * 1024:
            raise BitmapSubtitleError("OCR output exceeds safe limits")
        return out if capture else b""
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=3)


def extract_original_pair(mks_path, cancelled=lambda: False):
    """Extract both original files with identical basenames, never half a pair."""
    source = Path(mks_path)
    if (source.suffix.lower() != ".mks" or not source.is_file()
            or not 0 < source.stat().st_size < MAX_BITMAP_BYTES):
        raise BitmapSubtitleError("Invalid or oversized bitmap subtitle intermediate")
    idx = source.with_suffix(".idx")
    sub = source.with_suffix(".sub")
    if idx.exists() or sub.exists():
        raise BitmapSubtitleError("Refusing to overwrite existing subtitle pair")
    complete = False
    try:
        _run_process(["mkvextract", str(source), "tracks", f"0:{idx}"],
                     cancelled, 120, watch_paths=(idx, sub))
        if not all(p.is_file() and 0 < p.stat().st_size < MAX_BITMAP_BYTES for p in (idx, sub)):
            raise BitmapSubtitleError("Incomplete or oversized VobSub pair")
        with idx.open("rb") as stream:
            if not stream.read(128).startswith(b"# VobSub index file"):
                raise BitmapSubtitleError("Invalid VobSub index")
        complete = True
        return [str(idx), str(sub)]
    finally:
        if not complete:
            idx.unlink(missing_ok=True)
            sub.unlink(missing_ok=True)


def _ocr_rect(rect, lang, cancelled, deadline):
    """Try glyph-color isolation masks instead of trusting a particular DVD palette."""
    from PIL import Image, ImageOps
    width, height = int(rect.width), int(rect.height)
    if not (width > 0 and height > 0 and width * height <= MAX_IMAGE_PIXELS):
        raise BitmapSubtitleError("Bitmap subtitle rectangle too large")
    if not rect.planes:
        raise BitmapSubtitleError("Bitmap subtitle data unavailable")
    data = bytes(rect.planes[0])
    if len(data) != width * height:
        raise BitmapSubtitleError("Unsupported bitmap storage layout")
    image = Image.frombytes("L", (width, height), data)
    hist = image.histogram()
    colors = [i for i, count in enumerate(hist) if count]
    if len(colors) < 2 or len(colors) > 4:
        raise BitmapSubtitleError("Unsupported bitmap palette")
    border = list(data[:width]) + list(data[-width:])
    border += list(data[::width]) + list(data[width-1::width])
    bg = max(colors, key=lambda c: (border.count(c), hist[c]))
    candidates = [{c} for c in colors if c != bg and hist[c] >= 4]
    if len(candidates) > 1:
        candidates.append(set(colors) - {bg})
    best = None
    for selected in candidates:
        _check_cancel(cancelled)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise BitmapSubtitleError("Bitmap OCR exceeded its time limit")
        mask = image.point([0 if c in selected else 255 for c in range(256)])
        # Crop white margins, upscale low-resolution subtitles and add a border.
        bbox = ImageOps.invert(mask).getbbox()
        if not bbox:
            continue
        mask = mask.crop(bbox)
        factor = min(3.0, math.sqrt(MAX_IMAGE_PIXELS / (mask.width * mask.height)))
        if factor > 1.0:
            mask = mask.resize((max(1, int(mask.width * factor)),
                                max(1, int(mask.height * factor))),
                               Image.Resampling.LANCZOS)
        mask = ImageOps.expand(mask, border=12, fill=255)
        buffer = io.BytesIO()
        mask.save(buffer, "PNG")
        raw = _run_process(["tesseract", "stdin", "stdout", "-l", lang, "--psm", "6", "tsv"],
                           cancelled, min(12, remaining), payload=buffer.getvalue(), capture=True)
        lines = {}
        conf = []
        for row in csv.DictReader(io.StringIO(raw.decode("utf-8", errors="replace")), delimiter="\t"):
            word = (row.get("text") or "").strip()
            try:
                confidence = float(row.get("conf", "-1"))
            except ValueError:
                continue
            if word and confidence >= 0:
                key = tuple(row.get(k) for k in ("page_num", "block_num", "par_num", "line_num"))
                lines.setdefault(key, []).append(word)
                conf.append(confidence)
        if not conf:
            continue
        recognized = "\n".join(" ".join(words) for words in lines.values()).strip()
        score = sum(conf) / len(conf)
        if not recognized or score < 25:
            continue
        if best is None or score > best[0]:
            best = (score, recognized)
    if best is None:
        raise BitmapSubtitleError("At least one subtitle cue could not be recognized")
    return best[1]


def _srt_time(ms):
    ms = max(0, int(ms))
    hh, remainder = divmod(ms, 3600000)
    mm, remainder = divmod(remainder, 60000)
    ss, msec = divmod(remainder, 1000)
    return f"{hh:02}:{mm:02}:{ss:02},{msec:03}"


def convert_bitmap_to_srt(mks_path, lang_code, cancelled=lambda: False):
    """Locally OCR every nonempty bitmap cue, preserving decoder timing.

    Any unrecognized cue fails conversion; no fabricated text, partial success,
    or silently empty SRT. Caller retains the original IDX+SUB pair.
    """
    lang = SUPPORTED_OCR_LANGS.get(str(lang_code).upper())
    if lang not in installed_ocr_languages():
        raise BitmapSubtitleError("OCR is not available for this track language")
    import av
    source = Path(mks_path)
    target = source.with_suffix(".ocr.srt")
    pending = source.with_suffix(".ocr.srt.part")
    if target.exists() or pending.exists():
        raise BitmapSubtitleError("Refusing to overwrite existing OCR output")
    if not source.is_file() or not 0 < source.stat().st_size < MAX_BITMAP_BYTES:
        raise BitmapSubtitleError("Invalid bitmap subtitle intermediate")
    deadline = time.monotonic() + OCR_SECONDS
    count = 0
    try:
        with av.open(str(source)) as container, pending.open("x", encoding="utf-8") as output:
            streams = container.streams.subtitles
            if len(streams) != 1 or streams[0].codec_context.name not in {"dvdsub", "dvd_subtitle"}:
                raise BitmapSubtitleError("Expected exactly one DVD bitmap subtitle stream")
            stream = streams[0]
            for packet in container.demux(stream):
                _check_cancel(cancelled)
                if time.monotonic() >= deadline:
                    raise BitmapSubtitleError("Bitmap OCR exceeded its time limit")
                if packet.pts is None or packet.size <= 0:
                    continue
                subtitle = stream.codec_context.decode2(packet)
                if subtitle is None or not subtitle.rects:
                    continue
                count += 1
                if count > MAX_BITMAP_CUES:
                    raise BitmapSubtitleError("Bitmap track has too many subtitle cues for OCR")
                base_ms = int(round(float(packet.pts * packet.time_base) * 1000))
                start = max(0, base_ms + int(subtitle.start_display_time))
                end = base_ms + int(subtitle.end_display_time)
                if end <= start or end - start > 120000:
                    raise BitmapSubtitleError("Bitmap cue timing is incomplete")
                ordered = sorted(subtitle.rects, key=lambda rect: (rect.y, rect.x))
                texts = [_ocr_rect(rect, lang, cancelled, deadline) for rect in ordered]
                output.write(f"{count}\n{_srt_time(start)} --> {_srt_time(end)}\n"
                             + "\n".join(texts) + "\n\n")
                if output.tell() > MAX_BITMAP_BYTES:
                    raise BitmapSubtitleError("OCR output exceeds safe limits")
        if count == 0:
            raise BitmapSubtitleError("No bitmap cues were recognized")
        pending.rename(target)
        return str(target)
    finally:
        pending.unlink(missing_ok=True)


def bitmap_outputs(mks_path, requested, lang, cancelled=lambda: False):
    """Return output files and an explicit warning if OCR falls back to originals."""
    originals = extract_original_pair(mks_path, cancelled)
    if requested == "vobsub":
        return originals, None
    if requested != "srt_ocr":
        raise BitmapSubtitleError("Invalid bitmap subtitle format")
    try:
        converted = convert_bitmap_to_srt(mks_path, lang, cancelled)
        return originals + [converted], None
    except BitmapSubtitleCancelled:
        raise
    except Exception:
        return originals, "OCR could not complete; original IDX+SUB files were retained."


def unique_artifact_names(paths, existing_names):
    """Allocate pair-safe, non-overwriting names for a single upload batch."""
    taken = {str(name).casefold() for name in existing_names}
    groups = {}
    for path in paths:
        name = Path(path).name
        stem = name[:-8] if name.lower().endswith(".ocr.srt") else Path(name).stem
        suffix = name[len(stem):]
        groups.setdefault(stem, []).append((path, suffix))
    result = {}
    for stem, artifacts in groups.items():
        for attempt in range(1, 10001):
            candidate = stem if attempt == 1 else f"{stem}_{attempt}"
            proposed = [f"{candidate}{suffix}" for _, suffix in artifacts]
            if not any(name.casefold() in taken for name in proposed):
                result.update((path, name) for (path, _), name in zip(artifacts, proposed))
                taken.update(name.casefold() for name in proposed)
                break
        else:
            raise BitmapSubtitleError("Could not find unused subtitle filename")
    return result
