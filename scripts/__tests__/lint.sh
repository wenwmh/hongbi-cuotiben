#!/usr/bin/env bash
# Exercise the real linter configs in a disposable project, including exit status.
set -euo pipefail
root=$PWD
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
cd "$fixture"

reject() {
  if "${lint[@]}" >diagnostics 2>&1; then
    echo "Expected $1 to reject the fixture"
    exit 1
  fi
  for rule in "$@"; do
    grep -Fq "$rule" diagnostics || { cat diagnostics; exit 1; }
  done
}

case "$1" in
  go)
    cp "$root/backend-go/.golangci.yml" .
    go mod init example.org/lint
    lint=(golangci-lint run ./...)
    echo 'package sample' > sample.go
    "${lint[@]}"
    cat > sample.go <<'GO'
package sample
import (
    "crypto/tls"
    "fmt"
)
func Example() {
    fmt.Printf("%d", "invalid")
    _ = &tls.Config{InsecureSkipVerify: true}
}
GO
    reject govet G402
    lint=(golangci-lint run --enable-only=cyclop,funlen ./...)
    {
      echo 'package sample'
      echo 'func Complex(x int) int {'
      for i in {1..28}; do
        echo "if x == $i {"
        echo '    return x'
        echo '}'
      done
      echo 'return 0'
      echo '}'
    } > sample.go
    reject cyclop funlen
    ;;
  python)
    cp "$root/services/py-tools/pyproject.toml" .
    lint=(uvx ruff@0.14.10 check sample.py)
    echo 'print("ok")' > sample.py
    "${lint[@]}"
    cat > sample.py <<'PY'
import os
eval(missing)
PY
    reject F401 F821 S307
    ;;
  web)
    cp "$root/apps/web/biome.json" .
    lint=("$root/apps/web/node_modules/.bin/biome" lint src --error-on-warnings)
    mkdir src
    echo 'export const valid = true;' > src/sample.ts
    "${lint[@]}"
    echo 'export function check(x: number) { return x === x; }' > src/sample.ts
    reject noSelfCompare
    ;;
  *) exit 2 ;;
esac
echo "$1 lint fixtures passed"
