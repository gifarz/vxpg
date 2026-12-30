#!/usr/bin/env bash
set -euo pipefail

# Bootstrap a 2-worker NVMe-oF TCP virtax cluster inside a nested KVM runner
# (e.g. GitHub Actions ubuntu-26.04 with /dev/kvm) for publicly reproducible Exp L
# live machine.move() + hard worker failover proofs.
# Usage: scripts/ci-bootstrap-2worker-nvmeof.sh <ghcr-image-tag> [work-dir] [tap-probe-bin] [bpf-obj]

IMAGE_TAG="${1:-latest}"
WORK_DIR="${2:-$HOME/virtax-2w-ci}"
TAP_PROBE_BIN="${3:-}"
BPF_OBJ="${4:-}"
REPO_LC="${GITHUB_REPOSITORY:-gifarz/vxpg}"
REPO_LC="$(echo "$REPO_LC" | tr '[:upper:]' '[:lower:]')"

echo "=== 1. Host KVM & nested virtualization preflight ==="
uname -a
ls -l /dev/kvm || { echo "ERROR: /dev/kvm not available"; exit 1; }
for mod in kvm_intel kvm_amd; do
  if [ -f "/sys/module/${mod}/parameters/nested" ]; then
    echo "${mod}.nested = $(cat /sys/module/${mod}/parameters/nested)"
  fi
done

sudo apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
  openssh-server qemu-system-x86 qemu-utils cloud-image-utils dnsmasq iptables curl jq ca-certificates openssh-client postgresql-client

sudo systemctl enable --now ssh || sudo service ssh start

mkdir -p "$WORK_DIR" "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
if [ ! -f "$WORK_DIR/id_ed25519" ]; then
  ssh-keygen -t ed25519 -N "" -f "$WORK_DIR/id_ed25519"
fi
PUBKEY="$(cat "$WORK_DIR/id_ed25519.pub")"
grep -qxF "$PUBKEY" "$HOME/.ssh/authorized_keys" 2>/dev/null || echo "$PUBKEY" >> "$HOME/.ssh/authorized_keys"
chmod 600 "$HOME/.ssh/authorized_keys"

echo "=== 2. Setup br0 (192.168.100.1 ctl-0 + 192.168.100.2 ingress-0) + tap0 + tap1 + NAT + dnsmasq ==="
sudo systemctl stop dnsmasq 2>/dev/null || true
sudo pkill -f "dnsmasq.*vx2w" 2>/dev/null || true
for t in tap0 tap1; do
  sudo ip link set "$t" down 2>/dev/null || true
  sudo ip link del "$t" 2>/dev/null || true
done
sudo ip link set br0 down 2>/dev/null || true
sudo ip link del br0 2>/dev/null || true

sudo ip link add name br0 type bridge
sudo ip addr add 192.168.100.1/24 dev br0
sudo ip addr add 192.168.100.2/24 dev br0
sudo ip link set br0 up

for t in tap0 tap1; do
  sudo ip tuntap add dev "$t" mode tap user root
  sudo ip link set "$t" master br0
  sudo ip link set "$t" up
done

sudo sysctl -w net.ipv4.ip_forward=1 >/dev/null
OUT_IF="$(ip route show default | awk '/default/{print $5; exit}')"
echo "Host uplink interface: $OUT_IF"
sudo iptables -t nat -C POSTROUTING -s 192.168.100.0/24 -o "$OUT_IF" -j MASQUERADE 2>/dev/null || \
  sudo iptables -t nat -A POSTROUTING -s 192.168.100.0/24 -o "$OUT_IF" -j MASQUERADE
sudo iptables -C FORWARD -i br0 -j ACCEPT 2>/dev/null || sudo iptables -I FORWARD 1 -i br0 -j ACCEPT
sudo iptables -C FORWARD -o br0 -j ACCEPT 2>/dev/null || sudo iptables -I FORWARD 1 -o br0 -j ACCEPT

cat > /tmp/dnsmasq-vx2w.conf <<'EOF'
interface=br0
bind-interfaces
port=0
dhcp-range=192.168.100.50,192.168.100.99,12h
dhcp-host=52:54:00:12:34:10,virtax-node0,192.168.100.10,infinite
dhcp-host=52:54:00:12:34:11,virtax-node1,192.168.100.11,infinite
dhcp-option=option:router,192.168.100.1
dhcp-option=option:dns-server,1.1.1.1,8.8.8.8
dhcp-leasefile=/tmp/dnsmasq-vx2w.leases
EOF
rm -f /tmp/dnsmasq-vx2w.leases
sudo dnsmasq --conf-file=/tmp/dnsmasq-vx2w.conf

echo "=== 3. Download Ubuntu 26.04 cloud image (ships kernel 6.18+/7.0 with dirty helpers + TCX) ==="
cd "$WORK_DIR"
BASE_IMG="$WORK_DIR/resolute-base.img"
if [ ! -f "$BASE_IMG" ]; then
  curl -fsSLo "$BASE_IMG" https://cloud-images.ubuntu.com/resolute/current/resolute-server-cloudimg-amd64.img
fi

make_seed() {
  local name="$1"
  cat > "$WORK_DIR/user-data-${name}" <<EOF
#cloud-config
hostname: ${name}
manage_etc_hosts: true
users:
  - name: ubuntu
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    ssh_authorized_keys:
      - ${PUBKEY}
ssh_pwauth: false
EOF
  cat > "$WORK_DIR/meta-data-${name}" <<EOF
instance-id: ${name}-01
local-hostname: ${name}
EOF
  cloud-localds "$WORK_DIR/seed-${name}.iso" "$WORK_DIR/user-data-${name}" "$WORK_DIR/meta-data-${name}"
}

make_seed virtax-node0
make_seed virtax-node1

rm -f virtax-node0.qcow2 virtax-node1.qcow2 console-node0.log console-node1.log
qemu-img create -f qcow2 -F qcow2 -b "$BASE_IMG" virtax-node0.qcow2 32G
qemu-img create -f qcow2 -F qcow2 -b "$BASE_IMG" virtax-node1.qcow2 32G
sudo chmod 666 /dev/kvm

echo "=== 4. Boot virtax-node0 (4 vCPU / 5 GiB) and virtax-node1 (4 vCPU / 5 GiB) ==="
sudo qemu-system-x86_64 \
  -enable-kvm -cpu host \
  -smp 4 -m 5120 \
  -drive file="$WORK_DIR/virtax-node0.qcow2",if=virtio,cache=unsafe,aio=threads \
  -drive file="$WORK_DIR/seed-virtax-node0.iso",media=cdrom,if=virtio \
  -netdev tap,id=net0,ifname=tap0,script=no,downscript=no \
  -device virtio-net-pci,netdev=net0,mac=52:54:00:12:34:10 \
  -display none -serial file:"$WORK_DIR/console-node0.log" -pidfile "$WORK_DIR/qemu-node0.pid" -daemonize

sudo qemu-system-x86_64 \
  -enable-kvm -cpu host \
  -smp 4 -m 5120 \
  -drive file="$WORK_DIR/virtax-node1.qcow2",if=virtio,cache=unsafe,aio=threads \
  -drive file="$WORK_DIR/seed-virtax-node1.iso",media=cdrom,if=virtio \
  -netdev tap,id=net0,ifname=tap1,script=no,downscript=no \
  -device virtio-net-pci,netdev=net0,mac=52:54:00:12:34:11 \
  -display none -serial file:"$WORK_DIR/console-node1.log" -pidfile "$WORK_DIR/qemu-node1.pid" -daemonize

cat > "$HOME/.ssh/config" <<EOF
Host virtax-ctl
  HostName 127.0.0.1
  User ${USER}
  IdentityFile ${WORK_DIR}/id_ed25519
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null

Host virtax-node0
  HostName 192.168.100.10
  User ubuntu
  IdentityFile ${WORK_DIR}/id_ed25519
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null

Host virtax-node1
  HostName 192.168.100.11
  User ubuntu
  IdentityFile ${WORK_DIR}/id_ed25519
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null
EOF
chmod 600 "$HOME/.ssh/config"

ssh -o BatchMode=yes virtax-ctl 'sudo -n true && echo "CTL_HOST_SSH_OK"'

echo "=== 5. Wait for SSH + nested /dev/kvm on both VMs ==="
for h in virtax-node0 virtax-node1; do
  ok=0
  for i in $(seq 1 90); do
    if ssh -o ConnectTimeout=2 -o BatchMode=yes "$h" "echo $h UP && uname -r && ls -l /dev/kvm" 2>/dev/null; then
      ok=1
      break
    fi
    sleep 2
  done
  if [ "$ok" -ne 1 ]; then
    echo "FAILED waiting for $h"
    cat /tmp/dnsmasq-vx2w.leases 2>/dev/null || true
    tail -n 50 "$WORK_DIR/console-${h#virtax-}.log" 2>/dev/null || true
    exit 1
  fi
done

echo "=== 6. Setup NVMe-oF TCP target (prefer L1 host 192.168.100.1:4420 to avoid double-qcow2 I/O; fallback to virtax-node0) ==="
for h in virtax-node0 virtax-node1; do
  ssh "$h" 'sudo bash -s' <<'MODS'
set -euo pipefail
if ! modprobe nvme_tcp 2>/dev/null || ! modprobe nf_conntrack_netlink 2>/dev/null; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "linux-modules-extra-$(uname -r)" || true
fi
modprobe nvme_tcp
modprobe nf_conntrack_netlink || true
MODS
done

NVMET_HOST_IP="192.168.100.10"
if sudo modprobe nvmet 2>/dev/null && sudo modprobe nvmet_tcp 2>/dev/null; then
  echo "Using L1 host kernel nvmet_tcp at 192.168.100.1:4420 (zero double-qcow2 overhead!)"
  NVMET_HOST_IP="192.168.100.1"
  sudo bash -s <<'NVMET_HOST'
set -euo pipefail
mountpoint -q /sys/kernel/config || mount -t configfs none /sys/kernel/config
truncate -s 256G /var/lib/nvmet-pool-l1.img
LOOP="$(losetup -f --show /var/lib/nvmet-pool-l1.img)"
echo "Attached L1 sparse 256G backing loop device: $LOOP"

SUB=/sys/kernel/config/nvmet/subsystems/nqn.2026-12.vxpg:virtax-pool
mkdir -p "$SUB"
echo 1 > "$SUB/attr_allow_any_host"

mkdir -p "$SUB/namespaces/1"
echo -n "$LOOP" > "$SUB/namespaces/1/device_path"
echo 1 > "$SUB/namespaces/1/buffered_io" 2>/dev/null || true
echo "11223344-5566-4777-8888-99aabbccddee" > "$SUB/namespaces/1/device_nguid"
echo 1 > "$SUB/namespaces/1/enable"

PORT=/sys/kernel/config/nvmet/ports/1
mkdir -p "$PORT"
echo "192.168.100.1" > "$PORT/addr_traddr"
echo "tcp" > "$PORT/addr_trtype"
echo "4420" > "$PORT/addr_trsvcid"
echo "ipv4" > "$PORT/addr_adrfam"
ln -s "$SUB" "$PORT/subsystems/nqn.2026-12.vxpg:virtax-pool"

ss -tlnp | grep 4420
echo "L1_NVMET_TARGET_LISTENING_OK"
NVMET_HOST
else
  echo "L1 host nvmet_tcp unavailable; hosting nvmet_tcp on virtax-node0 (192.168.100.10:4420)"
  ssh virtax-node0 'sudo bash -s' <<'NVMET'
set -euo pipefail
modprobe nvmet
modprobe nvmet_tcp
mountpoint -q /sys/kernel/config || mount -t configfs none /sys/kernel/config

truncate -s 256G /var/lib/nvmet-pool.img
LOOP="$(losetup -f --show /var/lib/nvmet-pool.img)"
echo "Attached sparse 256G backing loop device: $LOOP"

SUB=/sys/kernel/config/nvmet/subsystems/nqn.2026-12.vxpg:virtax-pool
mkdir -p "$SUB"
echo 1 > "$SUB/attr_allow_any_host"

mkdir -p "$SUB/namespaces/1"
echo -n "$LOOP" > "$SUB/namespaces/1/device_path"
echo 1 > "$SUB/namespaces/1/buffered_io" 2>/dev/null || true
echo "11223344-5566-4777-8888-99aabbccddee" > "$SUB/namespaces/1/device_nguid"
echo 1 > "$SUB/namespaces/1/enable"

PORT=/sys/kernel/config/nvmet/ports/1
mkdir -p "$PORT"
echo "192.168.100.10" > "$PORT/addr_traddr"
echo "tcp" > "$PORT/addr_trtype"
echo "4420" > "$PORT/addr_trsvcid"
echo "ipv4" > "$PORT/addr_adrfam"
ln -s "$SUB" "$PORT/subsystems/nqn.2026-12.vxpg:virtax-pool"

ss -tlnp | grep 4420
echo "NVMET_TARGET_LISTENING_OK"
NVMET
fi

ssh -n virtax-node0 "nc -zv -w 3 ${NVMET_HOST_IP} 4420 && echo 'NODE0_REACHES_NVMET_4420'"
ssh -n virtax-node1 "nc -zv -w 3 ${NVMET_HOST_IP} 4420 && echo 'NODE1_REACHES_NVMET_4420'"

echo "=== 7. Install virtax-install & provision 2-worker virtax cluster ==="
cd "$WORK_DIR"
curl -fsSLO https://storage.googleapis.com/virtax-releases/latest/virtax-install-linux-x86_64
curl -fsSLO https://storage.googleapis.com/virtax-releases/latest/SHA256SUMS
grep ' virtax-install-linux-x86_64$' SHA256SUMS | sha256sum -c
chmod +x virtax-install-linux-x86_64
mv virtax-install-linux-x86_64 virtax-install

curl -fsSL https://storage.googleapis.com/virtax-releases/install-vx.sh | sh
export PATH="$HOME/.local/bin:$HOME/.virtax/bin:$PATH"

NODE0_IF="$(ssh -n virtax-node0 "ip route show default | awk '{print \$5; exit}'")"
echo "Detected guest worker uplink interface: $NODE0_IF"

ADMIN_TOKEN="${VXPG_HOST_ADMIN_TOKEN:-$(openssl rand -hex 32)}"

cat > "$WORK_DIR/cluster.toml" <<EOF
[release]
url = "https://storage.googleapis.com/virtax-releases"
version = "latest"

[cluster]
name_servers = ["1.1.1.1", "8.8.8.8"]

[[cluster.ranges]]
name = "ports"
use = "ports"
blocks = ["192.168.100.2/32"]
only = [{ from = 30000, to = 32767 }]

[[cluster.ranges]]
name = "hosts"
use = "hosts"
blocks = ["192.168.100.2/32"]

[cluster.worker]
outside = "${NODE0_IF}"

[cluster.worker.storage]
local = "/var/lib/virtax/storage"

[cluster.worker.storage.target]
paths = ["${NVMET_HOST_IP}:4420"]
subsystem = "nqn.2026-12.vxpg:virtax-pool"

[cluster.worker.storage.pools.storage-1]
nguid = "11223344-5566-4777-8888-99aabbccddee"

[[control]]
name = "ctl-0"
ssh = "virtax-ctl"
at = "192.168.100.1"

[[worker]]
name = "worker-0"
ssh = "virtax-node0"
at = "192.168.100.10"

[worker.storage.target]
host_nqn = "nqn.2026-12.vxpg:worker-0"
host_id = "00000000-0000-4000-8000-000000000010"

[[worker]]
name = "worker-1"
ssh = "virtax-node1"
at = "192.168.100.11"

[worker.storage.target]
host_nqn = "nqn.2026-12.vxpg:worker-1"
host_id = "00000000-0000-4000-8000-000000000011"

[[ingress]]
name = "ingress-0"
ssh = "virtax-ctl"
at = "192.168.100.2"
addresses = ["192.168.100.2"]

[[cluster.host_services]]
name = "vxpg-host"
at = "169.254.169.254"
image = "ghcr.io/${REPO_LC}/host:${IMAGE_TAG}"
config = { service = "vxpg-host", version = "0.8.0", adminListen = "0.0.0.0:9465", adminToken = "${ADMIN_TOKEN}" }

[[cluster.guest_services]]
name = "vxpg-guest"
image = "ghcr.io/${REPO_LC}/guest:${IMAGE_TAG}"
command = ["/vxpg-guest"]
hooks = ["before-capture", "after-start-from-point", "after-wake"]
EOF

./virtax-install up cluster.toml

if [ -n "$TAP_PROBE_BIN" ] && [ -n "$BPF_OBJ" ] && [ -f "$TAP_PROBE_BIN" ] && [ -f "$BPF_OBJ" ]; then
  echo "=== 8. Deploy vxpg-tap-probe (stateful eBPF TCX + /dev/virtax-control) on BOTH workers ==="
  for h in virtax-node0 virtax-node1; do
    scp -q "$TAP_PROBE_BIN" "$BPF_OBJ" "${h}:/tmp/"
    ssh -n "$h" "sudo mv /tmp/vxpg-tap-probe /usr/local/bin/vxpg-tap-probe && sudo mv /tmp/vxpg_tap.bpf.o /usr/local/lib/vxpg_tap.bpf.o && sudo chmod +x /usr/local/bin/vxpg-tap-probe && sudo systemctl stop vxpg-tap-probe.service 2>/dev/null || true; sudo systemctl reset-failed vxpg-tap-probe.service 2>/dev/null || true; sudo systemd-run --unit=vxpg-tap-probe /usr/local/bin/vxpg-tap-probe --bpf-obj /usr/local/lib/vxpg_tap.bpf.o --listen 127.0.0.1:9464 --pin /sys/fs/bpf/vxpg_tap_stats --stats-file /run/vxpg-tap-stats.json --virtax-control-file /run/vxpg-virtax-control.json --admin-token ${ADMIN_TOKEN} && sleep 1 && curl -fsS http://127.0.0.1:9464/health && echo '' && curl -fsS http://127.0.0.1:9464/virtax-control | head -c 300 && echo ''"
  done
fi

API_KEY="$(cat "$WORK_DIR/.virtax-state/api-key")"
echo "VIRTAX_API=192.168.100.1" > "$WORK_DIR/env.sh"
echo "VIRTAX_API_KEY=${API_KEY}" >> "$WORK_DIR/env.sh"
echo "VXPG_HOST_ADMIN_TOKEN=${ADMIN_TOKEN}" >> "$WORK_DIR/env.sh"
echo "VXPG_TAP_ADMIN_TOKEN=${ADMIN_TOKEN}" >> "$WORK_DIR/env.sh"
echo "VXPG_HOST_ADMIN_URL=http://192.168.100.10:9465" >> "$WORK_DIR/env.sh"
echo "VXPG_WORKER_ADMIN_URLS=worker-0=http://192.168.100.10:9465,worker-1=http://192.168.100.11:9465" >> "$WORK_DIR/env.sh"
chmod 600 "$WORK_DIR/env.sh"

export VIRTAX_API="192.168.100.1"
export VIRTAX_API_KEY="${API_KEY}"
vx cluster version
vx node list
vx host-service list
vx guest-service list
echo "TWO_WORKER_CI_BOOTSTRAP_OK"
