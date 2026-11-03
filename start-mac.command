#!/bin/bash
cd "$(dirname "$0")"
# 常见的 Node.js 安装位置（Homebrew、官方安装包、nvm、Volta、fnm、asdf）
for d in /opt/homebrew/bin /usr/local/bin "$HOME/.volta/bin" "$HOME/.asdf/shims" "$HOME/.local/bin"; do
  [ -x "$d/node" ] && PATH="$d:$PATH"
done
for d in "$HOME"/.nvm/versions/node/*/bin "$HOME"/.local/share/fnm/node-versions/*/installation/bin "$HOME"/Library/Application\ Support/fnm/node-versions/*/installation/bin; do
  [ -x "$d/node" ] && PATH="$d:$PATH"
done
export PATH
if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "  没有找到 Node.js。"
  echo "  请先安装：https://nodejs.org/zh-cn （下载 LTS 版的 macOS 安装包，双击安装）"
  echo "  装好后再双击 start-mac.command。"
  echo ""
  open "https://nodejs.org/zh-cn/download"
  read -p "  按回车键关闭"
  exit 1
fi
MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if [ "$MAJOR" -lt 18 ]; then
  echo "  当前 Node.js 版本是 $(node -v)，需要 18 或更高版本。请到 https://nodejs.org/zh-cn 安装新版。"
  read -p "  按回车键关闭"
  exit 1
fi
(sleep 2; open "http://localhost:3000") &
node server.js
