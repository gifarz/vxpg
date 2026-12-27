//go:build ignore
// SPDX-License-Identifier: GPL-2.0 OR MIT
/*
 * vxpg_tap.bpf.c — Active CO-RE eBPF TCX dataplane probe & egress policy enforcer
 * for Virtax microVM TAP interfaces (IPv4 + IPv6).
 *
 * Attaches at TCX ingress (VM -> host) + egress (host -> VM) on Virtax VM TAPs:
 *   1. Lock-free per-CPU telemetry in BPF_MAP_TYPE_PERCPU_HASH (tap_stats, keyed by
 *      skb->ifindex):
 *        - PostgreSQL wire traffic (TCP port 5432, IPv4 & IPv6): rx/tx bytes,
 *          packets, TCP RST count, and monotonic last_pg_ns for kernel-level
 *          auto-hibernate idle metering.
 *        - All TCP traffic (IPv4 & IPv6): rx/tx bytes, packets, RST count, IPv6 count.
 *        - Active egress policy drops: dropped packet & byte counts.
 *   2. Optional per-TAP active egress policy in BPF_MAP_TYPE_HASH (tap_policy):
 *        - mode = 0 (default): fail-open observation (TCX_NEXT).
 *        - mode = 1 (pg-only egress): on TCX ingress (VM outbound), permits TCP
 *          port 5432 (or configured allowed_port) and VirtaX host service
 *          169.254.169.254:80 (WhoIs/lifecycle events), and returns TCX_DROP
 *          on unauthorized outbound TCP exfiltration attempts.
 */

#include <linux/bpf.h>
#include <linux/if_ether.h>
#include <linux/in.h>
#include <linux/ip.h>
#include <linux/ipv6.h>
#include <linux/tcp.h>
#include <bpf/bpf_endian.h>
#include <bpf/bpf_helpers.h>

#ifndef TCX_NEXT
#define TCX_NEXT -1
#endif

#ifndef TCX_DROP
#define TCX_DROP 2
#endif

#ifndef ETH_P_8021Q
#define ETH_P_8021Q 0x8100
#endif

#ifndef ETH_P_8021AD
#define ETH_P_8021AD 0x88A8
#endif

#ifndef ETH_P_IPV6
#define ETH_P_IPV6 0x86DD
#endif

#define VXPG_PG_PORT 5432
#define VXPG_HOST_SVC_IPV4_HOSTORDER 0xA9FEA9FEU /* 169.254.169.254 */
#define VXPG_HOST_SVC_PORT 80

#define VXPG_POLICY_OBSERVE 0
#define VXPG_POLICY_PG_ONLY_EGRESS 1

struct vxpg_vlan_hdr {
	__be16 h_vlan_TCI;
	__be16 h_vlan_encapsulated_proto;
};

/* 104 bytes, 8-byte aligned (must match TapStats in services/ebpf/stats.go). */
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
	__u64 ipv6_tcp_packets;
	__u64 policy_dropped_packets;
	__u64 policy_dropped_bytes;
	__u32 last_guest_ipv4;
	__u32 reserved_pad;
};

/* 16 bytes (must match TapPolicy in services/ebpf/stats.go). */
struct tap_policy_t {
	__u32 mode;
	__u32 allowed_port;
	__u32 reserved0;
	__u32 reserved1;
};

struct {
	__uint(type, BPF_MAP_TYPE_PERCPU_HASH);
	__uint(max_entries, 1024);
	__type(key, __u32);
	__type(value, struct tap_stats_t);
} tap_stats SEC(".maps");

struct {
	__uint(type, BPF_MAP_TYPE_HASH);
	__uint(max_entries, 1024);
	__type(key, __u32);
	__type(value, struct tap_policy_t);
} tap_policy SEC(".maps");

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

	struct tcphdr *tcp = 0;
	int is_ipv6 = 0;
	__u32 ipv4_saddr_be = 0;
	__u32 ipv4_daddr_be = 0;

	if (h_proto == ETH_P_IP) {
		struct iphdr *ip = nh;
		if ((void *)(ip + 1) > data_end)
			return TCX_NEXT;
		ipv4_saddr_be = ip->saddr;
		if (ip->protocol != IPPROTO_TCP)
			return TCX_NEXT;
		__u32 ihl = (__u32)ip->ihl * 4;
		if (ihl < sizeof(struct iphdr) || ihl > 60)
			return TCX_NEXT;
		tcp = (void *)ip + ihl;
		ipv4_daddr_be = ip->daddr;
	} else if (h_proto == ETH_P_IPV6) {
		struct ipv6hdr *ip6 = nh;
		if ((void *)(ip6 + 1) > data_end)
			return TCX_NEXT;
		if (ip6->nexthdr != IPPROTO_TCP)
			return TCX_NEXT;
		tcp = (struct tcphdr *)(ip6 + 1);
		is_ipv6 = 1;
	} else {
		return TCX_NEXT;
	}

	if ((void *)(tcp + 1) > data_end)
		return TCX_NEXT;

	__u16 sport = bpf_ntohs(tcp->source);
	__u16 dport = bpf_ntohs(tcp->dest);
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

	/* Record guest IPv4 address from outbound (VM -> host) packets so userspace can
	 * correlate TAP ifindex <-> VirtaX Hosted/WhoIs machineId deterministically. */
	if (!is_egress && !is_ipv6 && ipv4_saddr_be != 0)
		st->last_guest_ipv4 = ipv4_saddr_be;

	/*
	 * Active egress policy enforcement on TCX ingress (VM -> host outbound).
	 * When mode == VXPG_POLICY_PG_ONLY_EGRESS, permit outbound PostgreSQL client
	 * traffic (dport == allowed), PostgreSQL server replies (sport == allowed and
	 * NOT an outbound SYN initiation), and VirtaX host service (169.254.169.254:80),
	 * dropping unauthorized outbound TCP ports directly in kernel via TCX_DROP.
	 */
	if (!is_egress) {
		struct tap_policy_t *pol = bpf_map_lookup_elem(&tap_policy, &key);
		if (pol && pol->mode == VXPG_POLICY_PG_ONLY_EGRESS) {
			__u16 allowed = pol->allowed_port ? (__u16)pol->allowed_port : VXPG_PG_PORT;
			int ok_pg = (dport == allowed) || (sport == allowed && !(tcp->syn && !tcp->ack));
			int ok_host_svc = (!is_ipv6 &&
					   ipv4_daddr_be == bpf_htonl(VXPG_HOST_SVC_IPV4_HOSTORDER) &&
					   dport == VXPG_HOST_SVC_PORT);
			if (!ok_pg && !ok_host_svc) {
				st->policy_dropped_packets += 1;
				st->policy_dropped_bytes += pkt_len;
				return TCX_DROP;
			}
		}
	}

	st->all_tcp_packets += 1;
	if (is_ipv6)
		st->ipv6_tcp_packets += 1;
	if (is_egress)
		st->all_tcp_rx_bytes += pkt_len;
	else
		st->all_tcp_tx_bytes += pkt_len;
	if (is_rst)
		st->all_tcp_rst_count += 1;

	if (sport == VXPG_PG_PORT || dport == VXPG_PG_PORT) {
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
