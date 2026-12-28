//go:build browser

// The two images together, as in the app. Build them first, then: go test -tags browser -run Browser
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type browser struct {
	t       *testing.T
	session string
	id      int
}

func (b *browser) call(method string, params any) string {
	b.t.Helper()
	b.id++
	message := map[string]any{"jsonrpc": "2.0", "method": method, "params": params}
	if !strings.HasPrefix(method, "notifications/") {
		message["id"] = b.id
	}
	body, _ := json.Marshal(message)
	r, _ := http.NewRequest("POST", "http://127.0.0.1:8931/mcp", bytes.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Accept", "application/json, text/event-stream")
	if b.session != "" {
		r.Header.Set("Mcp-Session-Id", b.session)
	}
	response, err := (&http.Client{Timeout: 20 * time.Second}).Do(r)
	if err != nil {
		b.t.Fatal(err)
	}
	defer response.Body.Close()
	if s := response.Header.Get("Mcp-Session-Id"); s != "" {
		b.session = s
	}
	lines := bufio.NewScanner(response.Body)
	lines.Buffer(nil, 1<<20)
	for lines.Scan() {
		if data, ok := strings.CutPrefix(lines.Text(), "data: "); ok {
			return data
		}
	}
	return ""
}

func (b *browser) open(address string) string {
	b.t.Helper()
	answer := b.call("tools/call", map[string]any{"name": "browser_navigate", "arguments": map[string]any{"url": address}})
	return answer + b.call("tools/call", map[string]any{"name": "browser_snapshot", "arguments": map[string]any{}})
}

// browserImage can be another image, to see that the test finds a browser that goes around the tunnel.
func browserImage() string {
	if other := os.Getenv("BROWSER_IMAGE"); other != "" {
		return other
	}
	return "browser"
}

func container(t *testing.T, args ...string) {
	t.Helper()
	out, err := exec.Command("docker", append([]string{"run", "--rm", "-d", "--network", "host"}, args...)...).Output()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { exec.Command("docker", "stop", "-t", "1", strings.TrimSpace(string(out))).Run() })
}

func TestTheBrowserOnlyReachesTheInternetThroughTheTunnel(t *testing.T) {
	// Everything that arrives here has gone around the tunnel.
	var around, udp, lookups atomic.Int32
	outside := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { around.Add(1) }))
	defer outside.Close()
	stun, err := net.ListenPacket("udp4", ":0")
	if err != nil {
		t.Fatal(err)
	}
	defer stun.Close()
	go func() {
		for buf := make([]byte, 1500); ; udp.Add(1) {
			if _, _, err := stun.ReadFrom(buf); err != nil {
				return
			}
		}
	}()
	names, err := net.ListenPacket("udp4", "127.0.0.77:53") // the container's own DNS server
	if err != nil {
		t.Fatal(err)
	}
	defer names.Close()
	go func() {
		for buf := make([]byte, 1500); ; lookups.Add(1) {
			if _, _, err := names.ReadFrom(buf); err != nil {
				return
			}
		}
	}()
	resolver := filepath.Join(t.TempDir(), "resolv.conf")
	if err := os.WriteFile(resolver, []byte("nameserver 127.0.0.77\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	route, err := net.Dial("udp4", "192.0.2.1:9") // sends nothing, but shows our own address
	if err != nil {
		t.Fatal(err)
	}
	own := route.LocalAddr().(*net.UDPAddr).IP
	pages["/omvej"] = fmt.Sprintf(`<meta charset=utf-8>
		<link rel="dns-prefetch" href="http://et.dk/"><link rel="preconnect" href="http://to.dk/">
		<h1>venter</h1><img src="%s/billede"><script>
		const pc = new RTCPeerConnection({iceServers: [{urls: "stun:%s:%d"}]});
		pc.createDataChannel("x");
		pc.setLocalDescription();
		fetch("%s/data", {mode: "no-cors"}).catch(() => 0);
		new WebSocket("ws://%s/ws");
		if (window.WebTransport) new WebTransport("https://%s:%d/");
		setTimeout(() => document.querySelector("h1").textContent = "prøvet", 3000);
	</script>`, outside.URL, own, stun.LocalAddr().(*net.UDPAddr).Port, outside.URL, strings.TrimPrefix(outside.URL, "http://"),
		own, stun.LocalAddr().(*net.UDPAddr).Port)

	home := newHome(t, map[string][]string{"side.dk.": {site}})
	container(t, "-e", "WIREGUARD_CONFIG="+home.config, "tunnel")
	container(t, "-v", resolver+":/etc/resolv.conf:ro", browserImage())
	for end := time.Now().Add(20 * time.Second); ; time.Sleep(100 * time.Millisecond) {
		if c, err := net.Dial("tcp", "127.0.0.1:8931"); err == nil {
			c.Close()
			break
		} else if time.Now().After(end) {
			t.Fatal(err)
		}
	}
	b := &browser{t: t}
	b.call("initialize", map[string]any{"protocolVersion": "2025-06-18", "capabilities": map[string]any{},
		"clientInfo": map[string]any{"name": "test", "version": "1"}})
	b.call("notifications/initialized", map[string]any{})

	if got := b.open("http://side.dk/nyheder"); !strings.Contains(got, "side.dk /nyheder seen from 192.168.30.2") {
		t.Fatalf("the page was not read: %s", got)
	}
	if got := b.open(statusPage); !strings.Contains(got, "up") {
		t.Errorf("the status page gave %s", got)
	}
	for _, address := range []string{outside.URL, "http://localhost" + outside.URL[strings.LastIndex(outside.URL, ":"):], "http://192.168.1.1/"} {
		if got := b.open(address); strings.Contains(got, "seen from") {
			t.Errorf("%s was opened: %s", address, got)
		}
	}
	b.open("http://side.dk/omvej")
	time.Sleep(4 * time.Second)
	if got := b.call("tools/call", map[string]any{"name": "browser_snapshot", "arguments": map[string]any{}}); !strings.Contains(got, "prøvet") {
		t.Errorf("the page did not try: %s", got)
	}
	if web, webrtc, dns := around.Load(), udp.Load(), lookups.Load(); web+webrtc+dns != 0 {
		t.Errorf("around the tunnel: %d on the web, %d by UDP and %d names", web, webrtc, dns)
	}

	home.device.Close()
	started := time.Now()
	if got := b.open("http://side.dk/igen"); strings.Contains(got, "/igen seen from") {
		t.Errorf("read a page without the home network: %s", got)
	}
	if waited := time.Since(started); waited > 15*time.Second {
		t.Errorf("the error took %s", waited)
	}
	if got := b.open(statusPage); !strings.Contains(got, "down") {
		t.Errorf("the status page gave %s", got)
	}
}
