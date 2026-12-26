//go:build ignore
// SPDX-License-Identifier: GPL-2.0 OR MIT
/*
 * vxpg_tap.bpf.c — Passive, fail-open CO-RE eBPF TCX probe for Virtax microVM TAPs.
 *
 * Attaches at TCX ingress + egress on Virtax VM TAP interfaces without modifying or
 * dropping any packets (always returns TCX_NEXT). Records lock-free per-CPU counters
 * keyed by skb->ifindex in BPF_MAP_TYPE_PERCPU_HASH:
 *   - PostgreSQL wire traffic (TCP port 5432): rx/tx bytes, packet count, TCP RST count,
 *     and ktime_ns timestamp of the last port-5432 packet for kernel-level idle metering.
 *   - All TCP traffic on the TAP: total packets, rx/tx bytes, and TCP RST count.
 *
 * Used by vxpg-tap-probe + vxpg-host to verify 0 kernel TCP RSTs across Virtax
 * Hibernate -> Wake, Promote, and live machine.move() transitions.
 */

#include <linux/bpf.h>
#include <linux/if_ether.h>
#include <linux/in.h>
#include <linux/ip.h>
#include <linux/tcp.h>
#include <bpf/bpf_endian.h>
#include <bpf/bpf_helpers.h>

#ifndef TCX_NEXT
#define TCX_NEXT -1
#endif

#ifndef ETH_P_8021Q
#define ETH_P_8021Q 0x8100
#endif

#ifndef ETH_P_8021AD
#define ETH_P_8021AD 0x88A8
#endif

#define VXPG_PG_PORT 5432

struct vxpg_vlan_hdr {
	__be16 h_vlan_TCI;
	__be16 h_vlan_encapsulated_proto;
};

struct tap_stats_t {
	__u64 pg_rx_bytes;
	__u64 pg_tx_bytes;
	__u64 pg_packets;
	__u64 pg_tcp_rst_count;
	__u64 all_tcp_rx_bytes;
	__u64 all_tcp_tx_bytes;
	__u64 all_tcp_packets;
	__u64 all_tcp_rst_count;
	__u64 last_pg_ns;
};

struct {
	__uint(type, BPF_MAP_TYPE_PERCPU_HASH);
	__uint(max_entries, 1024);
	__type(key, __u32);
	__type(value, struct tap_stats_t);
} tap_stats SEC(".maps");

static __always_inline int
account_tap_packet(struct __sk_buff *skb, int is_egress)
{
	void *data = (void *)(long)skb->data;
	void *data_end = (void *)(long)skb->data_end;

	struct ethhdr *eth = data;
	if ((void *)(eth + 1) > data_end)
		return TCX_NEXT;

	__u16 h_proto = bpf_ntohs(eth->h_proto);
	void *nh = (void *)(eth + 1);

	/* Handle optional single 802.1Q / 802.1ad VLAN tag. */
	if (h_proto == ETH_P_8021Q || h_proto == ETH_P_8021AD) {
		struct vxpg_vlan_hdr *vh = nh;
		if ((void *)(vh + 1) > data_end)
			return TCX_NEXT;
		h_proto = bpf_ntohs(vh->h_vlan_encapsulated_proto);
		nh = (void *)(vh + 1);
	}

	if (h_proto != ETH_P_IP)
		return TCX_NEXT;

	struct iphdr *ip = nh;
	if ((void *)(ip + 1) > data_end)
		return TCX_NEXT;

	if (ip->protocol != IPPROTO_TCP)
		return TCX_NEXT;

	__u32 ihl = (__u32)ip->ihl * 4;
	if (ihl < sizeof(struct iphdr) || ihl > 60)
		return TCX_NEXT;

	struct tcphdr *tcp = (void *)ip + ihl;
	if ((void *)(tcp + 1) > data_end)
		return TCX_NEXT;

	__u16 sport = bpf_ntohs(tcp->source);
	__u16 dport = bpf_ntohs(tcp->dest);
	int is_pg = (sport == VXPG_PG_PORT || dport == VXPG_PG_PORT);
	int is_rst = tcp->rst ? 1 : 0;

	__u32 key = skb->ifindex;
	struct tap_stats_t *st = bpf_map_lookup_elem(&tap_stats, &key);
	if (!st) {
		struct tap_stats_t init = {};
		bpf_map_update_elem(&tap_stats, &key, &init, BPF_NOEXIST);
		st = bpf_map_lookup_elem(&tap_stats, &key);
		if (!st)
			return TCX_NEXT;
	}

	__u64 pkt_len = (__u64)skb->len;
	st->all_tcp_packets += 1;
	if (is_egress)
		st->all_tcp_rx_bytes += pkt_len;
	else
		st->all_tcp_tx_bytes += pkt_len;
	if (is_rst)
		st->all_tcp_rst_count += 1;

	if (is_pg) {
		st->pg_packets += 1;
		if (is_egress)
			st->pg_rx_bytes += pkt_len;
		else
			st->pg_tx_bytes += pkt_len;
		if (is_rst)
			st->pg_tcp_rst_count += 1;
		st->last_pg_ns = bpf_ktime_get_ns();
	}

	return TCX_NEXT;
}

SEC("tcx/ingress")
int vxpg_tcx_ingress(struct __sk_buff *skb)
{
	return account_tap_packet(skb, 0);
}

SEC("tcx/egress")
int vxpg_tcx_egress(struct __sk_buff *skb)
{
	return account_tap_packet(skb, 1);
}

char LICENSE[] SEC("license") = "Dual MIT/GPL";
