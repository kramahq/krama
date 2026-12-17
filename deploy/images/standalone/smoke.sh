#!/bin/sh
# Run inside the built image with no network and a read-only root: everything a run needs must already be here.
set -u
fail=0
check() {
  name=$1; shift
  if out=$("$@" 2>&1); then echo "ok   $name  $(printf '%s' "$out" | tail -n 1)"
  else echo "FAIL $name"; printf '%s\n' "$out" | tail -n 15; fail=1; fi
}
for w in a2a-claude a2a-codex a2a-copilot a2a-opencode a2a-antigravity; do check "$w" "$w" --version; done
check "one agent calls another" node /smoke-bridge.cjs
check "git" git --version
check "opencode binary" opencode --version
check "antigravity python sdk" /opt/antigravity-venv/bin/python -c 'import google.antigravity; print("import ok")'
opencode serve --hostname 127.0.0.1 --port 4096 >/tmp/opencode.log 2>&1 &
check "opencode server" node -e '
  (async () => {
    for (let i = 0; i < 40; i++) {
      try { const r = await fetch("http://127.0.0.1:4096/"); console.log("answered", r.status); process.exit(0); }
      catch { await new Promise((s) => setTimeout(s, 1000)); }
    }
    console.error(require("fs").readFileSync("/tmp/opencode.log", "utf8")); process.exit(1);
  })();'
exit $fail
