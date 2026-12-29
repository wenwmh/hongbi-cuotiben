#!/usr/bin/env bash
set -euo pipefail

tex=false
if [[ "${1:-}" == --tex ]]; then
  tex=true
  shift
  set -- "$@" texlive-xetex texlive-lang-chinese texlive-pictures texlive-latex-recommended \
    texlive-latex-extra texlive-fonts-recommended lmodern
fi
if (( $# == 0 )); then
  echo "Usage: $0 [--tex] [packages...]" >&2
  exit 2
fi

# Keep apt's lock and root-owned partial directory out of actions/cache.
cache="$RUNNER_TEMP/apt-cache"
archives="$RUNNER_TEMP/apt-archives"
lists="$RUNNER_TEMP/apt-lists"
sources="$RUNNER_TEMP/ubuntu.list"
mkdir -p "$cache" "$archives" "$lists"
shopt -s nullglob
cached=("$cache"/*.deb)
if (( ${#cached[@]} )); then
  mv "${cached[@]}" "$archives/"
fi

# Ignore runner-specific mirror lists and third-party repositories.
source /etc/os-release
root=(sudo env DEBIAN_FRONTEND=noninteractive)
apt=(apt-get
  -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15
  -o Acquire::ForceIPv4=true -o Acquire::Retries=2 -o Acquire::Languages=none
  -o APT::Update::Error-Mode=any
  -o "Dir::Etc::sourcelist=$sources" -o Dir::Etc::sourceparts=-
  -o "Dir::State::lists=$lists" -o "Dir::Cache::archives=$archives")
install=(install -y --no-install-recommends "$@")

# A steady trickle of bytes never triggers APT's idle timeout. Bound only
# the network phases and reuse completed packages across mirror attempts.
download_timeout=60s
downloaded=false
mirrors=(
  http://azure.archive.ubuntu.com/ubuntu/
  https://mirrors.edge.kernel.org/ubuntu/
  http://archive.ubuntu.com/ubuntu/
)
for mirror in "${mirrors[@]}"; do
  for suite in "$VERSION_CODENAME" "$VERSION_CODENAME-updates" "$VERSION_CODENAME-security"; do
    echo "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] $mirror $suite main universe restricted multiverse"
  done > "$sources"

  if "${root[@]}" timeout -k 5s 30s "${apt[@]}" update &&
     "${root[@]}" timeout -k 5s "$download_timeout" "${apt[@]}" --download-only "${install[@]}"; then
    downloaded=true
    break
  fi
  echo "APT index or download failed on $mirror" >&2
  download_timeout=90s
done
if [[ "$downloaded" != true ]]; then
  echo "All Ubuntu mirrors failed" >&2
  exit 1
fi

"${root[@]}" "${apt[@]}" --no-download "${install[@]}"
if [[ "$tex" == true ]]; then
  command -v xelatex
fi
packages=("$archives"/*.deb)
if (( ${#packages[@]} )); then
  mv "${packages[@]}" "$cache/"
fi
