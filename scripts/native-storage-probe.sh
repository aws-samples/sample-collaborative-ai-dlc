#!/usr/bin/env bash
# Where the time goes on the workspace storage (T50 of
# docs/development/native-execution-plan.md). It runs inside a session of the
# core AgentCore runtime, beside the runtime's server, as the image's user:
#
#   1 the machine and the line of the mount table
#   2 a clone from GitHub onto local disk: the download, and the source of 3 to 6
#   3 its history onto the storage: one large file
#   4 its work tree onto the storage, one file after the other, as Git does it
#   5 the same work tree with Git's parallel checkout
#   6 the repository as one archive: written to the storage and read back
#   7 removing a work tree from the storage
#
# For 3, 4, 5 and 7 it prints the NFS operations the kernel counted for the
# mount, with their average round trip. Those say what a file costs, and where.
#
# It prints no secret and no file of an intent. It makes a directory
# .storage-probe-<pid> on the storage and removes it again.
#
# From the repository root, with `in_session` from the plan's testing steps:
#   in_session "storage-probe-$(uuidgen)" \
#     "/bin/bash -c 'echo $(base64 <scripts/native-storage-probe.sh | tr -d '\n') | base64 -d | bash 2>&1'"
#
# MOUNT names another directory to measure, /mnt/workspace for example.
MOUNT=${MOUNT:-/mnt/aidlc}
URL=${PROBE_REPOSITORY_URL:-https://github.com/awslabs/aidlc-workflows}
P=$MOUNT/.storage-probe-$$
L=/tmp/storage-probe-$$
export GIT_TERMINAL_PROMPT=0

now() { date +%s%N; }
since() { echo "$((($(now) - $1) / 1000000)) ms"; }

# The kernel's counters for the NFS mount at $MOUNT: operation, count, summed
# round trip in milliseconds. Nothing for a directory that is no NFS mount.
counters() {
  awk -v mount="$MOUNT" '
    $1 == "device" { here = ($5 == mount) }
    here && $1 ~ /^[A-Z_0-9]+:$/ { sub(":", "", $1); print $1, $2, $8 }
  ' /proc/self/mountstats 2>/dev/null
}

# What the counters gained between two readings, most expensive first.
gained() {
  awk '
    NR == FNR { count[$1] = $2; trip[$1] = $3; next }
    $2 > count[$1] {
      ops = $2 - count[$1]; ms = $3 - trip[$1]
      printf "%8d ms  %-12s %6d ops  %6.2f ms each\n", ms, $1, ops, ms / ops
    }
  ' "$1" "$2" | sort -rn | head -8
}

# Run a command, print how long it took and what it cost on the mount.
measured() {
  local title=$1 started
  shift
  counters >"$L/before"
  started=$(now)
  "$@"
  echo "$title: exit $? after $(since "$started")"
  counters >"$L/after"
  gained "$L/before" "$L/after"
}

mkdir -p "$L" "$P" || exit 1

echo "== 1 machine"
echo "processors: $(nproc)"
git --version
grep " $MOUNT " /proc/mounts || echo "no line for $MOUNT in the mount table"
echo

echo "== 2 download to local disk"
started=$(now)
git clone -q "$URL" "$L/src"
echo "clone: exit $? after $(since "$started")"
echo "files: $(git -C "$L/src" ls-files | wc -l), pack: $(du -sm "$L/src/.git/objects/pack" | cut -f1) MB"
echo

echo "== 3 the history onto the storage"
measured "clone without a work tree" git clone -q --no-local --no-checkout "$L/src" "$P/repo"
echo

echo "== 4 the work tree, one file after the other"
measured "work tree" git -C "$P/repo" -c checkout.workers=1 worktree add -q --detach "$P/serial" HEAD
echo

echo "== 5 the work tree, parallel checkout"
measured "work tree" git -C "$P/repo" -c checkout.workers=8 worktree add -q --detach "$P/parallel" HEAD
echo

echo "== 6 one archive"
started=$(now)
tar -C "$L" -cf "$P/src.tar" src && sync "$P/src.tar"
echo "written: exit $? after $(since "$started"), $(du -sm "$P/src.tar" | cut -f1) MB"
# Ask the kernel to forget the file, so that reading it goes to the storage.
dd if="$P/src.tar" iflag=nocache count=0 2>/dev/null
mkdir -p "$L/restored"
started=$(now)
tar -C "$L/restored" -xf "$P/src.tar"
echo "read back and unpacked on local disk: exit $? after $(since "$started")"
echo

echo "== 7 removing a work tree"
measured "rm -rf" rm -rf "$P/serial"
echo

rm -rf "$P" "$L"
if [ -e "$P" ]; then echo "cleanup failed: $P is still there"; else echo "cleanup done"; fi
