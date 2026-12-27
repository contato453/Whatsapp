# Whisper do próprio servidor (ver server.py). Imagem separada da API de
# propósito: o modelo ocupa cerca de 2 GB e um processador enquanto transcreve,
# e aqui ele roda com teto de memória e prioridade baixa (ver o compose).
FROM python:3.11-slim
RUN pip install --no-cache-dir "faster-whisper>=1.1,<2"
WORKDIR /app
COPY server.py .
ENV PYTHONUNBUFFERED=1
EXPOSE 9000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:9000/health',timeout=4)" || exit 1
CMD ["python", "-u", "server.py"]
