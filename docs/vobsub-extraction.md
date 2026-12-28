# VobSub extraction and offline OCR

The existing `extract_subs_manual` task now offers embedded DVD_SUBTITLE tracks when FFmpeg and MKVToolNix are present. Text tracks continue to use SRT. A bitmap track's `formats` field advertises `vobsub` and, if its identified language has an installed OCR model and the local decoder, `srt_ocr`. The `confirm_sub_extraction` socket event accepts `selected_indices` and an optional `subtitle_formats` object keyed by stringified track index. Legacy clients default to the first advertised format.

* `vobsub`: losslessly remux the selected bitmap stream into temporary subtitle-only Matroska, then use mkvextract to obtain the original matching IDX+SUB pair.
* `srt_ocr`: keep the original pair and locally recognize every nonempty bitmap cue using the pinned PyAV and Pillow libraries and Tesseract. OCR is approximate; the user may need to correct mistakes. If any cue cannot be recognized or timing is incomplete, retain the original pair and emit an explicit `download_complete.warning`; never emit an empty or silently partial SRT. No external OCR service or user subtitle data is transmitted for OCR.
* Files are created in the precisely resolved parent folder of the video with inherited permissions (no permissions API call). Name conflicts receive a shared suffix for pair compatibility. Existing files are never overwritten. Individual Drive uploads can fail; the completion warning explicitly reports any incomplete pair.
* Original bitmap tracks are exposed as downloadable files in the existing library, not as text subtitles in the player's text-track parser. OCR SRT is a normal text subtitle.

Runtime dependencies: Docker Debian packages mkvtoolnix, tesseract-ocr and language packs eng, hin, tam, tel; Python `av==15.1.0` and `Pillow==11.3.0`. Language options are advertised only if the relevant Tesseract model is actually installed; PGS/DVB image subtitles are not enabled. Test English OCR was run with Tesseract locally; Hindi/Tamil/Telugu OCR remains unverified until real-language synthetic fixtures can be tested. New packages add image size and rebuild time; no live deployment is implied by this branch.

Run the integration suite with those dependencies installed:
```sh
python -m unittest discover -s tests -p test_bitmap_subtitles.py -v
```

The test suite authors its own DVD SPU fixture, round-trips through FFmpeg and MKVToolNix, OCRs TEST CAPTION with preserved 00:00:01,000 to 00:00:02,991 timing, tests actual mixed bitmap/text extraction entry points against a local HTTP server, and mocks the Google Drive task boundary. No user media or live server is used. Limits: four bitmap tracks per extraction task, <64 MiB per bitmap intermediate or output file, 45 minutes for extraction, 5,000 cues, 2 million pixels per OCR rectangle, 12 seconds per OCR subprocess, 15 minutes per track, cancellation checked throughout.
