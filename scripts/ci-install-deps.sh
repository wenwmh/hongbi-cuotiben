#!/usr/bin/env bash
set -euo pipefail

apt=(sudo apt-get -o Acquire::http::Timeout=20 -o Acquire::Retries=3)
"${apt[@]}" update
if [[ "$1" != --tex ]]; then
  exec "${apt[@]}" install -y --no-install-recommends "$@"
fi
shift

# Keep apt's lock and root-owned partial directory out of actions/cache.
cache="$RUNNER_TEMP/apt-cache"
archives="$RUNNER_TEMP/apt-archives"
mkdir -p "$cache" "$archives"
shopt -s nullglob
cached=("$cache"/*.deb)
if (( ${#cached[@]} )); then
  mv "${cached[@]}" "$archives/"
fi
"${apt[@]}" -o "Dir::Cache::archives=$archives" install -y --no-install-recommends "$@" \
  texlive-xetex texlive-lang-chinese texlive-pictures texlive-latex-recommended \
  texlive-latex-extra texlive-fonts-recommended lmodern
command -v xelatex
packages=("$archives"/*.deb)
if (( ${#packages[@]} )); then
  mv "${packages[@]}" "$cache/"
fi
