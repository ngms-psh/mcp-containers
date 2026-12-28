package main

import (
	"net/netip"
	"slices"
)

// IPv4 ranges that are not on the public internet, from the IANA registries for special-purpose and
// multicast addresses. 168.63.129.16 is Azure's own service address in an ordinary range.
var notPublic = prefixes(
	"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
	"192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15",
	"198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3", "168.63.129.16/32",
)

func prefixes(all ...string) (out []netip.Prefix) {
	for _, p := range all {
		out = append(out, netip.MustParsePrefix(p))
	}
	return out
}

// isPublic says whether ip is an IPv4 address on the public internet. The tunnel has only IPv4.
func isPublic(ip netip.Addr) bool {
	return ip.Is4() && !slices.ContainsFunc(notPublic, func(p netip.Prefix) bool { return p.Contains(ip) })
}

func portAllowed(port uint16) bool { return port == 80 || port == 443 || port >= 1024 }
