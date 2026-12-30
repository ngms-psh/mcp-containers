package main

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

// The made-up home network. These addresses exist only inside the tunnel, so an answer from one of
// them proves that the traffic went through it.
const (
	site    = "93.184.216.34"
	ownHome = "93.184.216.35" // the public address of the home itself
	router  = "192.168.1.1"
	dns     = "9.9.9.9"
)

// pages on the made-up web server, by path. Set before the home starts.
var pages = map[string]string{}

type home struct {
	config string // the file for our client
	device *device.Device
	client string       // the public key of our client, as the device wants it
	page   atomic.Value // an http.HandlerFunc that answers every page instead
}

type key struct{ private, public []byte }

func newKey(t *testing.T) key {
	t.Helper()
	k, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return key{k.Bytes(), k.PublicKey().Bytes()}
}

// newHome starts a WireGuard server with a DNS server and a web server on every address and port 80.
func newHome(t *testing.T, names map[string][]string) *home {
	t.Helper()
	home, network := newServer(t, site, ownHome, router, dns)
	udp, err := network.ListenUDPAddrPort(netip.MustParseAddrPort(dns + ":53"))
	if err != nil {
		t.Fatal(err)
	}
	go answerNames(udp, names)
	tcp, err := network.ListenTCPAddrPort(netip.MustParseAddrPort(dns + ":53"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { tcp.Close() })
	web, err := network.ListenTCP(&net.TCPAddr{Port: 80})
	if err != nil {
		t.Fatal(err)
	}
	go http.Serve(web, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if page, ok := home.page.Load().(http.HandlerFunc); ok {
			page(w, r)
			return
		}
		if r.URL.Path == "/slow" { // sends the first part at once and the rest after a while
			io.WriteString(w, "first ")
			w.(http.Flusher).Flush()
			time.Sleep(9 * time.Second)
			io.WriteString(w, "last")
			return
		}
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, r.URL.Query().Get("to"), http.StatusFound)
			return
		}
		if page, ok := pages[r.URL.Path]; ok {
			w.Header().Set("Content-Type", "text/html")
			io.WriteString(w, page)
			return
		}
		visitor, _, _ := net.SplitHostPort(r.RemoteAddr)
		fmt.Fprintf(w, "%s %s seen from %s", r.Host, r.URL.Path, visitor)
	}))

	return home
}

// newServer starts only the WireGuard server. Nothing answers on its addresses.
func newServer(t *testing.T, own ...string) (*home, *netstack.Net) {
	t.Helper()
	server, client := newKey(t), newKey(t)
	port := freePort(t)
	var addresses []netip.Addr
	for _, a := range own {
		addresses = append(addresses, netip.MustParseAddr(a))
	}
	tun, network, err := netstack.CreateNetTUN(addresses, nil, 1420)
	if err != nil {
		t.Fatal(err)
	}
	dev := device.NewDevice(tun, conn.NewDefaultBind(), device.NewLogger(device.LogLevelSilent, ""))
	t.Cleanup(dev.Close)
	if err := dev.IpcSet(fmt.Sprintf("private_key=%s\nlisten_port=%d\npublic_key=%s\nallowed_ip=192.168.30.2/32\n",
		hex.EncodeToString(server.private), port, hex.EncodeToString(client.public))); err != nil {
		t.Fatal(err)
	}
	if err := dev.Up(); err != nil {
		t.Fatal(err)
	}
	return &home{device: dev, client: hex.EncodeToString(client.public), config: fmt.Sprintf(
		"[Interface]\nPrivateKey = %s\nAddress = 192.168.30.2/32\n[Peer]\nPublicKey = %s\nEndpoint = 127.0.0.1:%d\nAllowedIPs = 0.0.0.0/0\n",
		base64.StdEncoding.EncodeToString(client.private),
		base64.StdEncoding.EncodeToString(server.public), port)}, network
}

// requirePresharedKey turns one on for our client on the server.
func (h *home) requirePresharedKey(t *testing.T, shared []byte) {
	t.Helper()
	if err := h.device.IpcSet(fmt.Sprintf("public_key=%s\nupdate_only=true\npreshared_key=%s\n", h.client, hex.EncodeToString(shared))); err != nil {
		t.Fatal(err)
	}
}

func freePort(t *testing.T) int {
	t.Helper()
	c, err := net.ListenUDP("udp", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	return c.LocalAddr().(*net.UDPAddr).Port
}

func answerNames(c net.PacketConn, names map[string][]string) {
	buf := make([]byte, 1500)
	for {
		n, from, err := c.ReadFrom(buf)
		if err != nil {
			return
		}
		var m dnsmessage.Message
		if m.Unpack(buf[:n]) != nil {
			continue
		}
		q := m.Questions[0]
		m.Response, m.RecursionAvailable, m.Additionals = true, true, nil
		found := names[q.Name.String()]
		if found == nil {
			m.RCode = dnsmessage.RCodeNameError
		}
		for _, a := range found {
			m.Answers = append(m.Answers, dnsmessage.Resource{
				Header: dnsmessage.ResourceHeader{Name: q.Name, Type: q.Type, Class: q.Class, TTL: 60},
				Body:   &dnsmessage.AResource{A: netip.MustParseAddr(a).As4()},
			})
		}
		if out, err := m.Pack(); err == nil {
			c.WriteTo(out, from)
		}
	}
}

// proxyTo starts the tunnel and returns a client that, like the browser, only knows the proxy.
func proxyTo(t *testing.T, file string, own ...string) *http.Client {
	t.Helper()
	config, err := ParseConfig(file)
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range own {
		config.Own = append(config.Own, netip.MustParseAddr(a))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tunnel, err := Open(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(tunnel.Close)
	front := httptest.NewServer(tunnel)
	t.Cleanup(front.Close)
	address, _ := url.Parse(front.URL)
	return &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(address)}, Timeout: 30 * time.Second}
}

func get(t *testing.T, client *http.Client, address string) (int, string) {
	t.Helper()
	response, err := client.Get(address)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return response.StatusCode, string(body)
}
