# OCR engines

The TypeScript engine does not OCR in-process. For a raster page (scanned PDF,
photo) it calls an OCR engine and gets back lines with boxes (`src/ocr.ts`,
`OcrResult`). Two engines plug in behind the same contract:

| Engine | How it is selected | Where it runs |
|---|---|---|
| **Apple Vision** (`bin/vision-ocr`, `vision-ocr.swift`) | default on macOS when no URL is set | macOS model server / dev machine |
| **HTTP service** (PaddleOCR sidecar, or any engine) | `DOCINT_OCR_URL` is set | localhost in dev; self-hosted model server in production |

When `DOCINT_OCR_URL` is set it takes priority. The app POSTs the raw bytes and
reads back `{ engine, pages: [{ page, width, height, lines: [{ text, confidence,
box: [x,y,w,h] }] }] }`. The engine is never reached from the browser.

## Run the PaddleOCR sidecar (`paddle-server.py`)

PP-OCR via `rapidocr-onnxruntime` — CPU, cross-platform, no GPU, no PaddlePaddle
framework. **Needs Python 3.11 or 3.12** (onnxruntime/rapidocr publish no wheels
for 3.13+, and PaddlePaddle none for 3.14/3.15).

```sh
python3.12 -m venv .venv-ocr && . .venv-ocr/bin/activate
pip install rapidocr-onnxruntime onnxruntime pymupdf pillow numpy
python paddle-server.py 8900            # http://127.0.0.1:8900
```

Point the app at it (local `.dev.vars`, or the Worker env in production):

```
DOCINT_OCR_URL=http://127.0.0.1:8900
```

## PaddleOCR-VL (the heavy model)

`PaddleOCR-VL-1.6` (0.9B, ERNIE4.5) is a GPU-first document-parsing model: its
vision encoder needs CUDA kernels, so it does not run on a Mac CPU. Serve it on a
Linux GPU host with the official stack (`paddleocr genai_server --backend vllm`),
wrap it in the same `/` contract as `paddle-server.py`, and set `DOCINT_OCR_URL`
to it. Nothing in the app changes — it is the same HTTP provider. Use it where the
documents are hard (tables, skew, photographs, Chinese); PP-OCR above covers the
common scanned forms.
