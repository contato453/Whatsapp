"""Transcrição de áudio no PRÓPRIO servidor do AZVCHAT (Whisper, via faster-whisper).

Existe para o escritório transcrever o áudio do cliente sem pagar a OpenAI por
minuto (decisão de 27/12/2026, depois do teste com 20 áudios reais). Quem chama é
a API (`apps/api/src/services/ai/local-transcriber.ts`), pela rede interna do
Docker: este serviço não publica porta nenhuma para fora.

Decisões que valem para qualquer mexida aqui:
- UM áudio por vez (trava `LOCK`). Com um processador e teto de memória, dois
  ao mesmo tempo só deixariam os dois mais lentos e dobrariam a memória.
- O modelo SAI da memória depois de `WHISPER_IDLE_UNLOAD_MINUTES` parado: são
  cerca de 2 GB que a VPS divide com o AZVCHAT, e de madrugada não há áudio.
  Voltar custa alguns segundos no primeiro áudio, porque o arquivo do modelo
  fica guardado no volume `/models`.
- Só a biblioteca padrão do Python além do Whisper: o áudio chega cru no corpo,
  e o vocabulário pela URL. Nada de conteúdo em log, como no resto da casa.
"""

import gc
import io
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

MODEL_NAME = os.environ.get("WHISPER_MODEL", "medium")
THREADS = int(os.environ.get("WHISPER_THREADS", "1"))
IDLE_SECONDS = float(os.environ.get("WHISPER_IDLE_UNLOAD_MINUTES", "30")) * 60
MAX_BYTES = int(os.environ.get("WHISPER_MAX_BYTES", str(25 * 1024 * 1024)))
PORT = int(os.environ.get("PORT", "9000"))

LOCK = threading.Lock()
STATE = {"model": None, "last_used": 0.0}


def log(event, **fields):
    print(json.dumps({"event": event, **fields}), flush=True)


def get_model():
    if STATE["model"] is None:
        from faster_whisper import WhisperModel

        started = time.time()
        STATE["model"] = WhisperModel(
            MODEL_NAME, device="cpu", compute_type="int8", cpu_threads=THREADS, download_root="/models"
        )
        log("model_loaded", model=MODEL_NAME, seconds=round(time.time() - started, 1))
    return STATE["model"]


def unload_when_idle():
    while True:
        time.sleep(60)
        # Sem esperar a trava: se está transcrevendo, não está parado.
        if not LOCK.acquire(blocking=False):
            continue
        try:
            if STATE["model"] is not None and time.time() - STATE["last_used"] > IDLE_SECONDS:
                STATE["model"] = None
                gc.collect()
                log("model_unloaded", model=MODEL_NAME)
        finally:
            LOCK.release()


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, body):
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if urlparse(self.path).path == "/health":
            self.reply(200, {"status": "ok", "model": MODEL_NAME, "loaded": STATE["model"] is not None})
        else:
            self.reply(404, {"error": "not_found"})

    def do_POST(self):
        url = urlparse(self.path)
        if url.path != "/transcribe":
            self.reply(404, {"error": "not_found"})
            return
        length = int(self.headers.get("content-length") or 0)
        if length <= 0:
            self.reply(400, {"error": "empty_audio"})
            return
        if length > MAX_BYTES:
            self.reply(413, {"error": "audio_too_large"})
            return
        audio = self.rfile.read(length)
        query = parse_qs(url.query)
        language = (query.get("language") or ["pt"])[0]
        prompt = (query.get("prompt") or [None])[0]
        try:
            with LOCK:
                started = time.time()
                model = get_model()
                segments, info = model.transcribe(
                    io.BytesIO(audio), language=language, beam_size=5, vad_filter=True, initial_prompt=prompt
                )
                text = " ".join(segment.text.strip() for segment in segments).strip()
                STATE["last_used"] = time.time()
                seconds = round(time.time() - started, 1)
            # Só tamanho e tempo — nunca o texto.
            log("transcribed", audio_seconds=round(info.duration, 1), seconds=seconds, chars=len(text))
            self.reply(200, {"text": text, "duration": info.duration, "model": MODEL_NAME, "seconds": seconds})
        except Exception as err:  # noqa: BLE001 — o motivo vai para o log, nunca o áudio
            log("transcribe_failed", error=type(err).__name__)
            self.reply(500, {"error": "transcribe_failed"})

    def log_message(self, *_args):
        # O log padrão do http.server escreveria a URL, e o vocabulário vai nela.
        return


if __name__ == "__main__":
    threading.Thread(target=unload_when_idle, daemon=True).start()
    log("listening", port=PORT, model=MODEL_NAME, threads=THREADS)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
