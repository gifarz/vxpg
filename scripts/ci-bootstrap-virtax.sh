#!/usr/bin/env bash
set -euo pipefail

# Bootstrap a live single-node virtax cluster on an Ubuntu 24.04/26.04 KVM host (e.g. GitHub Actions ubuntu-26.04).
# Usage: scripts/ci-bootstrap-virtax.sh <ghcr-image-tag> [cluster-dir]

IMAGE_TAG="${1:-latest}"
CLUSTER_DIR="${2:-$HOME/virtax-ci}"
REPO_LC="${GITHUB_REPOSITORY:-gifarz/vxpg}"
REPO_LC="$(echo "$REPO_LC" | tr '[:upper:]' '[:lower:]')"

echo "=== Host kernel & KVM preflight ==="
uname -a
ls -l /dev/kvm || { echo "ERROR: /dev/kvm not available on this runner"; exit 1; }
if [ -f "/boot/config-$(uname -r)" ]; then
  grep -E 'CONFIG_MAPPING_DIRTY_HELPERS|CONFIG_BPF_SYSCALL|CONFIG_NET_TCX|CONFIG_NF_CT_NETLINK' "/boot/config-$(uname -r)" || true
fi
# virtax 0.1.27 preflight requires nf_conntrack_netlink (built-in or loadable module)
if ! sudo modprobe nf_conntrack_netlink 2>/dev/null; then
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "linux-modules-extra-$(uname -r)" || true
  sudo modprobe nf_conntrack_netlink || true
fi

echo "=== Configure loopback SSH for virtax-install ==="
sudo apt-get update -qq
sudo apt-get install -y -qq openssh-server curl jq ca-certificates gnupg
sudo systemctl enable --now ssh || sudo service ssh start

mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
if [ ! -f "$HOME/.ssh/id_ed25519" ]; then
  ssh-keygen -t ed25519 -N "" -f "$HOME/.ssh/id_ed25519"
fi
grep -qxF "$(cat "$HOME/.ssh/id_ed25519.pub")" "$HOME/.ssh/authorized_keys" 2>/dev/null || \
  cat "$HOME/.ssh/id_ed25519.pub" >> "$HOME/.ssh/authorized_keys"
chmod 600 "$HOME/.ssh/authorized_keys"

cat > "$HOME/.ssh/config" <<EOF
Host ci-self
  HostName 127.0.0.1
  User ${USER}
  IdentityFile ${HOME}/.ssh/id_ed25519
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null
EOF
chmod 600 "$HOME/.ssh/config"
ssh ci-self 'sudo -n true && echo "LOOPBACK_SSH_SUDO_OK"'

echo "=== Ensure PostgreSQL >=17 client tools (psql, pg_dump, pg_restore) ==="
if ! command -v psql >/dev/null 2>&1 || [ "$(psql --version | awk '{print $3}' | cut -d. -f1)" -lt 17 ]; then
  sudo apt-get install -y -qq postgresql-client || true
fi
if ! command -v psql >/dev/null 2>&1 || [ "$(psql --version | awk '{print $3}' | cut -d. -f1)" -lt 17 ]; then
  sudo install -d /usr/share/postgresql-common/pgdg
  sudo curl -fsSLo /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
  CODENAME="$(. /etc/os-release && echo "$VERSION_CODENAME")"
  echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt ${CODENAME}-pgdg main" | \
    sudo tee /etc/apt/sources.list.d/pgdg.list >/dev/null
  sudo apt-get update -qq && sudo apt-get install -y -qq postgresql-client-17
fi
psql --version
pg_dump --version

echo "=== Download virtax-install & vx ==="
mkdir -p "$CLUSTER_DIR"
cd "$CLUSTER_DIR"
curl -fsSLO https://storage.googleapis.com/virtax-releases/latest/virtax-install-linux-x86_64
curl -fsSLO https://storage.googleapis.com/virtax-releases/latest/SHA256SUMS
grep ' virtax-install-linux-x86_64$' SHA256SUMS | sha256sum -c
chmod +x virtax-install-linux-x86_64
mv virtax-install-linux-x86_64 virtax-install

curl -fsSL https://storage.googleapis.com/virtax-releases/install-vx.sh | sh
export PATH="$HOME/.local/bin:$HOME/.virtax/bin:$PATH"

OUTSIDE_IFACE="$(ip route show default | awk '{print $5; exit}')"
HOST_IP="$(ip -4 addr show dev "$OUTSIDE_IFACE" | awk '/inet /{sub(/\/.*/,"",$2); print $2; exit}')"
echo "Detected OUTSIDE_IFACE=${OUTSIDE_IFACE} HOST_IP=${HOST_IP}"

ADMIN_TOKEN="${VXPG_HOST_ADMIN_TOKEN:-$(openssl rand -hex 32)}"
PUT_AWAY_CFG=""
if [ "${VXPG_ENABLE_PUT_AWAY:-0}" = "1" ]; then
  OVERCOMMIT="${VXPG_OVERCOMMIT:-2.0}"
  PUT_AWAY_SIZE="${VXPG_PUT_AWAY_SIZE:-24GiB}"
  PUT_AWAY_FILE="/var/lib/virtax/put-away"
  # Prefer /mnt when it is a real block filesystem (never tmpfs) with more free space than /.
  if [ -d /mnt ]; then
    MNT_FSTYPE=$(df -T /mnt 2>/dev/null | awk 'NR==2{print $2}' || echo "")
    ROOT_AVAIL=$(df -BG --output=avail / 2>/dev/null | tail -n1 | tr -dc '0-9' || echo 0)
    MNT_AVAIL=$(df -BG --output=avail /mnt 2>/dev/null | tail -n1 | tr -dc '0-9' || echo 0)
    if [ "$MNT_FSTYPE" != "tmpfs" ] && [ "${MNT_AVAIL:-0}" -gt "${ROOT_AVAIL:-0}" ]; then
      PUT_AWAY_FILE="/mnt/virtax-put-away"
    fi
  fi
  echo "Configuring virtax put_away: file=${PUT_AWAY_FILE} size=${PUT_AWAY_SIZE} keep=${VXPG_PUT_AWAY_KEEP:-default} overcommit=${OVERCOMMIT}"
  df -h / /mnt 2>/dev/null || df -h /
  # Pre-zero the put_away backing file BEFORE virtax-install up so virtax 0.1.26's
  # away::prepared() sees exact length + written FIEMAP extents (Prepared::Kept in <10 ms)
  # instead of spending >120 s zeroing during worker startup and hitting virtax-install's timeout.
  PUT_AWAY_GIB="$(echo "$PUT_AWAY_SIZE" | sed -E 's/^([0-9]+).*/\1/')"
  if [ -n "$PUT_AWAY_GIB" ] && [ "$PUT_AWAY_GIB" -gt 0 ]; then
    echo "Pre-zeroing ${PUT_AWAY_FILE} (${PUT_AWAY_GIB} GiB) for virtax 0.1.26 FIEMAP Prepared::Kept..."
    sudo mkdir -p "$(dirname "$PUT_AWAY_FILE")"
    sudo rm -f "$PUT_AWAY_FILE"
    T0=$(date +%s)
    sudo dd if=/dev/zero of="$PUT_AWAY_FILE" bs=16M count="$((PUT_AWAY_GIB * 64))" conv=fsync status=none
    T1=$(date +%s)
    echo "Pre-zeroed ${PUT_AWAY_FILE} ($(stat -c%s "$PUT_AWAY_FILE") bytes) in $((T1 - T0))s"
  fi
  if [ -n "${VXPG_PUT_AWAY_KEEP:-}" ]; then
    PUT_AWAY_CFG="overcommit = ${OVERCOMMIT}
put_away = { file = \"${PUT_AWAY_FILE}\", size = \"${PUT_AWAY_SIZE}\", keep = \"${VXPG_PUT_AWAY_KEEP}\" }"
  else
    PUT_AWAY_CFG="overcommit = ${OVERCOMMIT}
put_away = { file = \"${PUT_AWAY_FILE}\", size = \"${PUT_AWAY_SIZE}\" }"
  fi
fi

cat > "$CLUSTER_DIR/cluster.toml" <<EOF
[release]
url = "https://storage.googleapis.com/virtax-releases"
version = "latest"

[cluster]
ssh = "ci-self"
at = "${HOST_IP}"
name_servers = ["1.1.1.1", "8.8.8.8"]

[[cluster.ranges]]
name = "ports"
use = "ports"
blocks = ["${HOST_IP}/32"]
only = [{ from = 30000, to = 32767 }]

[[cluster.ranges]]
name = "hosts"
use = "hosts"
blocks = ["${HOST_IP}/32"]

[cluster.worker]
outside = "${OUTSIDE_IFACE}"
${PUT_AWAY_CFG}

[[control]]
name = "ctl-0"

[[worker]]
name = "worker-0"

[worker.storage.pools.local]
file = "/var/lib/virtax/pool.img"
size = "32GiB"

[[ingress]]
name = "ingress-0"
addresses = ["${HOST_IP}"]

[[cluster.host_services]]
name = "vxpg-host"
at = "169.254.169.254"
image = "ghcr.io/${REPO_LC}/host:${IMAGE_TAG}"
config = { service = "vxpg-host", version = "0.8.0", adminListen = "127.0.0.1:9465", adminToken = "${ADMIN_TOKEN}" }

[[cluster.guest_services]]
name = "vxpg-guest"
image = "ghcr.io/${REPO_LC}/guest:${IMAGE_TAG}"
command = ["/vxpg-guest"]
hooks = ["before-capture", "after-start-from-point", "after-wake"]
EOF

echo "=== Running virtax-install up cluster.toml ==="
./virtax-install up cluster.toml

API_KEY="$(cat "$CLUSTER_DIR/.virtax-state/api-key")"
echo "VIRTAX_API=${HOST_IP}" > "$CLUSTER_DIR/env.sh"
echo "VIRTAX_API_KEY=${API_KEY}" >> "$CLUSTER_DIR/env.sh"
echo "VXPG_HOST_ADMIN_URL=http://127.0.0.1:9465" >> "$CLUSTER_DIR/env.sh"
echo "VXPG_HOST_ADMIN_TOKEN=${ADMIN_TOKEN}" >> "$CLUSTER_DIR/env.sh"
echo "VXPG_TAP_ADMIN_TOKEN=${ADMIN_TOKEN}" >> "$CLUSTER_DIR/env.sh"
chmod 600 "$CLUSTER_DIR/env.sh"

export VIRTAX_API="${HOST_IP}"
export VIRTAX_API_KEY="${API_KEY}"
vx cluster version
vx node list
vx host-service list
vx guest-service list
echo "VIRTAX_CI_BOOTSTRAP_OK"
