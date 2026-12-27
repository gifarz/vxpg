//go:build ignore
// SPDX-License-Identifier: GPL-2.0 OR MIT
/*
 * vxpg_tap.bpf.c — Stateful CO-RE eBPF TCX default-deny firewall & telemetry probe
 * for Virtax microVM TAP interfaces (IPv4 + IPv6).
 *
 * Attaches at TCX ingress (VM -> host) + egress (host -> VM) with link.Head():
 *   1. Lock-free per-CPU telemetry in BPF_MAP_TYPE_PERCPU_HASH (tap_stats, keyed by
 *      skb->ifindex, 136 bytes):
 *        - PostgreSQL wire traffic (TCP port 5432, IPv4 & IPv6): rx/tx bytes,
 *          packets, TCP RST count, and monotonic last_pg_ns for kernel-level
 *          auto-hibernate idle metering.
 *        - All TCP traffic (IPv4 & IPv6): rx/tx bytes, packets, RST count, IPv6 count.
 *        - Granular kernel drop counters: total, non-TCP/L2, fragments/IPv6-ext,
 *          IPv4 source-IP anti-spoofing, and stateful conntrack violations.
 *   2. Stateful connection tracker in BPF_MAP_TYPE_LRU_HASH (pg_conntrack, 65536 entries):
 *        - Records inbound (host -> VM) TCP connections targeting PostgreSQL's port
 *          so outbound server replies (sport == allowed_port) are permitted ONLY for
 *          established inbound sessions, blocking unsolicited covert sport==5432 channels.
 *   3. Per-TAP active policy in BPF_MAP_TYPE_HASH (tap_policy, 16 bytes):
 *        - mode = 0 (observe): fail-open observation (TCX_NEXT), still populating
 *          pg_conntrack so enabling pg-only on a running VM preserves active psql sessions.
 *        - mode = 1 (pg-only default-deny): on TCX ingress (VM -> host outbound):
 *            * ALLOW L2 ARP (ETH_P_ARP) and ICMPv6 Neighbor Discovery (types 133-136).
 *            * DROP any IPv4 packet whose saddr != expected_guest_ipv4 (WhoIs anti-spoof).
 *            * DROP all IPv4 fragments (non-zero offset or IP_MF) and all IPv6 extension
 *              headers (including IPv6 Fragment header 44) so fragments cannot bypass L4 policy.
 *            * DEFAULT-DENY all non-TCP protocols (UDP/DNS/QUIC, ICMPv4, ICMPv6 echo, raw IP).
 *            * ALLOW TCP strictly to 169.254.169.254:80 (guest-only /identity & /event),
 *              replies matching an active pg_conntrack entry (sport == allowed_port &&
 *              !(SYN && !ACK)), or outbound dport == allowed_port ONLY when opt-in flag
 *              VXPG_POLICY_FLAG_ALLOW_OUTBOUND_PG is set (replication/basebackup).
 *            * DROP everything else via TCX_DROP.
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

#ifndef ETH_P_ARP
#define ETH_P_ARP 0x0806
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

#ifndef IPPROTO_ICMPV6
#define IPPROTO_ICMPV6 58
#endif

#define IP_MF_FLAG 0x2000
#define IP_OFFSET_MASK 0x1FFF

#define VXPG_PG_PORT 5432
#define VXPG_HOST_SVC_IPV4_HOSTORDER 0xA9FEA9FEU /* 169.254.169.254 */
#define VXPG_HOST_SVC_PORT 80

#define VXPG_POLICY_OBSERVE 0
#define VXPG_POLICY_PG_ONLY_EGRESS 1

#define VXPG_POLICY_FLAG_ALLOW_OUTBOUND_PG (1U << 0)

/* 1 hour idle TTL for tracked inbound Postgres connections */
#define VXPG_CONNTRACK_TTL_NS (3600ULL * 1000000000ULL)

struct vxpg_vlan_hdr {
	__be16 h_vlan_TCI;
	__be16 h_vlan_encapsulated_proto;
};

struct vxpg_icmp6_min {
	__u8 icmp6_type;
	__u8 icmp6_code;
	__be16 icmp6_cksum;
};

/* 136 bytes, 8-byte aligned (must match TapStats in services/ebpf/stats.go). */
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
	__u64 policy_dropped_non_tcp;
	__u64 policy_dropped_frag;
	__u64 policy_dropped_spoof;
	__u64 policy_dropped_conntrack;
	__u32 last_guest_ipv4;
	__u32 reserved_pad;
};

/* 16 bytes (must match TapPolicy in services/ebpf/stats.go). */
struct tap_policy_t {
	__u32 mode;
	__u32 allowed_port;
	__u32 expected_guest_ipv4; /* network byte order from Hosted/WhoIs; 0 = unset */
	__u32 flags;
};

/* 28 bytes (4-byte aligned, zero padding). */
struct pg_conn_key_t {
	__u32 ifindex;
	__u32 peer_ip[4];
	__u16 peer_port;
	__u16 pg_port;
	__u8 is_ipv6;
	__u8 pad[3];
};

/* 16 bytes (8-byte aligned). */
struct pg_conn_val_t {
	__u64 last_seen_ns;
	__u8 established;
	__u8 pad[7];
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

struct {
	__uint(type, BPF_MAP_TYPE_LRU_HASH);
	__uint(max_entries, 65536);
	__type(key, struct pg_conn_key_t);
	__type(value, struct pg_conn_val_t);
} pg_conntrack SEC(".maps");

static __always_inline struct tap_stats_t *
get_or_init_stats(__u32 key)
{
	struct tap_stats_t *st = bpf_map_lookup_elem(&tap_stats, &key);
	if (!st) {
		struct tap_stats_t init = {};
		bpf_map_update_elem(&tap_stats, &key, &init, BPF_NOEXIST);
		st = bpf_map_lookup_elem(&tap_stats, &key);
	}
	return st;
}

static __always_inline int
drop_with_reason(struct tap_stats_t *st, __u64 pkt_len, int reason)
{
	if (st) {
		st->policy_dropped_packets += 1;
		st->policy_dropped_bytes += pkt_len;
		if (reason == 1)
			st->policy_dropped_non_tcp += 1;
		else if (reason == 2)
			st->policy_dropped_frag += 1;
		else if (reason == 3)
			st->policy_dropped_spoof += 1;
		else if (reason == 4)
			st->policy_dropped_conntrack += 1;
	}
	return TCX_DROP;
}

static __always_inline int
is_ipv6_ext_or_frag(__u8 nexthdr)
{
	/* Hop-by-Hop(0), Routing(43), Fragment(44), ESP(50), AH(51), DestOpts(60), Mobility(135) */
	return nexthdr == 0 || nexthdr == 43 || nexthdr == 44 ||
	       nexthdr == 50 || nexthdr == 51 || nexthdr == 60 || nexthdr == 135;
}

static __always_inline int
account_tap_packet(struct __sk_buff *skb, int is_egress)
{
	void *data = (void *)(long)skb->data;
	void *data_end = (void *)(long)skb->data_end;

	__u32 key = skb->ifindex;
	__u64 pkt_len = (__u64)skb->len;
	struct tap_stats_t *st = get_or_init_stats(key);

	struct tap_policy_t *pol = bpf_map_lookup_elem(&tap_policy, &key);
	int enforce = (!is_egress && pol && pol->mode == VXPG_POLICY_PG_ONLY_EGRESS);
	__u16 allowed = (pol && pol->allowed_port) ? (__u16)pol->allowed_port : VXPG_PG_PORT;

	struct ethhdr *eth = data;
	if ((void *)(eth + 1) > data_end)
		return enforce ? drop_with_reason(st, pkt_len, 2) : TCX_NEXT;

	__u16 h_proto = bpf_ntohs(eth->h_proto);
	void *nh = (void *)(eth + 1);

	/* Handle optional single 802.1Q / 802.1ad VLAN tag. */
	if (h_proto == ETH_P_8021Q || h_proto == ETH_P_8021AD) {
		struct vxpg_vlan_hdr *vh = nh;
		if ((void *)(vh + 1) > data_end)
			return enforce ? drop_with_reason(st, pkt_len, 2) : TCX_NEXT;
		h_proto = bpf_ntohs(vh->h_vlan_encapsulated_proto);
		nh = (void *)(vh + 1);
	}

	/* Allow L2 ARP for neighbor resolution even under strict pg-only mode. */
	if (h_proto == ETH_P_ARP)
		return TCX_NEXT;

	struct tcphdr *tcp = 0;
	int is_ipv6 = 0;
	__u32 ipv4_saddr_be = 0;
	__u32 ipv4_daddr_be = 0;
	__u32 ipv6_saddr[4] = {};
	__u32 ipv6_daddr[4] = {};

	if (h_proto == ETH_P_IP) {
		struct iphdr *ip = nh;
		if ((void *)(ip + 1) > data_end)
			return enforce ? drop_with_reason(st, pkt_len, 2) : TCX_NEXT;

		ipv4_saddr_be = ip->saddr;
		ipv4_daddr_be = ip->daddr;

		/* Anti-spoofing check against WhoIs-verified guest IPv4 before anything else. */
		if (enforce && pol->expected_guest_ipv4 != 0 && ipv4_saddr_be != pol->expected_guest_ipv4)
			return drop_with_reason(st, pkt_len, 3);

		/* Record observed guest IPv4 only when not violating expected_guest_ipv4. */
		if (!is_egress && st && ipv4_saddr_be != 0)
			st->last_guest_ipv4 = ipv4_saddr_be;

		/* Drop IPv4 fragments (non-first fragments OR IP_MF) under pg-only policy so
		 * fragmented packets cannot bypass L4 port enforcement (boxd-sh/virtax#2491 class). */
		__u16 frag = bpf_ntohs(ip->frag_off);
		if ((frag & IP_OFFSET_MASK) != 0 || (frag & IP_MF_FLAG) != 0)
			return enforce ? drop_with_reason(st, pkt_len, 2) : TCX_NEXT;

		if (ip->protocol != IPPROTO_TCP)
			return enforce ? drop_with_reason(st, pkt_len, 1) : TCX_NEXT;

		__u32 ihl = (__u32)ip->ihl * 4;
		if (ihl < sizeof(struct iphdr) || ihl > 60)
			return enforce ? drop_with_reason(st, pkt_len, 2) : TCX_NEXT;
		if ((void *)ip + ihl + sizeof(struct tcphdr) > data_end)
			return enforce ? drop_with_reason(st, pkt_len, 2) : TCX_NEXT;
		tcp = (void *)ip + ihl;
	} else if (h_proto == ETH_P_IPV6) {
		struct ipv6hdr *ip6 = nh;
		if ((void *)(ip6 + 1) > data_end)
			return enforce ? drop_with_reason(st, pkt_len, 2) : TCX_NEXT;

		if (ip6->nexthdr == IPPROTO_ICMPV6) {
			if (!enforce)
				return TCX_NEXT;
			struct vxpg_icmp6_min *ic6 = (void *)(ip6 + 1);
			if ((void *)(ic6 + 1) > data_end)
				return drop_with_reason(st, pkt_len, 2);
			/* Allow strictly ICMPv6 Neighbor Discovery (RS=133, RA=134, NS=135, NA=136). */
			if (ic6->icmp6_type >= 133 && ic6->icmp6_type <= 136)
				return TCX_NEXT;
			return drop_with_reason(st, pkt_len, 1);
		}

		if (ip6->nexthdr != IPPROTO_TCP) {
			if (!enforce)
				return TCX_NEXT;
			return drop_with_reason(st, pkt_len, is_ipv6_ext_or_frag(ip6->nexthdr) ? 2 : 1);
		}

		if ((void *)(ip6 + 1) + sizeof(struct tcphdr) > data_end)
			return enforce ? drop_with_reason(st, pkt_len, 2) : TCX_NEXT;
		tcp = (struct tcphdr *)(ip6 + 1);
		is_ipv6 = 1;
		__builtin_memcpy(ipv6_saddr, &ip6->saddr, 16);
		__builtin_memcpy(ipv6_daddr, &ip6->daddr, 16);
	} else {
		/* Default-deny unknown EtherTypes in strict pg-only mode. */
		return enforce ? drop_with_reason(st, pkt_len, 1) : TCX_NEXT;
	}

	__u16 sport = bpf_ntohs(tcp->source);
	__u16 dport = bpf_ntohs(tcp->dest);
	int is_rst = tcp->rst ? 1 : 0;
	__u64 now_ns = bpf_ktime_get_ns();

	/*
	 * Stateful inbound PostgreSQL conntrack population on TCX egress (host -> VM).
	 * Runs even in observe mode so enabling pg-only on a running VM never breaks
	 * already-open client sessions.
	 */
	if (is_egress && (dport == allowed || dport == VXPG_PG_PORT)) {
		struct pg_conn_key_t ckey = {};
		ckey.ifindex = key;
		ckey.peer_port = sport;
		ckey.pg_port = dport;
		ckey.is_ipv6 = (__u8)is_ipv6;
		if (is_ipv6) {
			__builtin_memcpy(ckey.peer_ip, ipv6_saddr, 16);
		} else {
			ckey.peer_ip[0] = ipv4_saddr_be;
		}
		if (is_rst) {
			bpf_map_delete_elem(&pg_conntrack, &ckey);
		} else if (tcp->syn || tcp->ack) {
			struct pg_conn_val_t cval = {};
			cval.last_seen_ns = now_ns;
			cval.established = tcp->ack ? 1 : 0;
			bpf_map_update_elem(&pg_conntrack, &ckey, &cval, BPF_ANY);
		}
	}

	/*
	 * Active stateful default-deny egress enforcement on TCX ingress (VM -> host).
	 */
	if (enforce) {
		int ok_host_svc = (!is_ipv6 &&
				   ipv4_daddr_be == bpf_htonl(VXPG_HOST_SVC_IPV4_HOSTORDER) &&
				   dport == VXPG_HOST_SVC_PORT);
		if (!ok_host_svc) {
			int ok_outbound_pg = ((pol->flags & VXPG_POLICY_FLAG_ALLOW_OUTBOUND_PG) != 0) &&
					     (dport == allowed);
			if (!ok_outbound_pg) {
				if (sport == allowed) {
					/* Reject unsolicited outbound SYN and require live pg_conntrack entry. */
					if (tcp->syn && !tcp->ack)
						return drop_with_reason(st, pkt_len, 4);
					struct pg_conn_key_t ckey = {};
					ckey.ifindex = key;
					ckey.peer_port = dport;
					ckey.pg_port = sport;
					ckey.is_ipv6 = (__u8)is_ipv6;
					if (is_ipv6) {
						__builtin_memcpy(ckey.peer_ip, ipv6_daddr, 16);
					} else {
						ckey.peer_ip[0] = ipv4_daddr_be;
					}
					struct pg_conn_val_t *cval = bpf_map_lookup_elem(&pg_conntrack, &ckey);
					if (!cval || (now_ns > cval->last_seen_ns && (now_ns - cval->last_seen_ns) > VXPG_CONNTRACK_TTL_NS))
						return drop_with_reason(st, pkt_len, 4);
					if (is_rst)
						bpf_map_delete_elem(&pg_conntrack, &ckey);
					else
						cval->last_seen_ns = now_ns;
				} else {
					/* Unauthorized outbound TCP destination port. */
					return drop_with_reason(st, pkt_len, 0);
				}
			}
		}
	}

	if (!st)
		return TCX_NEXT;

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
		st->last_pg_ns = now_ns;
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
