package main

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

// A page must fail within a few seconds when the home network is down.
const (
	dialTimeout   = 6 * time.Second
	lookupTimeout = 2 * time.Second // then once more, because a lost packet is not sent again
	statusTimeout = 4 * time.Second
)

// Tunnel is an HTTP proxy. Everything it is asked for goes through the home network.
type Tunnel struct {
	device  *device.Device
	network *netstack.Net
	own     []netip.Addr
	forward *httputil.ReverseProxy
	watch   *watch
	stopped chan struct{}
	once    sync.Once

	shared  bool         // whether the file has a preshared key
	refused *atomic.Bool // whether we refused an answer from the server. See listen
}

// Open connects to the home network in the background. Nothing goes another way if it is down.
func Open(ctx context.Context, c *Config) (*Tunnel, error) {
	home, err := c.findHome(ctx)
	if err != nil {
		return nil, err
	}
	tun, network, err := netstack.CreateNetTUN([]netip.Addr{c.address}, dnsServers, 1420)
	if err != nil {
		return nil, err
	}
	refused := new(atomic.Bool)
	dev := device.NewDevice(tun, conn.NewDefaultBind(), listen(refused))
	settings := fmt.Sprintf(
		"private_key=%s\npublic_key=%s\nendpoint=%s\nallowed_ip=0.0.0.0/0\npersistent_keepalive_interval=25\n",
		hex.EncodeToString(c.privateKey), hex.EncodeToString(c.publicKey), home)
	if c.presharedKey != nil {
		settings += fmt.Sprintf("preshared_key=%s\n", hex.EncodeToString(c.presharedKey))
	}
	if dev.IpcSet(settings) != nil || dev.Up() != nil { // the error can repeat the settings
		dev.Close()
		return nil, errors.New("WireGuard did not start")
	}
	t := &Tunnel{device: dev, network: network, own: c.Own, stopped: make(chan struct{}),
		shared: c.presharedKey != nil, refused: refused}
	t.watch = &watch{up: func() bool { return t.up(context.Background()) }}
	go t.watch.run(t.stopped)
	t.forward = &httputil.ReverseProxy{
		Rewrite:      func(*httputil.ProxyRequest) {},
		Transport:    &http.Transport{DialContext: t.dial, DisableCompression: true, IdleConnTimeout: 30 * time.Second},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) { refuse(w, err) },
	}
	return t, nil
}

// listen is the log of the device. It writes nothing, because the log can name addresses. It only notes
// that the server answered and that the answer could not be read. The server does not answer unless it
// knows our key and we know its key, so then the preshared keys are not the same.
func listen(refused *atomic.Bool) *device.Logger {
	return &device.Logger{
		Verbosef: func(format string, _ ...any) {
			if strings.HasPrefix(format, "Received invalid response message") {
				refused.Store(true)
			}
		},
		Errorf: device.DiscardLogf,
	}
}

// Close lets go of the home network. The device is only taken down and not closed, because the library
// panics if something is sent at that moment. The little it still holds is freed when the program stops.
func (t *Tunnel) Close() {
	t.once.Do(func() {
		close(t.stopped)
		t.watch.closeAll()
		t.device.Down()
	})
}

func (t *Tunnel) dial(ctx context.Context, _, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	number, err := strconv.ParseUint(port, 10, 16)
	if err != nil {
		return nil, err
	}
	if !portAllowed(uint16(number)) {
		return nil, errDenied
	}
	ctx, cancel := context.WithTimeout(ctx, dialTimeout)
	defer cancel()
	found, err := t.lookup(ctx, host)
	if err != nil {
		return nil, err
	}
	// The checked address is the one connected to, so a second lookup cannot give another answer.
	var ip netip.Addr
	if len(found) == 0 {
		return nil, errors.New("no address")
	}
	for _, a := range found {
		if ip, err = netip.ParseAddr(a); err != nil || !isPublic(ip) || slices.Contains(t.own, ip) {
			return nil, errDenied
		}
	}
	c, err := t.network.DialContextTCPAddrPort(ctx, netip.AddrPortFrom(ip, uint16(number)))
	if err != nil {
		return nil, err
	}
	return t.watch.add(c), nil
}

// errDenied means that the address is not on the public internet, or is the home network itself.
var errDenied = errors.New("denied")

func refuse(w http.ResponseWriter, err error) {
	if errors.Is(err, errDenied) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	w.WriteHeader(http.StatusBadGateway)
}

func (t *Tunnel) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.Method == http.MethodConnect:
		t.pass(w, r)
	case r.URL.Hostname() == "tunnel.invalid":
		t.status(w, r)
	default:
		t.forward.ServeHTTP(w, r)
	}
}

// status answers http://tunnel.invalid/status, a name that never exists on the internet. The browser
// sees the same error for a site that is down and a home network that is down. This tells which.
func (t *Tunnel) status(w http.ResponseWriter, r *http.Request) {
	if !t.up(r.Context()) {
		w.WriteHeader(http.StatusServiceUnavailable)
		io.WriteString(w, "down")
		return
	}
	io.WriteString(w, "up")
}

func (t *Tunnel) up(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, statusTimeout)
	defer cancel()
	answers := make(chan error, len(dnsServers))
	for _, server := range dnsServers { // one of them is enough
		go func() {
			c, err := t.network.DialContextTCPAddrPort(ctx, netip.AddrPortFrom(server, 53))
			if err == nil {
				c.Close()
			}
			answers <- err
		}()
	}
	for range dnsServers {
		if <-answers == nil {
			return true
		}
	}
	return false
}

func (t *Tunnel) lookup(ctx context.Context, host string) ([]string, error) {
	first, cancel := context.WithTimeout(ctx, lookupTimeout)
	defer cancel()
	found, err := t.network.LookupContextHost(first, host)
	if first.Err() != nil {
		return t.network.LookupContextHost(ctx, host)
	}
	return found, err
}

// pass connects the browser with the site and moves the encrypted bytes without reading them.
func (t *Tunnel) pass(w http.ResponseWriter, r *http.Request) {
	site, err := t.dial(r.Context(), "tcp", r.Host)
	if err != nil {
		refuse(w, err)
		return
	}
	defer site.Close()
	browser, buffered, err := http.NewResponseController(w).Hijack()
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	defer browser.Close()
	if _, err := io.WriteString(browser, "HTTP/1.1 200 Connection established\r\n\r\n"); err != nil {
		return
	}
	done := make(chan struct{})
	go func() {
		move(site, buffered)
		close(done)
	}()
	move(browser, site)
	<-done
}

func move(to net.Conn, from io.Reader) {
	io.Copy(to, from)
	closeWrite(to)
}
