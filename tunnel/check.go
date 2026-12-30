package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"time"
)

// addressPage answers with the address it was asked from.
const addressPage = "https://api.ipify.org"

const (
	checkTimeout = 45 * time.Second // also when another check has to finish first
	pageTimeout  = 10 * time.Second
	startTimeout = 15 * time.Second
)

// result is what a check found. It never holds an address or anything from the file.
type result struct {
	Works bool `json:"works"`
	// Reason is empty when it works. Otherwise: no_file, bad_file, no_address (the name of the home
	// network was not found), no_answer (from the WireGuard server), wrong_preshared_key,
	// no_preshared_key (the server wants one, and the file has none), no_internet (the server answers,
	// but lets nothing out) or no_page.
	Reason string `json:"reason"`
	// SameAddress says whether sites see the address that the file points to.
	SameAddress bool `json:"same_address"`
}

// open starts a tunnel with the file. Without one, the reason tells why.
func open(ctx context.Context, file string, own []netip.Addr) (*Tunnel, string) {
	if file == "" {
		return nil, "no_file"
	}
	config, err := ParseConfig(file)
	if err != nil {
		return nil, "bad_file"
	}
	config.Own = own
	tunnel, err := Open(ctx, config)
	if err != nil {
		return nil, "no_address"
	}
	return tunnel, ""
}

// check asks a site which address it sees.
func (t *Tunnel) check(ctx context.Context, page string) result {
	online := false
	for range 3 { // the first packets can be lost while the connection opens
		if online = t.up(ctx); online {
			break
		}
	}
	if !online {
		if t.answered() {
			return result{Reason: "no_internet"}
		}
		if t.refused.Load() && t.shared {
			return result{Reason: "wrong_preshared_key"}
		}
		if t.refused.Load() {
			return result{Reason: "no_preshared_key"}
		}
		return result{Reason: "no_answer"}
	}
	seen, err := t.seenFrom(ctx, page)
	if err != nil {
		return result{Reason: "no_page"}
	}
	return result{Works: true, SameAddress: slices.Contains(t.own, seen)}
}

func (t *Tunnel) seenFrom(ctx context.Context, page string) (netip.Addr, error) {
	client := &http.Client{Transport: &http.Transport{DialContext: t.dial, DisableKeepAlives: true}, Timeout: pageTimeout}
	body, err := fetch(ctx, client, page, nil)
	if err != nil {
		return netip.Addr{}, err
	}
	return netip.ParseAddr(strings.TrimSpace(string(body)))
}

// answered says whether the WireGuard server has accepted our key.
func (t *Tunnel) answered() bool {
	state, err := t.device.IpcGet()
	return err == nil && strings.Contains(state, "last_handshake_time_sec=") &&
		!strings.Contains(state, "last_handshake_time_sec=0\n")
}

// keeper is the proxy for the file in the key vault. It also tests that file, through the connection
// that is already open, because two with the same file interrupt each other.
type keeper struct {
	read func(context.Context) (string, error)
	page string
	own  []netip.Addr
	busy chan struct{} // room for one. Whoever has it may change the two below
	file string
	now  atomic.Pointer[Tunnel] // nil until there is a file that can be used
}

func newKeeper(read func(context.Context) (string, error), page string, own ...netip.Addr) *keeper {
	return &keeper{read: read, page: page, own: own, busy: make(chan struct{}, 1)}
}

func (k *keeper) lock(ctx context.Context) bool {
	select {
	case k.busy <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	}
}

func (k *keeper) unlock() { <-k.busy }

// renew reads the file and opens the tunnel again if the file is new or the tunnel is down. The
// address of the home network can have changed. Without a tunnel, the reason tells why.
func (k *keeper) renew(ctx context.Context) (*Tunnel, string, error) {
	// Someone who stops waiting must not make the network look down.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), checkTimeout)
	defer cancel()
	file, err := k.read(ctx)
	if err != nil {
		fmt.Fprintln(os.Stderr, "the key vault did not answer")
		return nil, "", err
	}
	tunnel := k.now.Load()
	if tunnel != nil && file == k.file && (tunnel.up(ctx) || !tunnel.watch.silent()) {
		return tunnel, "", nil
	}
	if tunnel != nil {
		tunnel.Close()
		k.now.Store(nil)
	}
	tunnel, reason := open(ctx, file, k.own)
	k.file = file
	k.now.Store(tunnel)
	return tunnel, reason, nil
}

// start opens the tunnel if nobody has. The key vault or the file may not have been there before.
func (k *keeper) start(ctx context.Context) *Tunnel {
	ctx, cancel := context.WithTimeout(ctx, startTimeout)
	defer cancel()
	if !k.lock(ctx) {
		return nil
	}
	defer k.unlock()
	if tunnel := k.now.Load(); tunnel != nil {
		return tunnel
	}
	tunnel, _, _ := k.renew(ctx)
	return tunnel
}

func (k *keeper) close() {
	if tunnel := k.now.Swap(nil); tunnel != nil {
		tunnel.Close()
	}
}

// ServeHTTP is the proxy.
func (k *keeper) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	tunnel := k.now.Load()
	if tunnel == nil {
		tunnel = k.start(r.Context())
	}
	if tunnel == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		io.WriteString(w, "down")
		return
	}
	tunnel.ServeHTTP(w, r)
}

// check answers POST /check. It reads the file each time, so a new one is used at once. Someone who
// already holds another file can send that in the body instead.
func (k *keeper) check(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), checkTimeout)
	defer cancel()
	stalled := http.NewResponseController(w)
	stalled.SetReadDeadline(time.Now().Add(pageTimeout))
	sent, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 8192))
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	stalled.SetReadDeadline(time.Time{})
	if !k.lock(ctx) {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	defer k.unlock()
	var tunnel *Tunnel
	var reason string
	if len(sent) > 0 {
		if tunnel, reason = open(ctx, string(sent), k.own); tunnel != nil {
			defer tunnel.Close()
		}
	} else if tunnel, reason, err = k.renew(ctx); err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	found := result{Reason: reason}
	if tunnel != nil {
		found = tunnel.check(ctx, k.page)
	}
	if ctx.Err() != nil { // the time ran out, so the reason can be wrong
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	fmt.Printf("check works=%t reason=%s same_address=%t\n", found.Works, found.Reason, found.SameAddress)
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(found)
}

func (k *keeper) checks() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /check", k.check)
	return mux
}

// keyVault reads the newest file from an Azure Key Vault with the managed identity of the container
// app. An empty file means that there is none.
func keyVault(vault, secret string) func(context.Context) (string, error) {
	return func(ctx context.Context) (string, error) {
		client := &http.Client{Timeout: 10 * time.Second}
		login := os.Getenv("IDENTITY_ENDPOINT") + "?" + url.Values{
			"api-version": {"2019-08-01"}, "resource": {"https://vault.azure.net"}}.Encode()
		var token struct {
			Value string `json:"access_token"`
		}
		body, err := fetch(ctx, client, login, map[string]string{"X-IDENTITY-HEADER": os.Getenv("IDENTITY_HEADER")})
		if err != nil || json.Unmarshal(body, &token) != nil {
			return "", errors.New("no token")
		}
		var found struct {
			Value string `json:"value"`
		}
		body, err = fetch(ctx, client, strings.TrimRight(vault, "/")+"/secrets/"+secret+"?api-version=7.4",
			map[string]string{"Authorization": "Bearer " + token.Value})
		if errors.Is(err, errMissing) {
			return "", nil
		}
		if err != nil || json.Unmarshal(body, &found) != nil {
			return "", errors.New("no secret")
		}
		return found.Value, nil
	}
}

var errMissing = errors.New("missing")

func fetch(ctx context.Context, client *http.Client, address string, headers map[string]string) ([]byte, error) {
	r, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	for name, value := range headers {
		r.Header.Set(name, value)
	}
	answer, err := client.Do(r)
	if err != nil {
		return nil, err
	}
	defer answer.Body.Close()
	if answer.StatusCode == http.StatusNotFound {
		return nil, errMissing
	}
	if answer.StatusCode != http.StatusOK {
		return nil, errors.New("refused")
	}
	return io.ReadAll(io.LimitReader(answer.Body, 64*1024))
}
