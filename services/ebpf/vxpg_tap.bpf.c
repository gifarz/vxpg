//go:build ignore
// SPDX-License-Identifier: GPL-2.0 OR MIT
/*
 * vxpg_tap.bpf.c — Stateful CO-RE eBPF TCX default-deny firewall, telemetry probe,
 * and kernel-level hibernated TCP keepalive offload + ringbuf wake gate for virtax
 * microVM TAP interfaces (IPv4 + IPv6).
 *
 * Programs:
 *   1. vxpg_tcx_ingress / vxpg_tcx_egress (attached at link.Head() via Netlink RTM_NEWLINK):
 *        - Lock-free per-CPU telemetry in BPF_MAP_TYPE_PERCPU_HASH (tap_stats, 152 bytes):
 *          PG port 5432 rx/tx bytes, packets, TCP RSTs, last_pg_ns, last_guest_ipv4/v6,
 *          and granular kernel drop counters (non-TCP, fragments/IPv6-ext, IPv4+IPv6 spoof, conntrack).
 *        - Stateful connection tracker in BPF_MAP_TYPE_LRU_HASH (pg_conntrack, 65536 entries).
 *        - Per-TAP default-deny policy in BPF_MAP_TYPE_HASH (tap_policy, 36 bytes):
 *          IPv4 expected_guest_ipv4 + IPv6 expected_guest_ipv6 anti-spoofing, fragment/ext-hdr
 *          drop, non-TCP drop (ARP + ICMPv6 ND allowed), 169.254.169.254:80 guest boundary,
 *          and stateful pg_conntrack validation on outbound sport == allowed_port.
 *   2. vxpg_tcx_hibernate_gate (attached at link.Head() on host veth/bridge for hibernated VMs):
 *        - Answers RFC 1122 TCP keepalive probes directly inside the Linux kernel via
 *          in-place ACK synthesis + bpf_redirect() (0 userspace wakeups, VM stays at 0 CPU/RAM).
 *        - Emits a wake event over BPF_MAP_TYPE_RINGBUF (hib_wake_events) on the first real
 *          SQL payload packet and drops it cleanly so TCP retransmit lands on the woken VM.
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

#define VXPG_POLICY_FLAG_ALLOW_OUTBOUND_PG    (1U << 0)
#define VXPG_POLICY_FLAG_ALLOW_ARCHIVE_EGRESS (1U << 1)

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

/* 152 bytes, 8-byte aligned (must match TapStats in services/ebpf/stats.go). */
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
	__u32 last_guest_ipv6[4];
};

/* 44 bytes, 4-byte aligned (must match TapPolicy in services/ebpf/stats.go). */
struct tap_policy_t {
	__u32 mode;
	__u32 allowed_port;
	__u32 expected_guest_ipv4;    /* network byte order from Hosted/WhoIs; 0 = unset */
	__u32 flags;
	__u32 expected_guest_ipv6[4]; /* network byte order expected guest IPv6 */
	__u32 has_expected_ipv6;      /* 1 = enforce IPv6 anti-spoofing */
	__u32 archive_ipv4;           /* network byte order allowed S3/R2 archive IPv4 (0 = any when flag set) */
	__u32 archive_port;           /* host byte order allowed S3/R2 archive TCP port (e.g. 443, 9000) */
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

/* 16 bytes (4-byte aligned): IPv4 TCP 4-tuple for kernel hibernated keepalive offload. */
struct hib_conn_key_t {
	__u32 client_ip;   /* network byte order */
	__u32 server_ip;   /* network byte order */
	__u16 client_port; /* network byte order */
	__u16 server_port; /* network byte order */
	__u32 pad;
};

/* 40 bytes (8-byte aligned): hibernated TCP state + kernel keepalive/wake counters. */
struct hib_conn_val_t {
	__u32 rcv_nxt;                     /* host byte order: next expected client seq */
	__u32 snd_nxt;                     /* host byte order: server current seq */
	__u16 rcv_wnd;                     /* host byte order: advertised window */
	__u8 wake_notified;                /* 1 once ringbuf wake event emitted */
	__u8 active;                       /* 1 when gate is active */
	__u32 branch_hash;                 /* opaque branch identifier */
	__u64 keepalives_answered;
	__u64 wake_packets_seen;
	__u64 rfc7323_keepalives_answered; /* subset answered preserving 12-byte RFC 7323 TSopt */
};

/* 40 bytes (4-byte aligned): IPv6 TCP 4-tuple for dual-stack kernel keepalive offload. */
struct hib_conn_key6_t {
	__u32 client_ip[4];
	__u32 server_ip[4];
	__u16 client_port;
	__u16 server_port;
	__u32 pad;
};

/* 12 bytes (4-byte aligned): hibernated VM server key (IPv4 + client TAP ifindex + port).
 * client_ifindex == 0 is wildcard; non-zero scopes strictly to peer VMs on the same virtax Network. */
struct hib_server_key_t {
	__u32 server_ip;      /* network byte order */
	__u32 client_ifindex; /* peer client TAP ifindex (0 = wildcard) */
	__u16 server_port;    /* network byte order (e.g. htons(5432)) */
	__u16 pad;
};

/* 8 bytes: hibernated server state. */
struct hib_server_val_t {
	__u32 active;      /* 1 = VM hibernated; answer keepalives + emit ringbuf wake */
	__u32 branch_hash; /* opaque branch identifier */
};

#define VXPG_MAX_WAKE_PKT   1514
#define VXPG_MAX_WAKE_BURST 16
#define VXPG_AF_IPV4        4
#define VXPG_AF_IPV6        6

/* 1608 bytes (8-byte aligned): BPF_MAP_TYPE_RINGBUF dual-stack wake event + raw Ethernet frame for zero-RTO burst replay. */
struct hib_wake_event_t {
	__u64 ktime_ns;
	__u32 client_ip;      /* IPv4 network byte order (0 when addr_family == 6) */
	__u32 server_ip;      /* IPv4 network byte order (0 when addr_family == 6) */
	__u32 client_ip6[4];  /* IPv6 network byte order (0 when addr_family == 4) */
	__u32 server_ip6[4];  /* IPv6 network byte order (0 when addr_family == 4) */
	__u16 client_port;
	__u16 server_port;
	__u32 payload_len;
	__u32 branch_hash;
	__u32 ifindex;
	__u32 pkt_len;        /* captured L2+L3+L4+SQL bytes (0..1514) */
	__u8  addr_family;    /* 4 = IPv4, 6 = IPv6 */
	__u8  burst_seq;      /* 1..VXPG_MAX_WAKE_BURST frame index within wake burst */
	__u16 pad_align;
	__u8  pkt_data[1536]; /* raw L2 frame (0x0800 or 0x86DD) for zero-RTO post-wake AF_PACKET replay */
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
	__type(value, __u64);
} tap_mac SEC(".maps");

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

struct {
	__uint(type, BPF_MAP_TYPE_HASH);
	__uint(max_entries, 4096);
	__type(key, struct hib_conn_key_t);
	__type(value, struct hib_conn_val_t);
} hibernated_conns SEC(".maps");

struct {
	__uint(type, BPF_MAP_TYPE_HASH);
	__uint(max_entries, 1024);
	__type(key, struct hib_conn_key6_t);
	__type(value, struct hib_conn_val_t);
} hibernated_conns6 SEC(".maps");

struct {
	__uint(type, BPF_MAP_TYPE_HASH);
	__uint(max_entries, 1024);
	__type(key, struct hib_server_key_t);
	__type(value, struct hib_server_val_t);
} hibernated_servers SEC(".maps");

struct {
	__uint(type, BPF_MAP_TYPE_RINGBUF);
	__uint(max_entries, 262144);
} hib_wake_events SEC(".maps");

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
ipv6_equal(const __u32 a[4], const __u32 b[4])
{
	return a[0] == b[0] && a[1] == b[1] && a[2] == b[2] && a[3] == b[3];
}

static __always_inline int
ipv6_is_zero(const __u32 a[4])
{
	return (a[0] | a[1] | a[2] | a[3]) == 0;
}

static __always_inline __sum16
csum_fold_32(__u32 csum)
{
	csum = (csum & 0xffff) + (csum >> 16);
	csum = (csum & 0xffff) + (csum >> 16);
	return (__sum16)~csum;
}

static __always_inline struct hib_server_val_t *
vxpg_hib_lookup_server(__be32 server_ip, __u32 client_ifindex, __be16 server_port)
{
	struct hib_server_key_t sk = {};
	sk.server_ip = server_ip;
	sk.client_ifindex = client_ifindex;
	sk.server_port = server_port;
	struct hib_server_val_t *hs = bpf_map_lookup_elem(&hibernated_servers, &sk);
	if (hs)
		return hs;
	sk.client_ifindex = 0;
	return bpf_map_lookup_elem(&hibernated_servers, &sk);
}

static __always_inline int
vxpg_hib_intercept_ingress(struct __sk_buff *skb,
			   const struct hib_conn_key_t *ckey,
			   struct hib_conn_val_t *val,
			   __u32 branch_hash)
{
	if (bpf_skb_pull_data(skb, sizeof(struct ethhdr) + sizeof(struct iphdr) + sizeof(struct tcphdr)) < 0)
		return TCX_NEXT;

	void *data = (void *)(long)skb->data;
	void *data_end = (void *)(long)skb->data_end;

	struct ethhdr *eth = data;
	if ((void *)(eth + 1) > data_end)
		return TCX_NEXT;
	struct iphdr *ip = (void *)(eth + 1);
	if ((void *)(ip + 1) > data_end || ip->ihl != 5)
		return TCX_NEXT;
	struct tcphdr *tcp = (void *)(ip + 1);
	if ((void *)(tcp + 1) > data_end)
		return TCX_NEXT;

	if (tcp->rst || tcp->syn)
		return TCX_NEXT;

	__u32 tcp_hdr_len = (__u32)tcp->doff * 4;
	if (tcp_hdr_len < 20 || tcp_hdr_len > 60)
		return TCX_NEXT;

	__u32 ip_tot_len = (__u32)bpf_ntohs(ip->tot_len);
	__u32 hdrs_len = 20 + tcp_hdr_len;
	__u32 payload_len = (ip_tot_len > hdrs_len) ? (ip_tot_len - hdrs_len) : 0;
	__u32 pkt_seq = bpf_ntohl(tcp->seq);

	/*
	 * RFC 1122 TCP keepalive probe (1-byte garbage at rcv_nxt - 1, or 0-byte at rcv_nxt - 1 / rcv_nxt).
	 * Fast-path preserves 12-byte RFC 7323 TCP Timestamp options ([NOP, NOP, Kind=8, Len=10, TSval, TSecr])
	 * in place (66-byte frame, zero bpf_skb_adjust_room) so PAWS-enabled Linux stacks accept the ACK cleanly.
	 */
	int is_keepalive = (tcp->ack && !tcp->fin && payload_len <= 1 &&
			    (pkt_seq == (val->rcv_nxt - 1U) || (payload_len == 0 && pkt_seq == val->rcv_nxt)));
	if (is_keepalive) {
		__u32 ack_seq_ho = val->rcv_nxt;
		__u32 snd_seq_ho = val->snd_nxt;
		__u16 rcv_wnd_ho = val->rcv_wnd ? val->rcv_wnd : 65535;

		int has_tsopt = 0;
		__be32 cli_tsval = 0;
		__be32 cli_tsecr = 0;
		if (tcp_hdr_len == 32 && skb->len >= 66) {
			if (bpf_skb_pull_data(skb, 66) == 0) {
				data = (void *)(long)skb->data;
				data_end = (void *)(long)skb->data_end;
				if ((__u8 *)data + 66 <= (__u8 *)data_end) {
					__u8 *opts = (__u8 *)data + 54;
					if (opts[0] == 1 && opts[1] == 1 && opts[2] == 8 && opts[3] == 10) {
						has_tsopt = 1;
						__builtin_memcpy(&cli_tsval, opts + 4, 4);
						__builtin_memcpy(&cli_tsecr, opts + 8, 4);
					}
				}
			}
		}

		__u32 target_len = has_tsopt ? 66U : 54U;
		if (skb->len != target_len) {
			if (bpf_skb_change_tail(skb, target_len, 0) < 0)
				return TCX_DROP;
		}
		if (bpf_skb_pull_data(skb, target_len) < 0)
			return TCX_DROP;

		data = (void *)(long)skb->data;
		data_end = (void *)(long)skb->data_end;
		if (has_tsopt) {
			if ((__u8 *)data + 66 > (__u8 *)data_end)
				return TCX_DROP;
		} else {
			if ((__u8 *)data + 54 > (__u8 *)data_end)
				return TCX_DROP;
		}

		eth = data;
		ip = (void *)(eth + 1);
		tcp = (void *)(ip + 1);

		/* Swap L2 MAC addresses. */
		__u8 tmp_mac[ETH_ALEN];
		__builtin_memcpy(tmp_mac, eth->h_source, ETH_ALEN);
		__builtin_memcpy(eth->h_source, eth->h_dest, ETH_ALEN);
		__builtin_memcpy(eth->h_dest, tmp_mac, ETH_ALEN);

		/* Swap IPv4 src/dst and rebuild 20-byte IP header + RFC 793 checksum. */
		__be32 orig_saddr = ip->saddr;
		__be32 orig_daddr = ip->daddr;
		ip->ihl = 5;
		ip->tot_len = bpf_htons(has_tsopt ? 52 : 40);
		ip->frag_off = bpf_htons(0x4000); /* DF */
		ip->ttl = 64;
		ip->saddr = orig_daddr;
		ip->daddr = orig_saddr;
		ip->check = 0;
		__s64 ip_csum = bpf_csum_diff(0, 0, (__be32 *)ip, 20, 0);
		if (ip_csum < 0)
			return TCX_DROP;
		ip->check = csum_fold_32((__u32)ip_csum);

		/* Swap TCP ports, set server seq/ack/window, rebuild TCP header + checksum. */
		__be16 orig_sport = tcp->source;
		__be16 orig_dport = tcp->dest;
		tcp->source = orig_dport;
		tcp->dest = orig_sport;
		tcp->seq = bpf_htonl(snd_seq_ho);
		tcp->ack_seq = bpf_htonl(ack_seq_ho);
		tcp->doff = has_tsopt ? 8 : 5;
		tcp->res1 = 0;
		tcp->cwr = 0;
		tcp->ece = 0;
		tcp->urg = 0;
		tcp->ack = 1;
		tcp->psh = 0;
		tcp->rst = 0;
		tcp->syn = 0;
		tcp->fin = 0;
		tcp->window = bpf_htons(rcv_wnd_ho);
		tcp->urg_ptr = 0;
		tcp->check = 0;

		struct {
			__be32 saddr;
			__be32 daddr;
			__u8 zero;
			__u8 proto;
			__be16 tcp_len;
		} pseudo = {
			.saddr = ip->saddr,
			.daddr = ip->daddr,
			.zero = 0,
			.proto = IPPROTO_TCP,
			.tcp_len = bpf_htons(has_tsopt ? 32 : 20),
		};
		__s64 tcp_csum = bpf_csum_diff(0, 0, (__be32 *)&pseudo, sizeof(pseudo), 0);
		if (tcp_csum < 0)
			return TCX_DROP;

		/* Keep constant-length bpf_csum_diff strictly inside matching packet bounds check
		 * so the Linux BPF verifier proves data+66 <= data_end for 32-byte TSopt replies. */
		if (has_tsopt) {
			if ((__u8 *)data + 66 > (__u8 *)data_end)
				return TCX_DROP;
			__u8 *opts = (__u8 *)data + 54;
			__be32 reply_tsval = cli_tsecr ? cli_tsecr : cli_tsval;
			opts[0] = 1;
			opts[1] = 1;
			opts[2] = 8;
			opts[3] = 10;
			__builtin_memcpy(opts + 4, &reply_tsval, 4);
			__builtin_memcpy(opts + 8, &cli_tsval, 4);
			tcp_csum = bpf_csum_diff(0, 0, (__be32 *)tcp, 32, (__u32)tcp_csum);
		} else {
			if ((__u8 *)data + 54 > (__u8 *)data_end)
				return TCX_DROP;
			tcp_csum = bpf_csum_diff(0, 0, (__be32 *)tcp, 20, (__u32)tcp_csum);
		}
		if (tcp_csum < 0)
			return TCX_DROP;
		tcp->check = csum_fold_32((__u32)tcp_csum);

		__sync_fetch_and_add(&val->keepalives_answered, 1);
		if (has_tsopt)
			__sync_fetch_and_add(&val->rfc7323_keepalives_answered, 1);
		return bpf_redirect(skb->ifindex, 0);
	}

	/* Real SQL payload packet (or FIN) on a hibernated connection: capture up to
	 * VXPG_MAX_WAKE_BURST (16) raw frames into BPF_MAP_TYPE_RINGBUF so userspace wakes
	 * the VM AND replays pipelined multi-packet bursts on wake with 0 TCP RTO! */
	__sync_fetch_and_add(&val->wake_packets_seen, 1);
	if (val->wake_notified < VXPG_MAX_WAKE_BURST) {
		struct hib_wake_event_t *ev = bpf_ringbuf_reserve(&hib_wake_events, sizeof(*ev), 0);
		if (ev) {
			ev->ktime_ns = bpf_ktime_get_ns();
			ev->client_ip = ckey->client_ip;
			ev->server_ip = ckey->server_ip;
			__builtin_memset(ev->client_ip6, 0, sizeof(ev->client_ip6));
			__builtin_memset(ev->server_ip6, 0, sizeof(ev->server_ip6));
			ev->client_port = ckey->client_port;
			ev->server_port = ckey->server_port;
			ev->payload_len = payload_len;
			ev->branch_hash = branch_hash ? branch_hash : val->branch_hash;
			ev->ifindex = skb->ifindex;
			ev->addr_family = VXPG_AF_IPV4;
			ev->burst_seq = val->wake_notified + 1;
			ev->pad_align = 0;
			__u32 copy_len = skb->len;
			if (copy_len > VXPG_MAX_WAKE_PKT)
				copy_len = VXPG_MAX_WAKE_PKT;
			if (copy_len >= 54 && copy_len <= VXPG_MAX_WAKE_PKT) {
				if (bpf_skb_load_bytes(skb, 0, ev->pkt_data, copy_len) == 0)
					ev->pkt_len = copy_len;
				else
					ev->pkt_len = 0;
			} else {
				ev->pkt_len = 0;
			}
			bpf_ringbuf_submit(ev, 0);
			val->wake_notified += 1;
		}
	}
	return TCX_DROP;
}

/* Symmetric IPv6 (fixed 40-byte header) RFC 1122 + RFC 7323 keepalive responder + ringbuf burst wake capture. */
static __always_inline int
vxpg_hib_intercept_ingress_v6(struct __sk_buff *skb,
			      const struct hib_conn_key6_t *ckey6,
			      struct hib_conn_val_t *val,
			      __u32 branch_hash)
{
	if (bpf_skb_pull_data(skb, sizeof(struct ethhdr) + sizeof(struct ipv6hdr) + sizeof(struct tcphdr)) < 0)
		return TCX_NEXT;

	void *data = (void *)(long)skb->data;
	void *data_end = (void *)(long)skb->data_end;

	struct ethhdr *eth = data;
	if ((void *)(eth + 1) > data_end)
		return TCX_NEXT;
	struct ipv6hdr *ip6 = (void *)(eth + 1);
	if ((void *)(ip6 + 1) > data_end || ip6->nexthdr != IPPROTO_TCP)
		return TCX_NEXT;
	struct tcphdr *tcp = (void *)(ip6 + 1);
	if ((void *)(tcp + 1) > data_end || tcp->rst || tcp->syn)
		return TCX_NEXT;

	__u32 tcp_hdr_len = (__u32)tcp->doff * 4;
	if (tcp_hdr_len < 20 || tcp_hdr_len > 60)
		return TCX_NEXT;

	__u32 ip6_plen = (__u32)bpf_ntohs(ip6->payload_len);
	__u32 payload_len = (ip6_plen > tcp_hdr_len) ? (ip6_plen - tcp_hdr_len) : 0;
	__u32 pkt_seq = bpf_ntohl(tcp->seq);

	int is_keepalive = (tcp->ack && !tcp->fin && payload_len <= 1 &&
			    (pkt_seq == (val->rcv_nxt - 1U) || (payload_len == 0 && pkt_seq == val->rcv_nxt)));
	if (!is_keepalive) {
		__sync_fetch_and_add(&val->wake_packets_seen, 1);
		if (val->wake_notified < VXPG_MAX_WAKE_BURST) {
			struct hib_wake_event_t *ev = bpf_ringbuf_reserve(&hib_wake_events, sizeof(*ev), 0);
			if (ev) {
				ev->ktime_ns = bpf_ktime_get_ns();
				ev->client_ip = 0;
				ev->server_ip = 0;
				__builtin_memcpy(ev->client_ip6, ckey6->client_ip, 16);
				__builtin_memcpy(ev->server_ip6, ckey6->server_ip, 16);
				ev->client_port = ckey6->client_port;
				ev->server_port = ckey6->server_port;
				ev->payload_len = payload_len;
				ev->branch_hash = branch_hash ? branch_hash : val->branch_hash;
				ev->ifindex = skb->ifindex;
				ev->addr_family = VXPG_AF_IPV6;
				ev->burst_seq = val->wake_notified + 1;
				ev->pad_align = 0;
				__u32 copy_len = skb->len;
				if (copy_len > VXPG_MAX_WAKE_PKT)
					copy_len = VXPG_MAX_WAKE_PKT;
				if (copy_len >= 74 && copy_len <= VXPG_MAX_WAKE_PKT) {
					if (bpf_skb_load_bytes(skb, 0, ev->pkt_data, copy_len) == 0)
						ev->pkt_len = copy_len;
					else
						ev->pkt_len = 0;
				} else {
					ev->pkt_len = 0;
				}
				bpf_ringbuf_submit(ev, 0);
				val->wake_notified += 1;
			}
		}
		return TCX_DROP;
	}

	__u32 ack_seq_ho = val->rcv_nxt;
	__u32 snd_seq_ho = val->snd_nxt;
	__u16 rcv_wnd_ho = val->rcv_wnd ? val->rcv_wnd : 65535;

	int has_tsopt = 0;
	__be32 cli_tsval = 0;
	__be32 cli_tsecr = 0;
	if (tcp_hdr_len == 32 && skb->len >= 86) {
		if (bpf_skb_pull_data(skb, 86) == 0) {
			data = (void *)(long)skb->data;
			data_end = (void *)(long)skb->data_end;
			if ((__u8 *)data + 86 <= (__u8 *)data_end) {
				__u8 *opts = (__u8 *)data + 74;
				if (opts[0] == 1 && opts[1] == 1 && opts[2] == 8 && opts[3] == 10) {
					has_tsopt = 1;
					__builtin_memcpy(&cli_tsval, opts + 4, 4);
					__builtin_memcpy(&cli_tsecr, opts + 8, 4);
				}
			}
		}
	}

	__u32 target_len = has_tsopt ? 86U : 74U;
	if (skb->len != target_len) {
		if (bpf_skb_change_tail(skb, target_len, 0) < 0)
			return TCX_DROP;
	}
	if (bpf_skb_pull_data(skb, target_len) < 0)
		return TCX_DROP;

	data = (void *)(long)skb->data;
	data_end = (void *)(long)skb->data_end;
	if (has_tsopt) {
		if ((__u8 *)data + 86 > (__u8 *)data_end)
			return TCX_DROP;
	} else {
		if ((__u8 *)data + 74 > (__u8 *)data_end)
			return TCX_DROP;
	}

	eth = data;
	ip6 = (void *)(eth + 1);
	tcp = (void *)(ip6 + 1);

	__u8 tmp_mac[ETH_ALEN];
	__builtin_memcpy(tmp_mac, eth->h_source, ETH_ALEN);
	__builtin_memcpy(eth->h_source, eth->h_dest, ETH_ALEN);
	__builtin_memcpy(eth->h_dest, tmp_mac, ETH_ALEN);

	struct in6_addr orig_s6 = ip6->saddr;
	struct in6_addr orig_d6 = ip6->daddr;
	ip6->saddr = orig_d6;
	ip6->daddr = orig_s6;
	ip6->payload_len = bpf_htons(has_tsopt ? 32 : 20);
	ip6->hop_limit = 64;

	__be16 orig_sport = tcp->source;
	__be16 orig_dport = tcp->dest;
	tcp->source = orig_dport;
	tcp->dest = orig_sport;
	tcp->seq = bpf_htonl(snd_seq_ho);
	tcp->ack_seq = bpf_htonl(ack_seq_ho);
	tcp->doff = has_tsopt ? 8 : 5;
	tcp->res1 = 0;
	tcp->cwr = 0;
	tcp->ece = 0;
	tcp->urg = 0;
	tcp->ack = 1;
	tcp->psh = 0;
	tcp->rst = 0;
	tcp->syn = 0;
	tcp->fin = 0;
	tcp->window = bpf_htons(rcv_wnd_ho);
	tcp->urg_ptr = 0;
	tcp->check = 0;

	struct {
		struct in6_addr saddr;
		struct in6_addr daddr;
		__be32 tcp_len;
		__u8 zero[3];
		__u8 proto;
	} pseudo6 = {};
	pseudo6.saddr = ip6->saddr;
	pseudo6.daddr = ip6->daddr;
	pseudo6.tcp_len = bpf_htonl(has_tsopt ? 32 : 20);
	pseudo6.proto = IPPROTO_TCP;

	__s64 tcp_csum = bpf_csum_diff(0, 0, (__be32 *)&pseudo6, sizeof(pseudo6), 0);
	if (tcp_csum < 0)
		return TCX_DROP;
	if (has_tsopt) {
		if ((__u8 *)data + 86 > (__u8 *)data_end)
			return TCX_DROP;
		__u8 *opts = (__u8 *)data + 74;
		__be32 reply_tsval = cli_tsecr ? cli_tsecr : cli_tsval;
		opts[0] = 1;
		opts[1] = 1;
		opts[2] = 8;
		opts[3] = 10;
		__builtin_memcpy(opts + 4, &reply_tsval, 4);
		__builtin_memcpy(opts + 8, &cli_tsval, 4);
		tcp_csum = bpf_csum_diff(0, 0, (__be32 *)tcp, 32, (__u32)tcp_csum);
	} else {
		if ((__u8 *)data + 74 > (__u8 *)data_end)
			return TCX_DROP;
		tcp_csum = bpf_csum_diff(0, 0, (__be32 *)tcp, 20, (__u32)tcp_csum);
	}
	if (tcp_csum < 0)
		return TCX_DROP;
	tcp->check = csum_fold_32((__u32)tcp_csum);

	__sync_fetch_and_add(&val->keepalives_answered, 1);
	if (has_tsopt)
		__sync_fetch_and_add(&val->rfc7323_keepalives_answered, 1);
	return bpf_redirect(skb->ifindex, 0);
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

	__u8 eth_src_mac[ETH_ALEN];
	__u8 eth_dst_mac[ETH_ALEN];
	__builtin_memcpy(eth_src_mac, eth->h_source, ETH_ALEN);
	__builtin_memcpy(eth_dst_mac, eth->h_dest, ETH_ALEN);
	if (!is_egress) {
		__u64 mac64 = 0;
		__builtin_memcpy(&mac64, eth_src_mac, ETH_ALEN);
		if (mac64 != 0)
			bpf_map_update_elem(&tap_mac, &key, &mac64, BPF_ANY);
	}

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
	__u32 ipv4_tot_len = 0;
	__u32 ipv4_ihl = 0;
	__u32 ipv6_saddr[4] = {};
	__u32 ipv6_daddr[4] = {};

	if (h_proto == ETH_P_IP) {
		struct iphdr *ip = nh;
		if ((void *)(ip + 1) > data_end)
			return enforce ? drop_with_reason(st, pkt_len, 2) : TCX_NEXT;

		ipv4_saddr_be = ip->saddr;
		ipv4_daddr_be = ip->daddr;
		ipv4_tot_len = (__u32)bpf_ntohs(ip->tot_len);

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
		ipv4_ihl = ihl;
		if (ihl < sizeof(struct iphdr) || ihl > 60)
			return enforce ? drop_with_reason(st, pkt_len, 2) : TCX_NEXT;
		if ((void *)ip + ihl + sizeof(struct tcphdr) > data_end)
			return enforce ? drop_with_reason(st, pkt_len, 2) : TCX_NEXT;
		tcp = (void *)ip + ihl;
	} else if (h_proto == ETH_P_IPV6) {
		struct ipv6hdr *ip6 = nh;
		if ((void *)(ip6 + 1) > data_end)
			return enforce ? drop_with_reason(st, pkt_len, 2) : TCX_NEXT;

		__builtin_memcpy(ipv6_saddr, &ip6->saddr, 16);
		__builtin_memcpy(ipv6_daddr, &ip6->daddr, 16);

		if (ip6->nexthdr == IPPROTO_ICMPV6) {
			if (!enforce)
				return TCX_NEXT;
			struct vxpg_icmp6_min *ic6 = (void *)(ip6 + 1);
			if ((void *)(ic6 + 1) > data_end)
				return drop_with_reason(st, pkt_len, 2);
			/* Allow strictly ICMPv6 Neighbor Discovery (RS=133, RA=134, NS=135, NA=136).
			 * For non-DAD ND (saddr != ::), also enforce expected_guest_ipv6 if configured. */
			if (ic6->icmp6_type >= 133 && ic6->icmp6_type <= 136) {
				if (pol->has_expected_ipv6 && !ipv6_is_zero(ipv6_saddr) &&
				    !ipv6_equal(ipv6_saddr, pol->expected_guest_ipv6)) {
					/* Permit link-local fe80::/10 for router/neighbor discovery */
					if ((bpf_ntohl(ipv6_saddr[0]) & 0xFFC00000U) != 0xFE800000U)
						return drop_with_reason(st, pkt_len, 3);
				}
				return TCX_NEXT;
			}
			return drop_with_reason(st, pkt_len, 1);
		}

		/* IPv6 anti-spoofing check against expected_guest_ipv6 before protocol/L4 processing. */
		if (enforce && pol->has_expected_ipv6 && !ipv6_equal(ipv6_saddr, pol->expected_guest_ipv6))
			return drop_with_reason(st, pkt_len, 3);

		if (!is_egress && st && !ipv6_is_zero(ipv6_saddr))
			__builtin_memcpy(st->last_guest_ipv6, ipv6_saddr, 16);

		if (ip6->nexthdr != IPPROTO_TCP) {
			if (!enforce)
				return TCX_NEXT;
			return drop_with_reason(st, pkt_len, is_ipv6_ext_or_frag(ip6->nexthdr) ? 2 : 1);
		}

		if ((void *)(ip6 + 1) + sizeof(struct tcphdr) > data_end)
			return enforce ? drop_with_reason(st, pkt_len, 2) : TCX_NEXT;
		tcp = (struct tcphdr *)(ip6 + 1);
		is_ipv6 = 1;
	} else {
		/* Default-deny unknown EtherTypes in strict pg-only mode. */
		return enforce ? drop_with_reason(st, pkt_len, 1) : TCX_NEXT;
	}

	__u16 sport = bpf_ntohs(tcp->source);
	__u16 dport = bpf_ntohs(tcp->dest);
	int is_rst = tcp->rst ? 1 : 0;
	__u64 now_ns = bpf_ktime_get_ns();

	/*
	 * Live hibernated-VM TCP keepalive offload + passive sequence tracking on virtax TAPs:
	 *   - While target PG VM is awake, passively track exact (snd_nxt, rcv_nxt, rcv_wnd)
	 *     for every client VM <-> PG server :5432 connection scoped per client TAP ifindex.
	 *   - Once hibernateBranch() arms hibernated_servers[(server_ip, server_mac, 5432)],
	 *     answer RFC 1122 TCP keepalive probes in-kernel via bpf_redirect() and emit
	 *     BPF_MAP_TYPE_RINGBUF wake events on the first SQL payload packet or new SYN.
	 */
	if (!is_ipv6 && ipv4_ihl == 20 && (dport == VXPG_PG_PORT || sport == VXPG_PG_PORT)) {
		__u32 tcp_hdr_len = (__u32)tcp->doff * 4;
		if (tcp_hdr_len >= 20 && tcp_hdr_len <= 60) {
			__u32 hdrs_len = 20 + tcp_hdr_len;
			__u32 payload_len = (ipv4_tot_len > hdrs_len) ? (ipv4_tot_len - hdrs_len) : 0;
			__u32 pkt_seq = bpf_ntohl(tcp->seq);
			__u32 pkt_ack = bpf_ntohl(tcp->ack_seq);
			__u16 pkt_wnd = bpf_ntohs(tcp->window);

			if (!is_egress && dport == VXPG_PG_PORT) {
				struct hib_conn_key_t hkey = {};
				hkey.client_ip = ipv4_saddr_be;
				hkey.server_ip = ipv4_daddr_be;
				hkey.client_port = tcp->source;
				hkey.server_port = tcp->dest;
				hkey.pad = key;

				struct hib_server_val_t *hs = vxpg_hib_lookup_server(ipv4_daddr_be, key, tcp->dest);
				if (hs && hs->active) {
					struct hib_conn_val_t *hval = bpf_map_lookup_elem(&hibernated_conns, &hkey);
					if (hval) {
						return vxpg_hib_intercept_ingress(skb, &hkey, hval, hs->branch_hash);
					}
					if (tcp->syn && !tcp->ack) {
						struct hib_conn_val_t init = {};
						init.rcv_nxt = pkt_seq + 1U;
						init.rcv_wnd = pkt_wnd ? pkt_wnd : 65535;
						init.active = 1;
						init.wake_notified = 1;
						init.branch_hash = hs->branch_hash;
						init.wake_packets_seen = 1;
						bpf_map_update_elem(&hibernated_conns, &hkey, &init, BPF_ANY);
						struct hib_wake_event_t *ev = bpf_ringbuf_reserve(&hib_wake_events, sizeof(*ev), 0);
						if (ev) {
							ev->ktime_ns = now_ns;
							ev->client_ip = hkey.client_ip;
							ev->server_ip = hkey.server_ip;
							__builtin_memset(ev->client_ip6, 0, sizeof(ev->client_ip6));
							__builtin_memset(ev->server_ip6, 0, sizeof(ev->server_ip6));
							ev->client_port = hkey.client_port;
							ev->server_port = hkey.server_port;
							ev->payload_len = 0;
							ev->branch_hash = hs->branch_hash;
							ev->ifindex = key;
							ev->addr_family = VXPG_AF_IPV4;
							ev->burst_seq = 1;
							ev->pad_align = 0;
							__u32 copy_len = skb->len;
							if (copy_len > VXPG_MAX_WAKE_PKT)
								copy_len = VXPG_MAX_WAKE_PKT;
							if (copy_len >= 54 && copy_len <= VXPG_MAX_WAKE_PKT) {
								if (bpf_skb_load_bytes(skb, 0, ev->pkt_data, copy_len) == 0)
									ev->pkt_len = copy_len;
								else
									ev->pkt_len = 0;
							} else {
								ev->pkt_len = 0;
							}
							bpf_ringbuf_submit(ev, 0);
						}
						return TCX_DROP;
					}
				} else {
					if (is_rst) {
						bpf_map_delete_elem(&hibernated_conns, &hkey);
					} else {
						struct hib_conn_val_t *hval = bpf_map_lookup_elem(&hibernated_conns, &hkey);
						if (!hval) {
							struct hib_conn_val_t init = {};
							init.rcv_nxt = pkt_seq + payload_len + (tcp->syn ? 1U : 0U);
							if (tcp->ack)
								init.snd_nxt = pkt_ack;
							init.rcv_wnd = pkt_wnd ? pkt_wnd : 65535;
							init.active = 1;
							bpf_map_update_elem(&hibernated_conns, &hkey, &init, BPF_NOEXIST);
						} else {
							if (payload_len > 0 || tcp->syn || hval->rcv_nxt == 0)
								hval->rcv_nxt = pkt_seq + payload_len + (tcp->syn ? 1U : 0U);
							if (tcp->ack && hval->snd_nxt == 0)
								hval->snd_nxt = pkt_ack;
							hval->wake_notified = 0;
						}
					}
				}
			} else if (is_egress && sport == VXPG_PG_PORT) {
				struct hib_server_val_t *hs = vxpg_hib_lookup_server(ipv4_saddr_be, key, tcp->source);
				if (!hs || !hs->active) {
					struct hib_conn_key_t hkey = {};
					hkey.client_ip = ipv4_daddr_be;
					hkey.server_ip = ipv4_saddr_be;
					hkey.client_port = tcp->dest;
					hkey.server_port = tcp->source;
					hkey.pad = key;

					if (is_rst) {
						bpf_map_delete_elem(&hibernated_conns, &hkey);
					} else {
						struct hib_conn_val_t *hval = bpf_map_lookup_elem(&hibernated_conns, &hkey);
						if (!hval) {
							struct hib_conn_val_t init = {};
							init.snd_nxt = pkt_seq + payload_len + (tcp->syn ? 1U : 0U);
							if (tcp->ack)
								init.rcv_nxt = pkt_ack;
							init.rcv_wnd = pkt_wnd ? pkt_wnd : 65535;
							init.active = 1;
							bpf_map_update_elem(&hibernated_conns, &hkey, &init, BPF_NOEXIST);
						} else {
							hval->snd_nxt = pkt_seq + payload_len + (tcp->syn ? 1U : 0U);
							if (tcp->ack)
								hval->rcv_nxt = pkt_ack;
							if (pkt_wnd)
								hval->rcv_wnd = pkt_wnd;
							hval->wake_notified = 0;
						}
					}
				}
			}
		}
	}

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
		int ok_archive_egress = (!is_ipv6 &&
					 (pol->flags & VXPG_POLICY_FLAG_ALLOW_ARCHIVE_EGRESS) != 0 &&
					 pol->archive_port != 0 &&
					 dport == (__u16)pol->archive_port &&
					 (pol->archive_ipv4 == 0 || ipv4_daddr_be == pol->archive_ipv4));
		if (!ok_host_svc && !ok_archive_egress) {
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

/*
 * Kernel-level Hibernated TCP Keepalive Offload + Ringbuf Wake Gate.
 *
 * Attached on a host interface carrying TCP connections toward hibernated PostgreSQL
 * microVMs:
 *   - Keepalive probes (RFC 1122 seq == rcv_nxt - 1, payload <= 1) are answered
 *     in-place directly in kernel space via bpf_redirect(skb->ifindex, 0) without
 *     waking the VM or crossing into userspace.
 *   - First real SQL data packet emits a hib_wake_event_t on BPF_MAP_TYPE_RINGBUF
 *     so the control plane wakes the VM immediately while TCP retransmit delivers
 *     the query once the VM is back.
 */
SEC("tcx/ingress")
int vxpg_tcx_hibernate_gate(struct __sk_buff *skb)
{
	if (bpf_skb_pull_data(skb, sizeof(struct ethhdr) + sizeof(struct iphdr) + sizeof(struct tcphdr)) < 0)
		return TCX_NEXT;

	void *data = (void *)(long)skb->data;
	void *data_end = (void *)(long)skb->data_end;

	struct ethhdr *eth = data;
	if ((void *)(eth + 1) > data_end)
		return TCX_NEXT;
	if (eth->h_proto == bpf_htons(ETH_P_IPV6)) {
		if (bpf_skb_pull_data(skb, sizeof(struct ethhdr) + sizeof(struct ipv6hdr) + sizeof(struct tcphdr)) < 0)
			return TCX_NEXT;
		data = (void *)(long)skb->data;
		data_end = (void *)(long)skb->data_end;
		eth = data;
		if ((void *)(eth + 1) > data_end)
			return TCX_NEXT;
		struct ipv6hdr *ip6 = (void *)(eth + 1);
		if ((void *)(ip6 + 1) > data_end || ip6->nexthdr != IPPROTO_TCP)
			return TCX_NEXT;
		struct tcphdr *tcp6 = (void *)(ip6 + 1);
		if ((void *)(tcp6 + 1) > data_end)
			return TCX_NEXT;
		struct hib_conn_key6_t ckey6 = {};
		__builtin_memcpy(ckey6.client_ip, &ip6->saddr, 16);
		__builtin_memcpy(ckey6.server_ip, &ip6->daddr, 16);
		ckey6.client_port = tcp6->source;
		ckey6.server_port = tcp6->dest;
		struct hib_conn_val_t *val6 = bpf_map_lookup_elem(&hibernated_conns6, &ckey6);
		if (!val6 || !val6->active)
			return TCX_NEXT;
		return vxpg_hib_intercept_ingress_v6(skb, &ckey6, val6, val6->branch_hash);
	}
	if (eth->h_proto != bpf_htons(ETH_P_IP))
		return TCX_NEXT;

	struct iphdr *ip = (void *)(eth + 1);
	if ((void *)(ip + 1) > data_end)
		return TCX_NEXT;
	if (ip->protocol != IPPROTO_TCP || ip->ihl != 5)
		return TCX_NEXT;

	struct tcphdr *tcp = (void *)(ip + 1);
	if ((void *)(tcp + 1) > data_end)
		return TCX_NEXT;

	struct hib_conn_key_t ckey = {};
	ckey.client_ip = ip->saddr;
	ckey.server_ip = ip->daddr;
	ckey.client_port = tcp->source;
	ckey.server_port = tcp->dest;

	struct hib_conn_val_t *val = bpf_map_lookup_elem(&hibernated_conns, &ckey);
	if (!val || !val->active)
		return TCX_NEXT;

	return vxpg_hib_intercept_ingress(skb, &ckey, val, val->branch_hash);
}

char LICENSE[] SEC("license") = "Dual MIT/GPL";
