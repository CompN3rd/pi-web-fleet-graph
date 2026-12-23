# Optional CPU smoke test. Only image builds can download model weights.
FROM ollama/ollama:0.6.8
ENV OLLAMA_HOST=127.0.0.1:11434 OLLAMA_MODELS=/lab-models OLLAMA_NUM_PARALLEL=1 OLLAMA_NO_CLOUD=1
RUN set -eu; mkdir -p /lab-models /lab-home; \
    ollama serve > /tmp/server.log 2>&1 & pid=$!; \
    sleep 3; ollama pull all-minilm >/tmp/embed.log 2>&1 || { tail -c 500 /tmp/embed.log; exit 1; }; \
    ollama pull qwen2.5:1.5b >/tmp/model.log 2>&1 || { tail -c 500 /tmp/model.log; exit 1; }; \
    kill "$pid"; wait "$pid" || true; chown -R 1000:1000 /lab-models /lab-home
ENV HOME=/lab-home
USER 1000:1000
