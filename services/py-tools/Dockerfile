FROM ghcr.io/astral-sh/uv:0.11 AS uv
FROM python:3.12-slim
ENV OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2
WORKDIR /app
COPY --from=uv /uv /usr/local/bin/uv
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev
COPY app.py math_worker.py diagram.py scene_ir.py emit_svg.py emit_tikz.py compute_fs.py server.py ./
RUN install -d -o 1000 -g 1000 -m 0750 /run/py-tools /app/data /var/lib/hongbi-work
USER 1000:1000
CMD ["/app/.venv/bin/python","server.py","--host","0.0.0.0","--port","8010","--limit-concurrency","64"]
