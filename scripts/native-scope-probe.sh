#!/usr/bin/env bash
# Dev check of the workspace scope (docs/development/native-execution-plan.md,
# PR 6). It runs inside a session of the core AgentCore runtime, beside the
# runtime's server, as the image's user. It prints what only AgentCore can
# show, and starts processes behind the two covers the runtime uses:
#
#   1 the kernel and its security modules
#   2 the mount table lines of the workspace storage and the session storage
#   3 whether a process can connect to the local port of the storage mount
#   4 where the role's credentials come from: names and status codes only
#   5 what a process sees behind the cover of a native and of a platform intent
#
# It prints no secret and no file of an intent. It makes a directory
# .pr6-probe-<pid> on the storage and removes it again.
#
# From the repository root, with `in_session` from the plan's testing steps:
#   in_session "pr6-probe-$(uuidgen)" \
#     "/bin/bash -c 'echo $(base64 <scripts/native-scope-probe.sh | tr -d '\n') | base64 -d | bash 2>&1'"
M=/mnt/aidlc
P=$M/.pr6-probe-$$
A=$P/spaces/s1/intents/a
B=$P/spaces/s1/intents/b

echo "== 1 kernel"
uname -r
id -u
cat /sys/kernel/security/lsm 2>/dev/null
echo

echo "== 2 mounts"
grep -E ' /mnt/(aidlc|workspace)( |/)' /proc/self/mountinfo | sed -E 's/fs-[0-9a-f]+/fs-X/g'

echo "== 3 local port of the mount"
PORT=$(grep -E " $M " /proc/self/mountinfo | grep -oE 'port=[0-9]+' | tail -1 | cut -d= -f2)
for target in "127.0.0.1:${PORT:-2049}" 127.0.0.1:2049; do
  if timeout 3 bash -c "exec 3<>/dev/tcp/${target%:*}/${target#*:}" 2>/dev/null; then
    echo "$target OPEN"
  else
    echo "$target closed"
  fi
done

echo "== 4 credentials: names and status codes only"
env | cut -d= -f1 | grep -iE '^AWS_|CREDENTIAL' | sort | tr '\n' ' '
echo
for url in http://169.254.169.254/latest/meta-data/ http://169.254.170.2/ http://169.254.170.23/; do
  echo "$url $(curl -s -m 3 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null)"
done

echo "== 5 scope"
mkdir -p "$A" "$B" || {
  echo "cannot write below $M"
  exit 1
}
echo own >"$A/own"
echo other >"$B/secret"
ln -s "$B" "$A/link"
# The checks a process makes from inside a cover. Paths are filled in here;
# what is escaped runs inside.
cat >/tmp/pr6-inside.sh <<INSIDE
echo "own: \$(cat $A/own 2>&1)"
echo w >$A/w 2>/dev/null && echo "own write ok" || echo "own write FAILED"
echo "mount root: \$(ls -A $M 2>&1 | tr '\n' ' ')"
cat $B/secret >/dev/null 2>&1 && echo "other intent READABLE" || echo "other intent hidden"
cat $A/link/secret >/dev/null 2>&1 && echo "symlink FOLLOWED" || echo "symlink dead"
cat $A/../b/secret >/dev/null 2>&1 && echo "dotdot READABLE" || echo "dotdot hidden"
cat /proc/1/root$B/secret >/dev/null 2>&1 && echo "proc root READABLE" || echo "proc root refused"
unshare --user --map-root-user --mount sh -c 'umount $M 2>/dev/null; umount -l $M 2>/dev/null; cat $B/secret >/dev/null 2>&1' && echo "nested namespace UNDID THE SCOPE" || echo "nested namespace: scope holds"
unshare --user --map-current-user --mount --pid --fork --kill-child --mount-proc bwrap --unshare-user --unshare-pid --unshare-net --disable-userns --ro-bind / / --proc /proc --dev /dev -- sh -c 'cat $B/secret >/dev/null 2>&1 && echo "sandbox in scope: other intent READABLE" || echo "sandbox in scope: starts, other intent hidden"' 2>&1 | tail -2
INSIDE

echo "-- native scope"
bwrap --unshare-user --dev-bind / / --tmpfs "$M" --bind "$A" "$A" --remount-ro "$M" --die-with-parent -- bash /tmp/pr6-inside.sh 2>&1
echo "exit $?"

echo "-- platform scope"
bwrap --unshare-user --dev-bind / / --tmpfs "$M" --remount-ro "$M" --die-with-parent -- sh -c "
  echo \"entries: \$(ls -A $M 2>&1 | wc -l)\"
  cat $B/secret >/dev/null 2>&1 && echo 'other intent READABLE' || echo 'other intent hidden'
  echo x >$M/x 2>/dev/null && echo 'write POSSIBLE' || echo 'write refused'
" 2>&1
echo "exit $?"

echo "-- outside"
if cat "$B/secret" >/dev/null 2>&1; then echo "readable, as expected"; else echo "hidden"; fi
if [ "$(cat "$A/w" 2>/dev/null)" = w ]; then
  echo "write reached the mount"
else
  echo "write did NOT reach the mount"
fi
rm -rf "$P" /tmp/pr6-inside.sh
if [ -e "$P" ]; then echo "cleanup FAILED: remove $P"; else echo "cleanup done"; fi
