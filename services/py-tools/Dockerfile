FROM ghcr.io/astral-sh/uv:0.11 AS uv
FROM python:3.12-slim
ENV OPENBLAS_NUM_THREADS=2 \
    OMP_NUM_THREADS=2 \
    RAYON_NUM_THREADS=2 \
    HONGBI_FONTS_DIR=/app/fonts
WORKDIR /app

# Install STIX Two Math font (Debian fonts-stix) into static /app/fonts and clean apt cache
RUN apt-get update && \
    apt-get install -y --no-install-recommends fonts-stix && \
    mkdir -p /app/fonts && \
    cp /usr/share/fonts/opentype/stix/STIXTwoMath-Regular.otf /app/fonts/STIXTwoMath-Regular.otf 2>/dev/null || \
    cp "$(find /usr/share/fonts -iname '*STIX*Math*.otf' | head -n 1)" /app/fonts/STIXTwoMath-Regular.otf && \
    apt-get purge -y --auto-remove && \
    rm -rf /var/lib/apt/lists/*

COPY --from=uv /uv /usr/local/bin/uv
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --compile-bytecode

COPY app.py math_worker.py diagram.py scene_ir.py emit_svg.py emit_tikz.py compute_fs.py answer_regions.py server.py ./
COPY diagram_sandbox/ /app/diagram_sandbox/
COPY diagram_sandbox/fonts/NotoSansCJKSC-Subset.otf /app/fonts/NotoSansCJKSC-Subset.otf

RUN /app/.venv/bin/python -m compileall -q /app
RUN install -d -o 1000 -g 1000 -m 0750 /run/py-tools /app/data /var/lib/hongbi-work
USER 1000:1000
CMD ["/app/.venv/bin/python","server.py","--host","0.0.0.0","--port","8010","--limit-concurrency","64"]
