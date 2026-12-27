#!/usr/bin/env bash
# Bring up a single-server virtax cluster for Parly, from your own computer.
#
#   scripts/install.sh check  user@host    look at the server, change nothing
#   scripts/install.sh config user@host    write cluster.toml and dry-run it
#   scripts/install.sh all    user@host    update it, newer kernel if needed, then virtax
#
# Follows https://docs.virtax.dev/setup/one-server. Needs an Ubuntu 24.04
# server with /dev/kvm, reached by SSH key.
set -euo pipefail

usage="usage: install.sh check|config|all user@host"
MODE="${1:?$usage}"
TARGET="${2:?$usage}"
case "$MODE" in check | config | all) ;; *) echo "$usage" >&2; exit 2 ;; esac
[[ "$TARGET" =~ ^[a-z_][a-z0-9_-]*@[0-9]+(\.[0-9]+){3}$ ]] || {
  echo "the server must be user@IPv4-address, got: $TARGET" >&2; exit 2; }

HOST="${TARGET#*@}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${WORK:-$ROOT/.virtax}"
POOL_SIZE="${POOL_SIZE:-64GiB}"
# The release this repo was measured against, for the installer, the cluster
# and the SDK alike. Override it to try another; we have not.
VIRTAX_RELEASE="${VIRTAX_RELEASE:-0.1.21}"
KERNEL_PACKAGE="${KERNEL_PACKAGE:-linux-generic-6.17}"
MIN_KERNEL=6.17
SSH=(ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10)

say() { printf '\n== %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
remote() { "${SSH[@]}" "$TARGET" "$@"; }
new_enough() { [ "$(printf '%s\n%s\n' "$1" "$MIN_KERNEL" | sort -V | head -n 1)" = "$MIN_KERNEL" ]; }

check_server() {
  say "checking $TARGET (changes nothing)"
  remote bash -s <<'REMOTE'
set -euo pipefail
. /etc/os-release
echo "system   $PRETTY_NAME, $(uname -m), kernel $(uname -r)"
[ "$ID $VERSION_ID" = "ubuntu 24.04" ] || { echo "error: expected Ubuntu 24.04" >&2; exit 1; }
sudo -n true || { echo "error: passwordless sudo is required" >&2; exit 1; }
[ -e /dev/kvm ] || { echo "error: /dev/kvm is missing: this server cannot run virtax" >&2; exit 1; }
echo "kvm      present"
if [ -d /sys/firmware/efi ] && od -An -tu1 /sys/firmware/efi/efivars/SecureBoot-* 2>/dev/null | awk '{exit $NF != 1}'; then
  echo "error: Secure Boot is on, and virtax's kernel module cannot load with it: turn it off in the server's firmware" >&2
  exit 1
fi
echo "memory   $(awk '/MemTotal/ {printf "%.1f GiB", $2/1048576}' /proc/meminfo)"
echo "disk     $(df -h --output=avail / | tail -n 1 | tr -d ' ') free on /"
echo "firewall $(sudo -n ufw status 2>/dev/null | head -n 1 || true)"
echo "rp_filter $(sysctl -n net.ipv4.conf.all.rp_filter)"
ip -br -4 addr
REMOTE
  IFACE="$(remote ip -4 route get 1.1.1.1 | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n 1)"
  [[ "$IFACE" =~ ^[A-Za-z0-9._-]+$ ]] || die "could not find the server's outside interface"
  remote ip -4 -o addr show dev "$IFACE" | grep -qF " $HOST/" ||
    die "$HOST is not on $IFACE: the server is behind address translation, so cluster.toml needs writing by hand"
  echo "outside  $IFACE"
}

prepare_server() {
  local kernel boot now packages=""
  kernel="$(remote uname -r)"
  if new_enough "${kernel%%-*}"; then
    echo "kernel $kernel is new enough"
  else
    echo "kernel $kernel is older than $MIN_KERNEL: $KERNEL_PACKAGE will be installed"
    packages="$KERNEL_PACKAGE"
  fi
  # virtax-install refuses a server whose C library is behind Ubuntu's archive,
  # so the server is brought up to date first. A new server may still be running
  # its own first updates: wait for those, and for apt's lock.
  say "updating the server"
  remote bash -s -- $packages <<'REMOTE'
set -euo pipefail
if command -v cloud-init >/dev/null; then timeout 900 cloud-init status --wait >/dev/null || echo "note: cloud-init did not end cleanly"; fi
apt() {
  sudo DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -o DPkg::Lock::Timeout=900 \
    -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@" </dev/null
}
apt update -q
apt upgrade -y
if [ "$#" -gt 0 ]; then apt install -y "$@"; fi
REMOTE
  if [ -z "$packages" ] && ! remote test -e /var/run/reboot-required; then return; fi
  boot="$(remote cat /proc/sys/kernel/random/boot_id)"
  say "restarting the server"
  remote sudo systemctl reboot || true # the connection may drop as it goes down
  for _ in $(seq 1 90); do
    sleep 10
    now="$(remote cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)"
    if [ -n "$now" ] && [ "$now" != "$boot" ]; then
      kernel="$(remote uname -r)"
      new_enough "${kernel%%-*}" || die "the server came back on kernel $kernel, still older than $MIN_KERNEL"
      echo "back on kernel $kernel"
      return
    fi
  done
  die "the server did not come back within 15 minutes: look at its console"
}

write_config() {
  say "writing $WORK/cluster.toml"
  mkdir -p "$WORK"
  cd "$WORK"
  if [ ! -x ./virtax-install ]; then
    curl -fsSL https://storage.googleapis.com/virtax-releases/install-virtax-install.sh -o get-virtax-install.sh
    VIRTAX_VERSION="$VIRTAX_RELEASE" VIRTAX_INSTALL_DIR="$WORK" sh get-virtax-install.sh
  fi
  if [ -e cluster.toml ]; then cp -p cluster.toml "cluster.toml.$(date +%Y%m%d-%H%M%S).bak"; fi
  cat > cluster.toml <<TOML
[release]
url = "https://storage.googleapis.com/virtax-releases"
version = "$VIRTAX_RELEASE"

[cluster]
ssh = "$TARGET"
at = "$HOST"
name_servers = ["1.1.1.1", "8.8.8.8"]

[[cluster.ranges]]
name = "ports"
use = "ports"
blocks = ["$HOST/32"]
only = [{ from = 30000, to = 32767 }]

[[cluster.ranges]]
name = "hosts"
use = "hosts"
blocks = ["$HOST/32"]

[cluster.worker]
outside = "$IFACE"

[[control]]
name = "ctl-0"
# The API has no TLS: keep it off the internet, and reach it through SSH.
api_listen = "127.0.0.1:7400"

[[worker]]
name = "worker-0"

[worker.storage.pools.local]
file = "/var/lib/virtax/pool.img"
size = "$POOL_SIZE"

[[ingress]]
name = "ingress-0"
addresses = ["$HOST"]
TOML
  ./virtax-install up cluster.toml --dry-run
}

check_server
if [ "$MODE" = check ]; then exit 0; fi
if [ "$MODE" = all ]; then prepare_server; fi
write_config
if [ "$MODE" = config ]; then exit 0; fi

say "installing virtax"
./virtax-install up cluster.toml
[ -s .virtax-state/api-key ] || die "no operator API key was saved"

say "done"
cat <<DONE
Keep $WORK/.virtax-state private: it holds the cluster's keys and the API key.
The API has no TLS and listens only on the server itself, so reach it through SSH.
In one terminal, left running:
  ssh -N -L 7400:127.0.0.1:7400 $TARGET
In another:
  export VIRTAX_API=127.0.0.1
  export VIRTAX_API_KEY="\$(cat '$WORK/.virtax-state/api-key')"
  vx node list
DONE
