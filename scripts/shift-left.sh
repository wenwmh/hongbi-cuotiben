#!/usr/bin/env bash
set -euo pipefail

# Shift-Left Verification Gate for Hongbi Cuotiben.
# Mirrors .github/workflows/ci.yml locally so unformatted code, lint failures,
# sqlc/OpenAPI drift, data races, pytest skips, or cross-layer contract regressions
# are caught BEFORE git push rather than in post-push CI or 4-hour scheduled patrols.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
cd "$ROOT_DIR"

export PATH="$HOME/.local/bin:$PATH"

MODE="full"
for arg in "$@"; do
  case "$arg" in
    --fast) MODE="fast" ;;
    --full) MODE="full" ;;
    *)
      echo "Usage: bash scripts/shift-left.sh [--fast|--full]" >&2
      exit 2
      ;;
  esac
done

ensure_pinned_tools() {
  mkdir -p "$HOME/.local/bin"

  if ! command -v sqlc >/dev/null 2>&1 || ! sqlc version 2>/dev/null | grep -q "1.31.1"; then
    echo "[shift-left] Installing pinned sqlc v1.31.1 into $HOME/.local/bin..."
    local tmpd
    tmpd="$(mktemp -d)"
    curl -fsSL --retry 3 "https://github.com/sqlc-dev/sqlc/releases/download/v1.31.1/sqlc_1.31.1_linux_amd64.tar.gz" -o "$tmpd/sqlc.tar.gz"
    echo "497ae4fcdfa64c5b0c311ffe4c2bd991e43991e82e5367792ed78bc2dca27354  $tmpd/sqlc.tar.gz" | sha256sum -c -
    tar -xzf "$tmpd/sqlc.tar.gz" -C "$HOME/.local/bin" sqlc
    rm -rf "$tmpd"
  fi

  if ! command -v golangci-lint >/dev/null 2>&1 || ! golangci-lint --version 2>/dev/null | grep -q "2.6.2"; then
    echo "[shift-left] Installing pinned golangci-lint v2.6.2 into $HOME/.local/bin..."
    local tmpd archive
    tmpd="$(mktemp -d)"
    archive="golangci-lint-2.6.2-linux-amd64"
    curl -fsSL --retry 3 "https://github.com/golangci/golangci-lint/releases/download/v2.6.2/$archive.tar.gz" -o "$tmpd/lint.tar.gz"
    echo "499c864b5fd9841c4fa8e80b5e2be30f73f085cf186f1b111ff81a2783b7de12  $tmpd/lint.tar.gz" | sha256sum -c -
    tar -xzf "$tmpd/lint.tar.gz" -C "$HOME/.local/bin" --strip-components=1 "$archive/golangci-lint"
    rm -rf "$tmpd"
  fi
}

check_repo_hygiene() {
  echo "[shift-left] Checking AGENTS.md repository hygiene..."
  local bad_tracked
  bad_tracked="$(git ls-files -- 'data/**' 'data/*' '.env' '.env.*' '*.pem' '*.key' | grep -vE '^\.env\.example$' || true)"
  if [ -n "$bad_tracked" ]; then
    echo "ERROR: Forbidden files tracked in Git (violates AGENTS.md):" >&2
    echo "$bad_tracked" >&2
    exit 1
  fi
}

resolve_base_rev() {
  if [ -n "${BASE_REV:-}" ] && git rev-parse --verify --quiet --end-of-options "${BASE_REV}^{commit}" >/dev/null; then
    git rev-parse --verify --end-of-options "${BASE_REV}^{commit}"
    return
  fi
  if git rev-parse --verify --quiet origin/main >/dev/null; then
    local mb
    mb="$(git merge-base origin/main HEAD)"
    if [ "$mb" = "$(git rev-parse HEAD)" ] && git rev-parse --verify --quiet HEAD~1 >/dev/null; then
      git rev-parse HEAD~1
    else
      echo "$mb"
    fi
    return
  fi
  if git rev-parse --verify --quiet HEAD~1 >/dev/null; then
    git rev-parse HEAD~1
  else
    git rev-parse HEAD
  fi
}

check_repo_hygiene
ensure_pinned_tools
RESOLVED_BASE="$(resolve_base_rev)"
export BASE_REV="$RESOLVED_BASE"

echo "[shift-left] Stage 1/2: Policy, Size Ratchet, DESIGN.md, Static Contracts & Linters (base=$RESOLVED_BASE)"
node --test \
  scripts/__tests__/test-guard.test.mjs \
  scripts/__tests__/arch-guard.test.mjs \
  scripts/__tests__/shift-left-contracts.test.mjs
node scripts/test-guard.mjs --base "$RESOLVED_BASE"
node scripts/size-ratchet.mjs --base "$RESOLVED_BASE"
node scripts/arch-guard.mjs --base "$RESOLVED_BASE"

bash scripts/__tests__/lint.sh web
bash scripts/__tests__/lint.sh go
bash scripts/__tests__/lint.sh python

echo "[shift-left] Checking gofmt, golangci-lint (v2.6.2), and sqlc diff..."
(
  cd backend-go
  unformatted="$(gofmt -l .)"
  if [ -n "$unformatted" ]; then
    echo "ERROR: Unformatted Go files detected (run 'cd backend-go && gofmt -w .'):" >&2
    echo "$unformatted" >&2
    exit 1
  fi
  golangci-lint run ./...
  for cfg in $(find . -name sqlc.yaml | sort); do
    sqlc diff -f "$cfg"
  done
)

echo "[shift-left] Checking Python Ruff (0.14.10), Biome, and TypeScript..."
uvx ruff@0.14.10 check services/py-tools
pnpm --filter @hongbi/web lint
pnpm typecheck

if [ "$MODE" = "fast" ]; then
  echo "[shift-left] Fast static gate PASSED."
  exit 0
fi

echo "[shift-left] Stage 2/2: Full CI Parity (PG16 -race + OpenAPI 3.1 + Zero-Skip Pytest + Vitest + Web Build)"

PG_CID=""
cleanup_pg() {
  if [ -n "$PG_CID" ]; then
    docker rm -f "$PG_CID" >/dev/null 2>&1 || true
  fi
}
trap cleanup_pg EXIT

ACTIVE_TEST_DB_URL="${TEST_DATABASE_URL:-}"
if [ -z "$ACTIVE_TEST_DB_URL" ]; then
  PG_CID="$(docker run -d --rm \
    -e POSTGRES_USER=hongbi \
    -e POSTGRES_PASSWORD=hongbi_ci_password \
    -e POSTGRES_DB=postgres \
    --tmpfs /var/lib/postgresql/data:rw \
    --shm-size=256m \
    -p 127.0.0.1::5432 \
    pgvector/pgvector:pg16)"
  PG_PORT="$(docker port "$PG_CID" 5432/tcp | head -n1 | awk -F: '{print $NF}')"
  for _ in $(seq 1 40); do
    if docker exec "$PG_CID" pg_isready -U hongbi -d postgres >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done
  ACTIVE_TEST_DB_URL="postgres://hongbi:hongbi_ci_password@127.0.0.1:${PG_PORT}/postgres?sslmode=disable"
fi

echo "[shift-left] Building static hongbi-core binary and running Go PG16 -race + OpenAPI parity..."
(
  cd backend-go
  CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /tmp/hongbi-core ./cmd/hongbi-core
  TEST_DATABASE_URL="$ACTIVE_TEST_DB_URL" REQUIRE_PG_TESTS=1 go test -race -count=1 -timeout 420s ./...
)

echo "[shift-left] Running py-tools full pytest suite (zero skips allowed)..."
(
  cd services/py-tools
  uv sync --frozen --compile-bytecode
  junit_tmp="$(mktemp /tmp/py-tools-junit.XXXXXX.xml)"
  uv run pytest -v -rs --junitxml="$junit_tmp"
  python3 - "$junit_tmp" <<'PY'
import sys, xml.etree.ElementTree as ET
path = sys.argv[1]
root = ET.parse(path).getroot()
suites = [root] if root.tag == "testsuite" else list(root.findall("testsuite"))
tests = sum(int(s.attrib.get("tests", 0)) for s in suites)
skipped = sum(int(s.attrib.get("skipped", 0)) for s in suites)
failures = sum(int(s.attrib.get("failures", 0)) + int(s.attrib.get("errors", 0)) for s in suites)
print(f"py-tools junit summary: tests={tests} failures={failures} skipped={skipped}")
if tests <= 0 or tests - skipped <= 0:
    raise SystemExit("pytest must collect and execute tests")
if failures or skipped:
    raise SystemExit("py-tools requires zero failures, errors and skips")
PY
  rm -f "$junit_tmp"
)

echo "[shift-left] Running Schema & Web Vitest suites + production Vite build..."
pnpm exec vitest run
pnpm --filter @hongbi/web test
pnpm --filter @hongbi/web build

echo "[shift-left] ALL SHIFT-LEFT GATES PASSED."
