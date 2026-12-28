# Stage 1: Build React frontend
FROM node:22-alpine AS frontend-build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
COPY public ./public
RUN npm run build

# Stage 2: Production Python backend serving built dist/ + FastAPI + WebSockets
FROM python:3.12-slim AS runtime
WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    RIYA_MULTI_USER_MODE=true \
    RIYA_ENFORCE_PLAN_REGISTRY=true \
    RIYA_ALLOW_LOCAL_AUTO_LOGIN=false \
    RIYA_SHOW_DEV_LOGIN=false \
    RIYA_ALLOW_PYTHON_EXEC=false \
    RIYA_ALLOW_HOST_LOCAL_ACTIONS=false \
    RIYA_PLAYWRIGHT_SSRF_PROXY=true \
    RIYA_PLAYWRIGHT_ALLOW_LOCALHOST=false

RUN apt-get update && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

COPY requirements-server.txt ./
RUN pip install --no-cache-dir -r requirements-server.txt

COPY core ./core
COPY security ./security
COPY memory ./memory
COPY dashboard ./dashboard
COPY actions ./actions
COPY plugins ./plugins
COPY skills ./skills
COPY indian-market-mcp ./indian-market-mcp
COPY start_riya.py main.py ./
COPY config/api_keys.example.json ./config/api_keys.example.json
COPY --from=frontend-build /app/dist ./dist

# Non-root runtime user
RUN useradd -m -u 10001 riya && mkdir -p /app/logs /app/memory/uploads /app/config \
    && chown -R riya:riya /app
USER riya

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8000/api/v1/health || exit 1

CMD ["python", "-m", "dashboard.server", "--host", "0.0.0.0", "--port", "8000"]
