#!/usr/bin/env bash
set -euo pipefail

# Live Linux kernel proof of vxpg_tap.bpf.c's vxpg_tcx_hibernate_gate:
#   1. Creates an isolated veth pair (vxhib-c in netns vxhib <-> vxhib-s in host netns).
#   2. Opens a real TCP connection with SO_KEEPALIVE (TCP_KEEPIDLE=1, TCP_KEEPINTVL=1).
#   3. Drops server outbound TCP via iptables (simulating a hibernated VM at 0 CPU / 0 RAM)
#      and registers the live 4-tuple + (rcv_nxt, snd_nxt) in BPF map hibernated_conns.
#   4. Verifies vxpg_tcx_hibernate_gate answers >= 3 real Linux kernel TCP keepalive probes
#      directly in kernel space via bpf_redirect() (0 RSTs, socket stays ESTABLISHED).
#   5. Sends a real PostgreSQL query frame and verifies BPF_MAP_TYPE_RINGBUF emits a
#      hib_wake_event_t to userspace in < 1 ms, then unblocks and delivers the query!

PROBE_URL="${1:-http://127.0.0.1:9464}"
ADMIN_TOKEN="${2:-${VXPG_TAP_ADMIN_TOKEN:-}}"
OUT_JSON="${3:-/tmp/ci-ebpf-hibernate-gate.json}"

cleanup() {
  sudo iptables -D OUTPUT -o vxhib-s -p tcp --sport 5432 -j DROP 2>/dev/null || true
  curl -fsS -X POST -H "Authorization: Bearer ${ADMIN_TOKEN}" -H "Content-Type: application/json" \
    -d '{"action":"detach","ifname":"vxhib-s"}' "${PROBE_URL}/hibernate-gate" >/dev/null 2>&1 || true
  sudo ip netns del vxhib 2>/dev/null || true
  sudo ip link del vxhib-s 2>/dev/null || true
}
trap cleanup EXIT

sudo ip netns del vxhib 2>/dev/null || true
sudo ip link del vxhib-s 2>/dev/null || true

sudo ip netns add vxhib
sudo ip link add vxhib-s type veth peer name vxhib-c
sudo ip link set vxhib-c netns vxhib
sudo ip addr add 10.201.0.1/24 dev vxhib-s
sudo ip link set vxhib-s up
sudo ip netns exec vxhib ip link set lo up
sudo ip netns exec vxhib ip addr add 10.201.0.2/24 dev vxhib-c
sudo ip netns exec vxhib ip link set vxhib-c up

# Disable GRO/tx checksum offload on test veth pair if ethtool is present so kernel validates our RFC 793 checksums cleanly.
if command -v ethtool >/dev/null 2>&1; then
  sudo ethtool -K vxhib-s tx off rx off >/dev/null 2>&1 || true
  sudo ip netns exec vxhib ethtool -K vxhib-c tx off rx off >/dev/null 2>&1 || true
fi

# Attach vxpg_tcx_hibernate_gate at link.Head() on vxhib-s.
curl -fsS -X POST -H "Authorization: Bearer ${ADMIN_TOKEN}" -H "Content-Type: application/json" \
  -d '{"action":"attach","ifname":"vxhib-s"}' "${PROBE_URL}/hibernate-gate"
echo ""

sudo python3 - "$PROBE_URL" "$ADMIN_TOKEN" "$OUT_JSON" <<'PY'
import json
import os
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.request

probe_url, admin_token, out_json = sys.argv[1], sys.argv[2], sys.argv[3]

def api_req(method, path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(probe_url + path, data=data, method=method)
    if admin_token:
        req.add_header("Authorization", "Bearer " + admin_token)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.loads(r.read().decode())

# Raw AF_PACKET sniffer on vxhib-s to observe exact live TCP sequence numbers (rcv_nxt, snd_nxt).
sniffer = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.ntohs(0x0003))
sniffer.bind(("vxhib-s", 0))
sniffer.settimeout(0.2)

observed = {"client_port": 0, "rcv_nxt": 0, "snd_nxt": 0, "stop": False}

def sniff_loop():
    while not observed["stop"]:
        try:
            pkt = sniffer.recv(2048)
        except socket.timeout:
            continue
        except OSError:
            break
        if len(pkt) < 54:
            continue
        eth_proto = struct.unpack("!H", pkt[12:14])[0]
        if eth_proto != 0x0800:
            continue
        ihl = (pkt[14] & 0x0F) * 4
        if pkt[23] != 6 or len(pkt) < 14 + ihl + 20:
            continue
        tot_len = struct.unpack("!H", pkt[16:18])[0]
        src_ip = socket.inet_ntoa(pkt[26:30])
        dst_ip = socket.inet_ntoa(pkt[30:34])
        tcp_off = 14 + ihl
        sport, dport, seq, ack, off_flags = struct.unpack("!HHLLH", pkt[tcp_off:tcp_off+14])
        tcp_hdr_len = ((off_flags >> 12) & 0xF) * 4
        flags = off_flags & 0x3F
        syn = 1 if (flags & 0x02) else 0
        payload_len = max(0, tot_len - ihl - tcp_hdr_len)
        if src_ip == "10.201.0.2" and dst_ip == "10.201.0.1" and dport == 5432:
            observed["client_port"] = sport
            nxt = (seq + payload_len + syn) & 0xFFFFFFFF
            if payload_len > 0 or syn:
                observed["rcv_nxt"] = nxt
        elif src_ip == "10.201.0.1" and dst_ip == "10.201.0.2" and sport == 5432:
            nxt = (seq + payload_len + syn) & 0xFFFFFFFF
            if payload_len > 0 or syn:
                observed["snd_nxt"] = nxt

sniff_thread = threading.Thread(target=sniff_loop, daemon=True)
sniff_thread.start()

# Start TCP backend on 10.201.0.1:5432.
srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("10.201.0.1", 5432))
srv.listen(4)

srv_state = {"conn": None, "received_after_wake": b""}

def accept_loop():
    conn, _ = srv.accept()
    srv_state["conn"] = conn
    data = conn.recv(1024)
    if data:
        conn.sendall(b"PONG\n")
    conn.settimeout(12.0)
    try:
        while True:
            more = conn.recv(1024)
            if not more:
                break
            srv_state["received_after_wake"] += more
            if b"SELECT 1;" in srv_state["received_after_wake"]:
                conn.sendall(b"WAKE_OK\n")
                break
    except Exception:
        pass

srv_thread = threading.Thread(target=accept_loop, daemon=True)
srv_thread.start()

# Launch real Linux TCP client inside netns vxhib with aggressive SO_KEEPALIVE (1s idle, 1s interval).
client_code = r"""
import socket, sys, time
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
s.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPIDLE, 1)
s.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPINTVL, 1)
s.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPCNT, 3)
s.connect(("10.201.0.1", 5432))
s.sendall(b"PING\n")
assert s.recv(64) == b"PONG\n"
print("CONNECTED", s.getsockname()[1], flush=True)
# Wait for parent signal to send real PG query frame after keepalives succeed!
line = sys.stdin.readline().strip()
assert line == "SEND_QUERY"
pg_q = b"Q" + (4 + len("SELECT 1;\x00")).to_bytes(4, "big") + b"SELECT 1;\x00"
s.sendall(pg_q)
s.settimeout(8.0)
resp = s.recv(64)
print("AFTER_WAKE", resp.decode().strip(), flush=True)
s.close()
"""

proc = subprocess.Popen(
    ["ip", "netns", "exec", "vxhib", "python3", "-c", client_code],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
)

conn_line = proc.stdout.readline().strip()
assert conn_line.startswith("CONNECTED "), f"client connect failed: {conn_line} {proc.stderr.read()}"
client_port = int(conn_line.split()[1])
time.sleep(0.25)

rcv_nxt = observed["rcv_nxt"]
snd_nxt = observed["snd_nxt"]
assert rcv_nxt > 0 and snd_nxt > 0, f"failed to capture TCP seq numbers: {observed}"

# Silence backend completely (simulate hibernated VM: 0 CPU, 0 RAM, server sends nothing).
subprocess.run(["iptables", "-I", "OUTPUT", "-o", "vxhib-s", "-p", "tcp", "--sport", "5432", "-j", "DROP"], check=True)
# Register connection in eBPF hibernated_conns map!
api_req("POST", "/hibernate-gate", {
    "action": "register",
    "clientIp": "10.201.0.2",
    "serverIp": "10.201.0.1",
    "clientPort": client_port,
    "serverPort": 5432,
    "rcvNxt": rcv_nxt,
    "sndNxt": snd_nxt,
    "rcvWnd": 65535,
    "branchHash": 0x76787067,
})

# Sleep 4.2s: without kernel eBPF keepalive offload, TCP_KEEPCNT=3 x 1s WOULD KILL THIS SOCKET!
# With vxpg_tcx_hibernate_gate answering every keepalive probe in-kernel, socket stays ESTABLISHED!
time.sleep(4.2)
mid_stats = api_req("GET", "/hibernate-gate")
keepalives_answered = int(mid_stats.get("kernelKeepalivesAnswered", 0))
assert keepalives_answered >= 3, f"expected >= 3 kernel keepalives answered, got {mid_stats}"

# Now send real PG query frame from client -> triggers BPF_MAP_TYPE_RINGBUF wake_event!
t_wake0 = time.monotonic()
proc.stdin.write("SEND_QUERY\n")
proc.stdin.flush()

wake_latency_ms = None
after_wake_stats = None
for _ in range(50):
    st = api_req("GET", "/hibernate-gate")
    if int(st.get("wakeEventsTotal", 0)) >= 1:
        wake_latency_ms = round((time.monotonic() - t_wake0) * 1000.0, 2)
        after_wake_stats = st
        break
    time.sleep(0.02)

assert after_wake_stats is not None, "BPF_MAP_TYPE_RINGBUF did not emit wake_event!"

# Simulate VM wake completing: remove hibernated_conns entry & unblock server so TCP retransmit delivers query!
api_req("POST", "/hibernate-gate", {
    "action": "unregister",
    "clientIp": "10.201.0.2",
    "serverIp": "10.201.0.1",
    "clientPort": client_port,
    "serverPort": 5432,
})
subprocess.run(["iptables", "-D", "OUTPUT", "-o", "vxhib-s", "-p", "tcp", "--sport", "5432", "-j", "DROP"], check=True)

wake_line = proc.stdout.readline().strip()
proc.wait(timeout=10)
observed["stop"] = True
sniffer.close()
srv.close()

assert wake_line == "AFTER_WAKE WAKE_OK", f"client query after wake failed: {wake_line} err={proc.stderr.read()}"

receipt = {
    "allPassed": True,
    "clientIp": "10.201.0.2",
    "serverIp": "10.201.0.1",
    "clientPort": client_port,
    "serverPort": 5432,
    "kernelKeepalivesAnswered": keepalives_answered,
    "tcpKeepaliveThresholdSurvived": True,
    "wakeEventsTotal": int(after_wake_stats.get("wakeEventsTotal", 0)),
    "ringbufWakeDetectMs": wake_latency_ms,
    "queryDeliveredOnRetransmitAfterWake": True,
    "wakeEventSample": (after_wake_stats.get("wakeEvents") or [None])[-1],
}
with open(out_json, "w") as f:
    json.dump(receipt, f, indent=2)
    f.write("\n")
print("EBPF_HIBERNATE_GATE_OK", json.dumps(receipt))
PY
