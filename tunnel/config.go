package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
)

// Config is one client of the WireGuard server. It holds a private key: never log or print it, and
// never repeat its content in an error.
type Config struct {
	privateKey, publicKey, presharedKey []byte
	address                             netip.Addr
	endpoint                            string // host:port of the home network

	Own []netip.Addr // the public addresses of the home network itself. Denied, like private ones.
}

// The DNS servers asked through the tunnel. Quad9 is based in Switzerland and keeps no addresses. The questions come from the home network,
// so sites answer as they would there.
var dnsServers = []netip.Addr{netip.MustParseAddr("9.9.9.9"), netip.MustParseAddr("149.112.112.112")}

// ParseConfig reads a WireGuard file with one interface and one peer. Only the fields named here
// are used. DNS and AllowedIPs in the file are ignored.
func ParseConfig(file string) (*Config, error) {
	fields := map[string]string{}
	section := ""
	for _, line := range strings.Split(file, "\n") {
		line, _, _ = strings.Cut(line, "#")
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "[") {
			section = strings.ToLower(strings.Trim(line, "[] "))
			if _, twice := fields[section]; twice {
				return nil, fmt.Errorf("more than one [%s] section", section)
			}
			fields[section] = ""
		} else if name, value, ok := strings.Cut(line, "="); ok {
			fields[section+"."+strings.ToLower(strings.TrimSpace(name))] = strings.TrimSpace(value)
		}
	}
	c := &Config{endpoint: fields["peer.endpoint"]}
	for _, k := range []struct {
		name     string
		to       *[]byte
		optional bool
	}{
		{"interface.privatekey", &c.privateKey, false},
		{"peer.publickey", &c.publicKey, false},
		{"peer.presharedkey", &c.presharedKey, true},
	} {
		value := fields[k.name]
		if value == "" && k.optional {
			continue
		}
		decoded, err := base64.StdEncoding.DecodeString(value)
		if err != nil || len(decoded) != 32 {
			return nil, fmt.Errorf("%s is missing or not a key", k.name)
		}
		*k.to = decoded
	}
	for _, part := range strings.Split(fields["interface.address"], ",") {
		if prefix, err := netip.ParsePrefix(strings.TrimSpace(part)); err == nil && prefix.Addr().Is4() {
			c.address = prefix.Addr()
			break
		}
	}
	if !c.address.IsValid() {
		return nil, errors.New("interface.address has no IPv4 address")
	}
	host, port, err := net.SplitHostPort(c.endpoint)
	if number, wrong := strconv.ParseUint(port, 10, 16); err != nil || wrong != nil || number == 0 || host == "" {
		return nil, errors.New("peer.endpoint is missing or not host:port")
	}
	return c, nil
}

// findHome looks up the home network and adds its addresses to Own. This is the only name looked up outside the tunnel.
func (c *Config) findHome(ctx context.Context) (netip.AddrPort, error) {
	host, port, _ := net.SplitHostPort(c.endpoint)
	number, err := net.DefaultResolver.LookupPort(ctx, "udp", port)
	if err != nil {
		return netip.AddrPort{}, errors.New("peer.endpoint has no valid port")
	}
	found, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil || len(found) == 0 {
		return netip.AddrPort{}, errors.New("the address of the home network was not found")
	}
	for i := range found {
		found[i] = found[i].Unmap()
	}
	c.Own = append(c.Own, found...)
	return netip.AddrPortFrom(found[0], uint16(number)), nil
}
