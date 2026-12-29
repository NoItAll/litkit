# litkit frontend image (litdesk + CLI + offline Docling/Tesseract; no OpenCode, no secrets; Node build-time only).
ARG BASE=ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd
ARG NODE_BASE=node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400

FROM ${NODE_BASE} AS ui-builder
WORKDIR /ui
ENV NG_CLI_ANALYTICS=false \
    DO_NOT_TRACK=1 \
    npm_config_audit=false \
    npm_config_fund=false \
    npm_config_update_notifier=false
COPY ui/package.json ui/package-lock.json /ui/
RUN npm ci --ignore-scripts --legacy-peer-deps
COPY ui/ /ui/
RUN NPM_CONFIG_OFFLINE=true ./node_modules/.bin/ng build --configuration=production --source-map=false

FROM ${BASE} AS base
RUN set -eu; DEBIAN_FRONTEND=noninteractive apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get upgrade -y; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3; \
    rm -rf /var/lib/apt/lists/*

FROM base AS gate
COPY docker/gate.py /app/docker/gate.py
RUN chmod 755 /app /app/docker && chmod 644 /app/docker/gate.py
USER 65534:65534
ENTRYPOINT ["/usr/bin/python3", "-I", "-S", "/app/docker/gate.py"]

FROM base AS builder
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HF_HUB_DISABLE_TELEMETRY=1 \
    HF_HUB_DISABLE_XET=1 \
    USE_HUB_KERNELS=NO \
    DO_NOT_TRACK=1 \
    TORCH_COMPILE_DISABLE=1 \
    DOCLING_SECURITY_REFUSE_UNPINNED_REMOTE_CODE=1

# Default WITH_DOCLING=1 bakes offline Docling (layout + TableFormer) + Tesseract (no EasyOCR/RapidOCR/local VLM);
# its wheels are hash-locked too (requirements-docling.txt); pass --no-docling for pypdfium2-only.
ARG WITH_DOCLING=1
RUN set -eu; DEBIAN_FRONTEND=noninteractive apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3-venv ca-certificates; \
    rm -rf /var/lib/apt/lists/*

# Hash-locked wheels only: requirements.txt, and for Docling its superset requirements-docling.txt (CPU PyTorch).
COPY requirements.txt /tmp/requirements.txt
RUN set -eu; python3 -m venv /opt/venv; /opt/venv/bin/pip install --no-cache-dir --only-binary=:all: --require-hashes -r /tmp/requirements.txt
COPY requirements-docling.txt /tmp/requirements-docling.txt
RUN set -eu; mkdir -p /opt/docling-models; if [ "$WITH_DOCLING" = 1 ]; then \
      /opt/venv/bin/pip install --no-cache-dir --only-binary=:all: --require-hashes -r /tmp/requirements-docling.txt; \
      /opt/venv/bin/python -c 'import importlib.util as u; assert not any(u.find_spec(x) for x in ("rapidocr", "easyocr", "pymupdf", "fitz")); from docling.pipeline.standard_pdf_pipeline import StandardPdfPipeline; from docling_ibm_models.tableformer.data_management.tf_predictor import TFPredictor'; \
      /opt/venv/bin/python -c 'from huggingface_hub import snapshot_download; snapshot_download("docling-project/docling-layout-heron", revision="8f39ad3c0b4c58e9c2d2c84a38465abf757272d8", local_dir="/opt/docling-models/docling-project--docling-layout-heron", allow_patterns=["*.json", "*.safetensors"]); snapshot_download("docling-project/docling-models", revision="fc0f2d45e2218ea24bce5045f58a389aed16dc23", local_dir="/opt/docling-models/docling-project--docling-models", allow_patterns=["model_artifacts/tableformer/accurate/*.json", "model_artifacts/tableformer/accurate/*.safetensors"])'; \
      rm -rf /opt/docling-models/*/.cache; \
      /opt/venv/bin/python -c 'from pathlib import Path; bad = [str(p) for p in Path("/opt/docling-models").rglob("*") if p.is_file() and p.suffix.lower() not in (".json", ".safetensors")]; assert not bad, bad'; \
      HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 DOCLING_ARTIFACTS_PATH=/opt/docling-models /opt/venv/bin/python -c 'from pathlib import Path; from docling.datamodel.pipeline_options import PdfPipelineOptions; base = Path("/opt/docling-models"); opts = PdfPipelineOptions(artifacts_path=base, enable_remote_services=False, allow_external_plugins=False); assert opts.artifacts_path.is_dir(); dirs = [base / "docling-project--docling-layout-heron", base / "docling-project--docling-models/model_artifacts/tableformer/accurate"]; assert all(list(d.glob("*.safetensors")) and list(d.glob("*.json")) for d in dirs), dirs'; \
    fi; \
    chmod -R a+rX,go-w /opt/docling-models; \
    rm -rf /tmp/requirements.txt /tmp/requirements-docling.txt /opt/venv/bin/pip* /opt/venv/lib/python*/site-packages/pip*

FROM base
ARG WITH_DOCLING=1
RUN set -eu; \
    if [ "$WITH_DOCLING" = 1 ]; then \
      DEBIAN_FRONTEND=noninteractive apt-get update; \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        tesseract-ocr tesseract-ocr-eng tesseract-ocr-deu tesseract-ocr-fra tesseract-ocr-spa tesseract-ocr-osd; \
      rm -rf /var/lib/apt/lists/*; \
    fi

COPY --from=builder /opt/venv /opt/venv
COPY --from=builder /opt/docling-models /opt/docling-models

# Non-root user matching host UID/GID (0 -> 1000) so mounted vault files keep host ownership.
ARG HOST_UID=1000 HOST_GID=1000
RUN set -eu; uid="$HOST_UID"; gid="$HOST_GID"; [ "$uid" != 0 ] || uid=1000; [ "$gid" != 0 ] || gid=1000; \
    userdel -r ubuntu 2>/dev/null || true; groupdel ubuntu 2>/dev/null || true; \
    getent group "$gid" >/dev/null || groupadd -g "$gid" litkit; \
    useradd -o -m -u "$uid" -g "$gid" -s /bin/bash litkit; \
    mkdir -p /home/litkit/.local/share /home/litkit/.local/state /home/litkit/.local/cache \
        /home/litkit/.local/config; \
    chown -R "$uid:$gid" /home/litkit

ENV HOME=/home/litkit \
    PATH=/opt/venv/bin:$PATH \
    LITKIT_PYTHON=/opt/venv/bin/python \
    LITDESK_AGENT_URL=http://host.docker.internal:4096 \
    XDG_DATA_HOME=/home/litkit/.local/share \
    XDG_STATE_HOME=/home/litkit/.local/state \
    XDG_CACHE_HOME=/home/litkit/.local/cache \
    XDG_CONFIG_HOME=/home/litkit/.local/config \
    HISTFILE=/home/litkit/.local/state/bash_history \
    PYTHON_HISTORY=/home/litkit/.local/state/python_history \
    HF_HOME=/home/litkit/.local/cache/huggingface \
    TORCH_HOME=/home/litkit/.local/cache/torch \
    DOCLING_CACHE_DIR=/home/litkit/.local/cache/docling \
    MPLCONFIGDIR=/home/litkit/.local/config/matplotlib \
    TMPDIR=/tmp \
    DOCLING_ARTIFACTS_PATH=/opt/docling-models \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HF_HUB_DISABLE_TELEMETRY=1 \
    HF_HUB_DISABLE_XET=1 \
    USE_HUB_KERNELS=NO \
    DO_NOT_TRACK=1 \
    TORCH_COMPILE_DISABLE=1 \
    DOCLING_SECURITY_REFUSE_UNPINNED_REMOTE_CODE=1 \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    OMP_NUM_THREADS=2 \
    OPENBLAS_NUM_THREADS=2 \
    MKL_NUM_THREADS=2 \
    NUMEXPR_NUM_THREADS=2 \
    TORCH_NUM_THREADS=2 \
    OMP_WAIT_POLICY=PASSIVE \
    GOMP_SPINCOUNT=0

COPY . /app
COPY --from=ui-builder /ui/dist /app/litkit/ui/dist
RUN chmod -R a+rX,go-w /app && chmod 755 /app/bin/litkit /app/bin/litkit-docker \
    /app/docker/entrypoint.sh && ln -s /app/bin/litkit /usr/local/bin/litkit && python -m compileall -q /app/litkit
LABEL litkit.docling=$WITH_DOCLING
USER litkit
WORKDIR /app
EXPOSE 8765 8766
ENTRYPOINT ["/app/docker/entrypoint.sh"]
