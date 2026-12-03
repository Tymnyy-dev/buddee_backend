"""HTTP-сервис GigaAM: распознаёт русскую речь.

POST /recognize   PCM16 mono 16 кГц (тело запроса) -> {"text": "..."}
GET  /health      {"status": "ok"}

Модель задаёт GIGAAM_MODEL (по умолчанию gigaam-v2-ctc); GIGAAM_PATH — каталог
с заранее скачанной ONNX-моделью (без него onnx-asr качает её из Hugging Face).
"""

import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import onnx_asr

SAMPLE_RATE = 16000
MAX_BODY = 2_000_000  # около 60 секунд PCM16
HOST = os.environ.get("GIGAAM_HOST", "127.0.0.1")
PORT = int(os.environ.get("GIGAAM_PORT", "8083"))
MODEL = os.environ.get("GIGAAM_MODEL", "gigaam-v2-ctc")
PATH = os.environ.get("GIGAAM_PATH") or None

model = onnx_asr.load_model(MODEL, PATH)
# Сессия ONNX Runtime общая: распознаём по одному запросу за раз.
lock = threading.Lock()


def recognize(pcm: bytes) -> str:
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    with lock:
        return str(model.recognize(samples, sample_rate=SAMPLE_RATE)).strip()


class Handler(BaseHTTPRequestHandler):
    def reply(self, status: int, body: dict | None = None):
        payload = json.dumps(body or {}, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        self.reply(200, {"status": "ok"}) if self.path == "/health" else self.reply(404)

    def do_POST(self):
        if self.path != "/recognize":
            return self.reply(404)
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > MAX_BODY:
            return self.reply(413 if length > MAX_BODY else 400)
        pcm = self.rfile.read(length)
        self.reply(200, {"text": recognize(pcm[: len(pcm) // 2 * 2])})

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
