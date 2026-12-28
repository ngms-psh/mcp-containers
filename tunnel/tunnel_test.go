package main

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"testing"
	"time"
)

func TestAPageAndItsNameComeFromTheHomeNetwork(t *testing.T) {
	home := newHome(t, map[string][]string{"side.dk.": {site}})
	client := proxyTo(t, home.config)

	status, body := get(t, client, "http://side.dk/nyheder")

	if status != 200 || body != "side.dk /nyheder seen from 192.168.30.2" {
		t.Fatalf("got %d %q", status, body)
	}
}

func TestOnlyPublicAddressesAreReached(t *testing.T) {
	home := newHome(t, map[string][]string{
		"side.dk.":   {site},
		"router.dk.": {router},
		"both.dk.":   {site, router},
		"home.dk.":   {ownHome},
	})
	client := proxyTo(t, home.config, ownHome)

	for _, address := range []string{
		"http://192.168.1.1/",       // the router, which answers inside the tunnel
		"http://router.dk/",         // the same behind a name
		"http://both.dk/",           // one private address is enough
		"http://93.184.216.35/",     // the public address of the home
		"http://home.dk/",           // the same behind a name
		"http://127.0.0.1/",         // the container itself
		"http://169.254.169.254/",   // where a cloud gives out identities
		"http://168.63.129.16/",     // Azure's own address, which is in a public range
		"http://100.64.0.1/",        // shared by an internet provider's customers
		"http://[::1]/",             // IPv6 has no way through the tunnel
		"http://[::ffff:10.0.0.1]/", // IPv4 written as IPv6
		"http://side.dk:25/",        // mail
		"http://side.dk/redirect?to=http://192.168.1.1/",
		"http://side.dk/redirect?to=http://home.dk/",
	} {
		if status, body := get(t, client, address); status != 403 || body != "" {
			t.Errorf("%s gave %d %q", address, status, body)
		}
	}
	if status, _ := get(t, client, "http://side.dk/redirect?to=http://side.dk/ny"); status != 200 {
		t.Errorf("an ordinary redirect gave %d", status)
	}
}

func connect(t *testing.T, client *http.Client, target string) (*http.Response, net.Conn) {
	t.Helper()
	proxy, _ := client.Transport.(*http.Transport).Proxy(nil)
	c, err := net.Dial("tcp", proxy.Host)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	c.SetDeadline(time.Now().Add(10 * time.Second))
	fmt.Fprintf(c, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n", target, target)
	response, err := http.ReadResponse(bufio.NewReaderSize(c, 16), &http.Request{Method: "CONNECT"})
	if err != nil {
		t.Fatal(err)
	}
	return response, c
}

func TestAnEncryptedConnectionIsPassedOn(t *testing.T) {
	home := newHome(t, map[string][]string{"side.dk.": {site}, "router.dk.": {router}})
	client := proxyTo(t, home.config)

	response, c := connect(t, client, "side.dk:80")
	if response.StatusCode != 200 {
		t.Fatalf("got %d", response.StatusCode)
	}
	fmt.Fprint(c, "GET /inde HTTP/1.0\r\nHost: side.dk\r\n\r\n")
	page, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil {
		t.Fatal(err)
	}
	if body, _ := io.ReadAll(page.Body); string(body) != "side.dk /inde seen from 192.168.30.2" {
		t.Fatalf("got %q", body)
	}

	for _, target := range []string{"router.dk:80", "192.168.1.1:443", "127.0.0.1:8931"} {
		if response, _ := connect(t, client, target); response.StatusCode != 403 {
			t.Errorf("%s gave %d", target, response.StatusCode)
		}
	}
}

// The browser asks for this page to learn whether an error is ours or the site's.
const statusPage = "http://tunnel.invalid/status"

func TestStatusTellsWhetherTheHomeNetworkIsUp(t *testing.T) {
	t.Parallel()
	home := newHome(t, map[string][]string{"side.dk.": {site}})
	client := proxyTo(t, home.config)
	if status, _ := get(t, client, "http://findes-ikke.dk/"); status != 502 {
		t.Errorf("an unknown name gave %d", status)
	}
	if status, body := get(t, client, statusPage); status != 200 || body != "up" {
		t.Errorf("up: got %d %q", status, body)
	}

	home.device.Close()

	started := time.Now()
	if status, _ := get(t, client, "http://side.dk/"); status != 502 {
		t.Errorf("a page without the home network gave %d", status)
	}
	if status, body := get(t, client, statusPage); status != 503 || body != "down" {
		t.Errorf("down: got %d %q", status, body)
	}
	if waited := time.Since(started); waited > 12*time.Second {
		t.Errorf("the two answers took %s", waited)
	}
}

func TestTheTunnelStartsWhileTheHomeNetworkIsDown(t *testing.T) {
	t.Parallel()
	home := newHome(t, nil)
	home.device.Close()

	if status, _ := get(t, proxyTo(t, home.config), statusPage); status != 503 {
		t.Errorf("got %d", status)
	}
}

func TestAnOpenConnectionIsClosedWhenTheHomeNetworkGoesDown(t *testing.T) {
	t.Parallel()
	home := newHome(t, map[string][]string{"side.dk.": {site}})
	client := proxyTo(t, home.config)
	response, c := connect(t, client, "side.dk:80")
	if response.StatusCode != 200 {
		t.Fatalf("got %d", response.StatusCode)
	}
	get(t, client, "http://side.dk/")

	time.Sleep(5 * time.Second) // idle for so long that the network has been asked about

	home.device.Close()
	c.SetDeadline(time.Now().Add(20 * time.Second))
	fmt.Fprint(c, "GET / HTTP/1.1\r\nHost: side.dk\r\n\r\n")

	started := time.Now()
	if _, err := c.Read(make([]byte, 1)); err != io.EOF {
		t.Errorf("the open connection gave %v", err)
	}
	if waited := time.Since(started); waited > 8*time.Second {
		t.Errorf("the open connection took %s", waited)
	}
	if status, _ := get(t, client, "http://side.dk/"); status != 502 {
		t.Errorf("a page over an old connection gave %d", status)
	}
	if waited := time.Since(started); waited > 16*time.Second {
		t.Errorf("it took %s", waited)
	}
}

func TestAPageThatStopsHalfwayFailsOnlyWhenTheHomeNetworkIsDown(t *testing.T) {
	for _, down := range []bool{false, true} {
		t.Run(fmt.Sprintf("down=%v", down), func(t *testing.T) {
			t.Parallel()
			home := newHome(t, map[string][]string{"side.dk.": {site}})
			client := proxyTo(t, home.config)
			response, err := client.Get("http://side.dk/slow")
			if err != nil {
				t.Fatal(err)
			}
			first := make([]byte, 6)
			if _, err := io.ReadFull(response.Body, first); err != nil {
				t.Fatal(err)
			}
			if down {
				home.device.Close()
			}
			started := time.Now()
			rest, err := io.ReadAll(response.Body)
			if down && err == nil {
				t.Error("half a page was taken for a whole one")
			}
			if !down && (err != nil || string(rest) != "last") {
				t.Errorf("a slow page gave %q and %v", rest, err)
			}
			if waited := time.Since(started); waited > 12*time.Second {
				t.Errorf("it took %s", waited)
			}
		})
	}
}
