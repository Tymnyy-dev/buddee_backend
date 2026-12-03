"""HTTP-сервис Vosk: распознаёт короткие команды по грамматике.

PUT  /grammar/<id>   JSON-список фраз; сервис запоминает грамматику.
POST /recognize      PCM16 mono 16 кГц; заголовок X-Grammar-Id.
                     412, если грамматика с таким id не загружена.
GET  /health         {"status": "ok"}
"""

import json
import os
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from vosk import KaldiRecognizer, Model, SetLogLevel

SAMPLE_RATE = 16000
MAX_BODY = 2_000_000  # около 60 секунд PCM16
MODEL_PATH = os.environ.get("VOSK_MODEL", "/models/vosk")
HOST = os.environ.get("VOSK_HOST", "127.0.0.1")
PORT = int(os.environ.get("VOSK_PORT", "8082"))

SetLogLevel(-1)
model = Model(MODEL_PATH)
grammars: dict[str, str] = {}
# KaldiRecognizer не потокобезопасен, а распознавание короткое: один за раз.
lock = threading.Lock()


def recognize(grammar_id: str, pcm: bytes) -> str:
    with lock:
        recognizer = KaldiRecognizer(model, SAMPLE_RATE, grammars[grammar_id])
        recognizer.AcceptWaveform(pcm)
        return json.loads(recognizer.FinalResult()).get("text", "")


class Handler(BaseHTTPRequestHandler):
    def reply(self, status: int, body: dict | None = None):
        payload = json.dumps(body or {}).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def read_body(self) -> bytes | None:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > MAX_BODY:
            self.reply(413 if length > MAX_BODY else 400)
            return None
        return self.rfile.read(length)

    def do_GET(self):
        self.reply(200, {"status": "ok"}) if self.path == "/health" else self.reply(404)

    def do_PUT(self):
        match = re.fullmatch(r"/grammar/([0-9a-f]{1,64})", self.path)
        body = self.read_body() if match else None
        if not match:
            return self.reply(404)
        if body is None:
            return
        try:
            phrases = json.loads(body)
            if not isinstance(phrases, list) or not all(isinstance(p, str) for p in phrases):
                raise ValueError
        except ValueError:
            return self.reply(400)
        if len(grammars) >= 8 and match[1] not in grammars:
            grammars.pop(next(iter(grammars)))
        grammars[match[1]] = json.dumps(phrases, ensure_ascii=False)
        self.reply(200)

    def do_POST(self):
        if self.path != "/recognize":
            return self.reply(404)
        grammar_id = self.headers.get("X-Grammar-Id", "")
        pcm = self.read_body()
        if pcm is None:
            return
        if grammar_id not in grammars:
            return self.reply(412)
        self.reply(200, {"text": recognize(grammar_id, pcm[: len(pcm) // 2 * 2])})

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
