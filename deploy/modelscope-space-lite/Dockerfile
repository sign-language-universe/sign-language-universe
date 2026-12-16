FROM python:3.10-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=7860 \
    PYTHONPATH=/app/packages/scoring-core:/app/services/scoring-api \
    SLU_ENABLE_HOLISTIC_WORKER=false \
    SLU_TEMPLATE_ROOT=/app/templates/holistic \
    SLU_SEMANTIC_PROFILE_JSON=/app/templates/sign_semantic_weights.json \
    SLU_SCORING_OUTPUT_ROOT=/tmp/sign-language-universe/scoring-api \
    SLU_VISIT_DB_PATH=/app/data/visits.sqlite3

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY packages/scoring-core /app/packages/scoring-core
COPY packages/shared-contracts /app/packages/shared-contracts
COPY services/scoring-api /app/services/scoring-api
COPY templates /app/templates
COPY README.md LICENSE NOTICE /app/

RUN python -m pip install --no-cache-dir --upgrade pip setuptools wheel \
    && python -m pip install --no-cache-dir \
      fastapi \
      uvicorn \
      pydantic \
      numpy \
    && python -m pip install --no-cache-dir -e /app/packages/scoring-core \
    && mkdir -p /tmp/sign-language-universe/scoring-api /tmp/sign-language-universe/logs /app/data

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:7860/api/scoring/health', timeout=3).read()" || exit 1

CMD ["sh", "-c", "exec uvicorn app.main:app --app-dir services/scoring-api --host 0.0.0.0 --port ${PORT:-7860}"]
