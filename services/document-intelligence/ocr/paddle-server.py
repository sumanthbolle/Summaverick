#!/usr/bin/env python3
"""
PaddleOCR sidecar for the Summaverick document engine.

The TypeScript engine never runs OCR itself; it POSTs raster pages to an OCR
service and gets back lines with boxes. This is that service for the
PaddleOCR family. Point the app at it with DOCINT_OCR_URL, in local dev and in
production (where it runs on the self-hosted model server, behind Cloudflare
Access, never reached from the browser).

Contract (matches ocr.ts runOcr):
  POST /  body: raw image or PDF bytes
          headers: x-file-kind: pdf|jpg|png   x-pages: 1,2  (optional, PDF)
  200  -> { "engine": str,
            "pages": [ { "page": int, "width": int, "height": int,
                         "lines": [ { "text": str, "confidence": float,
                                      "box": [x, y, w, h] } ] } ] }

Engine: PP-OCR via rapidocr-onnxruntime (CPU, cross-platform, no GPU, no Paddle
framework). Needs Python 3.11 or 3.12 (onnxruntime/rapidocr publish no wheels
for 3.13+). A GPU host can swap RAPID for the PaddleOCR-VL pipeline behind the
same contract; nothing in the app changes.

  python3.12 -m venv .venv-ocr && . .venv-ocr/bin/activate
  pip install rapidocr-onnxruntime onnxruntime pymupdf
  python paddle-server.py 8900         # http://127.0.0.1:8900
"""
import io
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from rapidocr_onnxruntime import RapidOCR

try:
    import pymupdf  # PDF rasterisation
except ImportError:
    import fitz as pymupdf  # older name

ENGINE = "PP-OCR (rapidocr-onnxruntime)"
OCR = RapidOCR()
DPI = 200


def _bbox(poly):
    xs = [p[0] for p in poly]
    ys = [p[1] for p in poly]
    x, y = min(xs), min(ys)
    return [float(x), float(y), float(max(xs) - x), float(max(ys) - y)]


def _ocr_image(png_bytes, page_no):
    import numpy as np
    from PIL import Image

    im = Image.open(io.BytesIO(png_bytes)).convert("RGB")
    result, _ = OCR(np.array(im))
    lines = []
    for item in result or []:
        poly, text, score = item[0], item[1], item[2]
        lines.append({"text": text, "confidence": float(score), "box": _bbox(poly)})
    return {"page": page_no, "width": im.width, "height": im.height, "lines": lines}


def ocr_bytes(data, kind, pages):
    if kind == "pdf":
        doc = pymupdf.open(stream=data, filetype="pdf")
        want = pages or list(range(1, doc.page_count + 1))
        out = []
        for pno in want:
            pix = doc[pno - 1].get_pixmap(dpi=DPI)
            out.append(_ocr_image(pix.tobytes("png"), pno))
        return out
    return [_ocr_image(data, 1)]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # keep logs quiet; no document content in logs
        pass

    def do_GET(self):
        if self.path == "/health":
            self._send(200, {"ok": True, "engine": ENGINE})
        else:
            self._send(404, {"error": "POST image or PDF bytes to /"})

    def do_POST(self):
        try:
            n = int(self.headers.get("content-length", 0))
            data = self.rfile.read(n)
            kind = (self.headers.get("x-file-kind") or "png").lower()
            pg = self.headers.get("x-pages")
            pages = [int(x) for x in pg.split(",")] if pg else None
            result = ocr_bytes(data, kind, pages)
            self._send(200, {"engine": ENGINE, "pages": result})
        except Exception as e:  # never leak document text in the error
            self._send(500, {"error": type(e).__name__})

    def _send(self, code, body):
        payload = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8900
    print(f"{ENGINE} listening on http://127.0.0.1:{port}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
