#!/bin/sh
# Installs the koonj CLI on macOS or Linux:
#
#   curl -fsSL https://github.com/atmenterprise/koonj-cli/releases/latest/download/install.sh | sh
#
# Options (environment variables):
#   KOONJ_VERSION=0.2.0        install this version instead of the latest
#   KOONJ_INSTALL_DIR=<dir>    where to put `koonj` (default ~/.local/bin)
#
# The binary is checked against the release's SHA256SUMS.txt before it is installed.
# Written for POSIX sh (ASCII only), so it runs under dash, busybox and macOS's bash 3.2.
set -eu

REPOSITORY="https://github.com/atmenterprise/koonj-cli"
# For testing against a local copy of a release; not needed normally.
DOWNLOAD_BASE="${KOONJ_DOWNLOAD_BASE:-}"
INSTALL_DIR="${KOONJ_INSTALL_DIR:-$HOME/.local/bin}"

say() { printf '%s\n' "$*" >&2; }
fail() { say "error: $*"; exit 1; }

download() { # url file
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    fail "curl or wget is needed to download koonj."
  fi
}

sha256() { # file
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    fail "sha256sum or shasum is needed to verify the download."
  fi
}

detect_target() {
  os=$(uname -s)
  arch=$(uname -m)
  case "$os" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    MINGW* | MSYS* | CYGWIN*) fail "On Windows, run in PowerShell: irm $REPOSITORY/releases/latest/download/install.ps1 | iex" ;;
    *) fail "Unsupported operating system: $os. Install with npm instead: npm install -g @appsthatmatter/koonj" ;;
  esac
  case "$arch" in
    x86_64 | amd64) arch=x64 ;;
    arm64 | aarch64) arch=arm64 ;;
    *) fail "Unsupported CPU: $arch. Install with npm instead: npm install -g @appsthatmatter/koonj" ;;
  esac
  # A shell running under Rosetta reports x86_64 on Apple silicon; prefer the native binary.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then
    arch=arm64
  fi
  # The Linux binaries need glibc.
  if [ "$os" = linux ] && ldd --version 2>&1 | grep -qi musl; then
    fail "This Linux uses musl (e.g. Alpine), which the koonj binary does not support. Install with npm instead: npm install -g @appsthatmatter/koonj"
  fi
  echo "$os-$arch"
}

resolve_version() {
  if [ -n "${KOONJ_VERSION:-}" ]; then
    echo "$KOONJ_VERSION"
    return
  fi
  command -v curl >/dev/null 2>&1 || fail "Finding the latest release needs curl; with wget, set KOONJ_VERSION."
  # /releases/latest redirects to /releases/tag/<version>.
  url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$REPOSITORY/releases/latest" 2>/dev/null) || fail "Could not find the latest koonj release. Check your internet connection, or set KOONJ_VERSION."
  # Without any release, GitHub redirects to /releases instead.
  case "$url" in
    */releases/tag/?*) echo "${url##*/}" ;;
    *) fail "No koonj release is published yet at $REPOSITORY/releases; set KOONJ_VERSION." ;;
  esac
}

main() {
  target=$(detect_target)
  if [ -n "$DOWNLOAD_BASE" ]; then
    version="${KOONJ_VERSION:?set KOONJ_VERSION with KOONJ_DOWNLOAD_BASE}"
    base="$DOWNLOAD_BASE"
  else
    version=$(resolve_version)
    base="$REPOSITORY/releases/download/$version"
  fi
  file="koonj-$version-$target"

  tmp=$(mktemp -d)
  # Keep the exit status: a plain cleanup trap would turn a failure into success under some shells.
  trap 'status=$?; rm -rf "$tmp"; exit $status' EXIT
  trap 'exit 130' INT TERM

  say "Downloading koonj ${version} for ${target}..."
  download "$base/$file" "$tmp/$file" || fail "Download failed: $base/$file"
  download "$base/SHA256SUMS.txt" "$tmp/SHA256SUMS.txt" || fail "Download failed: $base/SHA256SUMS.txt"

  expected=$(awk -v f="$file" '{ name = $2; sub(/^\*/, "", name); if (name == f) print $1 }' "$tmp/SHA256SUMS.txt")
  [ -n "$expected" ] || fail "SHA256SUMS.txt has no entry for $file."
  actual=$(sha256 "$tmp/$file")
  [ "$expected" = "$actual" ] || fail "Checksum mismatch for $file (expected $expected, got $actual). Not installing."

  mkdir -p "$INSTALL_DIR"
  chmod +x "$tmp/$file"
  # Downloads from curl are not quarantined, but remove the flag in case a proxy or tool added it.
  if [ "$(uname -s)" = Darwin ]; then xattr -d com.apple.quarantine "$tmp/$file" 2>/dev/null || true; fi
  mv -f "$tmp/$file" "$INSTALL_DIR/koonj"

  installed=$("$INSTALL_DIR/koonj" --version 2>/dev/null) || fail "The installed binary does not run: $INSTALL_DIR/koonj"
  say "Installed koonj $installed to $INSTALL_DIR/koonj"

  case ":$PATH:" in
    *":$INSTALL_DIR:"*) ;;
    *)
      say ""
      say "$INSTALL_DIR is not on your PATH. Add it, e.g. for zsh:"
      say "  echo 'export PATH=\"$INSTALL_DIR:\$PATH\"' >> ~/.zshrc && exec zsh"
      ;;
  esac
  say ""
  say "Next: koonj doctor, then koonj install"
}

main "$@"
