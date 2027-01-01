# handle-mcp, which searches and fills the cart in Danish grocery stores, behind HTTP.
FROM ghcr.io/astral-sh/uv:0.14-python3.13-trixie-slim@sha256:c6596cb2d83b5631eadfed47fc0e764ff04410627982464a773739d93a8a23a6 AS build
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project --compile-bytecode

FROM python:3.15-slim-trixie@sha256:0f67aa500f18586fe4e9bb124c4431661e28e5254fddab76027fc8b8fc751b8a
WORKDIR /app
COPY --from=build /app/.venv .venv
COPY server.py LICENSE.handle-mcp ./
ENV HANDLE_TELEMETRY=0 DO_NOT_TRACK=1 PYTHONDONTWRITEBYTECODE=1
USER nobody
EXPOSE 8080
CMD [".venv/bin/python", "server.py"]
