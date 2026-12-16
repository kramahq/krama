#!/bin/sh
# Installs the Krama runner for your user, then attaches this machine to your Krama server.
#
#   curl -fsSL https://<your-krama-server>/install.sh | sh
#
# What it does, and nothing else:
#   1. works out your system (Linux or macOS, x64 or arm64),
#   2. downloads one file, the runner, and checks its SHA-256 against the published list, and that list's signature
#      against the Krama release key written in below,
#   3. puts it in ~/.krama/bin (no administrator rights, nothing outside your home folder),
#   4. runs `krama runner connect`, which asks you to sign in.
# It holds no secrets. Read it first if you like: it is this file, served by your server.
set -eu

KRAMA_SERVER="__KRAMA_SERVER__"
RELEASE_BASE="${KRAMA_RELEASE_BASE:-__KRAMA_RELEASE_BASE__}"
# The Krama release public key (minisign). The private half is never on a server: it signs releases in the build pipeline.
RELEASE_KEY="__KRAMA_RELEASE_KEY__"
VERSION="${KRAMA_VERSION:-__KRAMA_VERSION__}"
INSTALL_DIR="${KRAMA_HOME:-$HOME/.krama}/bin"

say() { printf '%s\n' "$*"; }
fail() { printf 'Krama install failed: %s\n' "$*" >&2; exit 1; }

# 1. Which file?
case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=macos ;;
  *) fail "this installer supports Linux and macOS (on Windows use install.ps1)" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  arm64 | aarch64) arch=arm64 ;;
  *) fail "no runner is published for $(uname -m)" ;;
esac
name="krama-$os-$arch"

fetch() { # fetch <url> <file>
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q -O "$2" "$1"
  else fail "curl or wget is needed"; fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d ' ' -f 1
  else fail "sha256sum or shasum is needed to check the download"; fi
}

# Signatures: the release pipeline signs SHA256SUMS with the release key. It is checked, in this order of preference, by
#   - KRAMA_SIGNATURE_VERIFIER=/path/to/command, called as: command <SHA256SUMS> <SHA256SUMS.minisig>
#   - minisign, if it is installed (an independent check against the key above),
#   - the downloaded program itself (`krama runner verify-release`), which has the same key built in. That check protects
#     against a damaged or swapped list, not against a server that serves a hostile program and list together: install
#     minisign for that.
# A server that carries no key (RELEASE_KEY is UNSET) can only offer the checksum, and the script says so.
verify_signature() {
  if [ -n "${KRAMA_SIGNATURE_VERIFIER:-}" ]; then
    fetch "$RELEASE_BASE/$VERSION/SHA256SUMS.minisig" "$tmp/SHA256SUMS.minisig" || fail "the signature could not be downloaded"
    "$KRAMA_SIGNATURE_VERIFIER" "$tmp/SHA256SUMS" "$tmp/SHA256SUMS.minisig" || fail "the signature does not match"
    return 0
  fi
  if [ "$RELEASE_KEY" = "UNSET" ]; then
    say "Note: this server carries no release key, so only the checksum was checked, not a signature."
    return 0
  fi
  fetch "$RELEASE_BASE/$VERSION/SHA256SUMS.minisig" "$tmp/SHA256SUMS.minisig" || fail "the signature could not be downloaded"
  if command -v minisign >/dev/null 2>&1; then
    minisign -Vqm "$tmp/SHA256SUMS" -x "$tmp/SHA256SUMS.minisig" -P "$RELEASE_KEY" || fail "the signature does not match"
  else
    chmod +x "$tmp/$name"
    "$tmp/$name" runner verify-release "$tmp/SHA256SUMS" "$tmp/SHA256SUMS.minisig" || fail "the signature does not match"
  fi
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# 2. Download and check.
say "Downloading the Krama runner ($os, $arch)..."
fetch "$RELEASE_BASE/$VERSION/$name" "$tmp/$name"
fetch "$RELEASE_BASE/$VERSION/SHA256SUMS" "$tmp/SHA256SUMS"
want="$(awk -v n="$name" '$2 == n || $2 == "*" n { print $1 }' "$tmp/SHA256SUMS")"
[ -n "$want" ] || fail "$name is not in the published checksums"
[ "$(sha256_of "$tmp/$name")" = "$want" ] || fail "the download does not match its checksum; nothing was installed"
# The program is run only now, after it matched the list: the list's signature is checked last, before anything is installed.
verify_signature

# 3. Install for this user.
mkdir -p "$INSTALL_DIR"
chmod +x "$tmp/$name"
mv -f "$tmp/$name" "$INSTALL_DIR/krama"
say "Installed $INSTALL_DIR/krama"
case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *) say "To use it from any folder, add this to your shell profile: export PATH=\"$INSTALL_DIR:\$PATH\"" ;;
esac

# 4. Attach. The script itself arrives on standard input, so the questions are read from the terminal.
if ( : </dev/tty ) 2>/dev/null; then
  exec "$INSTALL_DIR/krama" runner connect --server "$KRAMA_SERVER" </dev/tty
fi
exec "$INSTALL_DIR/krama" runner connect --server "$KRAMA_SERVER"
