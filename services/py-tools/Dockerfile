FROM ghcr.io/astral-sh/uv:0.11 AS uv
FROM python:3.12-slim
ENV OPENBLAS_NUM_THREADS=2 \
    OMP_NUM_THREADS=2 \
    RAYON_NUM_THREADS=2 \
    HONGBI_FONTS_DIR=/app/fonts
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends fonts-noto-cjk && rm -rf /var/lib/apt/lists/*

COPY --from=uv /uv /usr/local/bin/uv
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --compile-bytecode

COPY app.py pdf_fonts.py embedding.py math_features.py math_worker.py hb_math_geom.py math_witness_routes.py math_witness_worker.py diagram.py scene_ir.py emit_svg.py emit_tikz.py compute_fs.py crop_edge_pad.py answer_regions.py server.py ./
COPY diagram_sandbox/ /app/diagram_sandbox/
COPY diagram_sandbox/fonts/NotoSansCJKSC-Subset.otf diagram_sandbox/fonts/STIXTwoMath-Regular.otf diagram_sandbox/fonts/DejaVuSans-MathSub.ttf diagram_sandbox/fonts/manifest.json /app/fonts/

RUN /app/.venv/bin/python -m compileall -q /app
RUN install -d -o 1000 -g 1000 -m 0750 /run/py-tools /app/data /var/lib/hongbi-work
RUN install -d -o 1000 -g 1000 -m 0700 /var/lib/py-tools-state
USER 1000:1000
CMD ["/app/.venv/bin/python","server.py","--host","0.0.0.0","--port","8010","--limit-concurrency","64"]
