#!/usr/bin/env bash
# Run the test suite, or one command, inside a sandbox that cannot reach the
# real ~/.mindgraph, any app's settings, the session bus or the network.
#
#   npm run test:sandbox [-- vitest arguments ...]
#   scripts/test-isolated.sh [vitest arguments ...]
#   scripts/test-isolated.sh --exec <command> [arguments ...]
#
# Run `npm ci` and `npm run build` first: they need the network, and the
# sandbox has none. Linux only, with bubblewrap (bwrap). If bwrap cannot
# create its namespaces this stops; never run the tests unsandboxed instead.
#
# Inside the sandbox:
# - the environment is cleared and only the variables below are set again,
#   so no token, MINDGRAPH_* or GIT_* variable leaks in;
# - $HOME, /tmp and $XDG_RUNTIME_DIR are empty tmpfs mounts, so ~/.mindgraph,
#   app settings, SSH keys, the session bus and desktop sockets are not
#   there; the account's home from the password database is an empty tmpfs
#   too, also when $HOME points somewhere else (the self-test checks it).
#   /run/dbus hides the system bus;
# - only loopback exists and name resolution is hidden, so nothing connects out;
# - systemctl, the desktop tools and the app CLIs are stubs that exit 97;
# - only this checkout (read-write), its git directory when it is a linked
#   worktree (read-only), the node install (read-only) and a scratch
#   directory (TMPDIR) are bound back in.
set -euo pipefail

wt=$(cd "$(dirname "$0")/.." && git rev-parse --show-toplevel)
cd "$wt"

if [ "${1:-}" = "--exec" ]; then
  shift
  [ "$#" -gt 0 ] || { echo "usage: $0 --exec <command> [arguments ...]" >&2; exit 2; }
else
  [ -x "$wt/node_modules/.bin/vitest" ] || { echo "refusing: run npm ci first" >&2; exit 2; }
  set -- ./node_modules/.bin/vitest run "$@"
fi

command -v bwrap >/dev/null || { echo "refusing: bwrap (bubblewrap) is not installed; never run the tests unsandboxed" >&2; exit 2; }
[ -n "${XDG_RUNTIME_DIR:-}" ] && [ -d "$XDG_RUNTIME_DIR" ] || { echo "refusing: XDG_RUNTIME_DIR is not set" >&2; exit 2; }
[ -n "${HOME:-}" ] && [ -d "$HOME" ] || { echo "refusing: HOME is not set" >&2; exit 2; }

# The real node install, not a version manager's shim (a shim resolves its
# version from files under $HOME, which the sandbox hides). Set
# MINDGRAPH_TEST_NODE_BIN to the install's bin directory to choose one.
if [ -n "${MINDGRAPH_TEST_NODE_BIN:-}" ]; then
  nodebin=$MINDGRAPH_TEST_NODE_BIN
else
  node=$(command -v node) || { echo "refusing: node is not on PATH" >&2; exit 2; }
  node=$(readlink -f "$node")
  [ "$(basename "$node")" = node ] || {
    echo "refusing: node on PATH is a shim ($node); set MINDGRAPH_TEST_NODE_BIN to the real install's bin directory" >&2
    exit 2
  }
  nodebin=$(dirname "$node")
fi
[ -x "$nodebin/node" ] || { echo "refusing: $nodebin/node is not executable" >&2; exit 2; }
nodeprefix=$(cd "$nodebin/.." && pwd -P)

# A linked worktree keeps its repository data in the main clone's git
# directory, which the tmpfs over $HOME may hide; bind it back read-only so
# git works inside the sandbox but cannot change the clone.
gitcommon=$(cd "$(git rev-parse --git-common-dir)" && pwd -P)
case "$gitcommon/" in
  "$wt"/*) gitbind=() ;;
  *) gitbind=(--ro-bind "$gitcommon" "$gitcommon") ;;
esac

# MindGraph reads its settings from the account's home in the password
# database, not from $HOME. When $HOME points somewhere else, that home would
# stay visible through the read-only root, so hide it as well.
hidden=(--tmpfs /tmp --tmpfs "$XDG_RUNTIME_DIR")
acct=$(getent passwd "$(id -u)" | cut -d: -f6) || acct=
if [ -n "$acct" ] && [ -d "$acct" ]; then
  acct=$(readlink -f "$acct")
  [ "$acct" != / ] || { echo "refusing: the account's home directory is /" >&2; exit 2; }
  [ "$acct" = "$(readlink -f "$HOME")" ] || hidden+=(--tmpfs "$acct")
fi
hidden+=(--tmpfs "$HOME")
for dir in /run/dbus /run/systemd/resolve; do
  [ -d "$dir" ] && hidden+=(--tmpfs "$dir")
done

scratch=$(mktemp -d "$XDG_RUNTIME_DIR/mindgraph-test.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
mkdir -p "$scratch/shim" "$scratch/tmp"
for c in systemctl systemd-run hyprctl omarchy omarchy-shell xdg-open notify-send claude codex agy opencode gh yay pacman sudo; do
  printf '#!/bin/sh\necho "sandbox: %s is blocked" >&2\nexit 97\n' "$c" > "$scratch/shim/$c"
  chmod +x "$scratch/shim/$c"
done

# Order matters: the tmpfs mounts come first, then the directories bound back.
set +e
bwrap --die-with-parent --unshare-pid --unshare-net --new-session --clearenv \
  --ro-bind / / --dev /dev --proc /proc \
  "${hidden[@]}" \
  --ro-bind "$nodeprefix" "$nodeprefix" \
  --bind "$scratch" "$scratch" ${gitbind[@]+"${gitbind[@]}"} --bind "$wt" "$wt" --chdir "$wt" \
  --setenv HOME "$HOME" --setenv PATH "$scratch/shim:$nodebin:/usr/bin:/bin" \
  --setenv LANG C.UTF-8 --setenv TERM dumb --setenv TMPDIR "$scratch/tmp" \
  --setenv XDG_RUNTIME_DIR "$XDG_RUNTIME_DIR" --setenv MINDGRAPH_TEST_SANDBOX 1 \
  --setenv GIT_CONFIG_GLOBAL /dev/null --setenv GIT_CONFIG_NOSYSTEM 1 \
  -- sh -c '
    test ! -e "$XDG_RUNTIME_DIR/bus" || { echo "sandbox self-test failed: a session bus is visible" >&2; exit 98; }
    ! getent hosts example.com >/dev/null 2>&1 || { echo "sandbox self-test failed: names resolve" >&2; exit 98; }
    test ! -e "$HOME/.mindgraph" || { echo "sandbox self-test failed: ~/.mindgraph is visible" >&2; exit 98; }
    acct=$(getent passwd "$(id -u)" | cut -d: -f6)
    test -z "$acct" || test ! -e "$acct/.mindgraph" || {
      echo "sandbox self-test failed: the account home ($acct) has a visible .mindgraph" >&2; exit 98; }
    test ! -e "$HOME/.claude.json" || { echo "sandbox self-test failed: ~/.claude.json is visible" >&2; exit 98; }
    test ! -r "$HOME/.ssh" || { echo "sandbox self-test failed: ~/.ssh is readable" >&2; exit 98; }
    exec "$@"' sh "$@"
rc=$?
set -e
exit $rc
