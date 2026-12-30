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
	"time"
)

// addressPage answers with the address it was asked from.
const addressPage = "https://api.ipify.org"

const (
	checkTimeout = 45 * time.Second // also when another check has to finish first
	pageTimeout  = 10 * time.Second
)

// result is what a check found. It never holds an address or anything from the file.
type result struct {
	Works bool `json:"works"`
	// Reason is empty when it works. Otherwise: no_file, bad_file, no_address (the name of the home
	// network was not found), no_answer (from the WireGuard server), no_internet (the server answers,
	// but lets nothing out) or no_page.
	Reason string `json:"reason"`
	// SameAddress says whether sites see the address that the file points to.
	SameAddress bool `json:"same_address"`
}

// checkFile opens a tunnel with the file, asks a site which address it sees, and closes it again.
func checkFile(ctx context.Context, file, page string, own ...netip.Addr) result {
	config, err := ParseConfig(file)
	if err != nil {
		return result{Reason: "bad_file"}
	}
	config.Own = own
	tunnel, err := Open(ctx, config)
	if err != nil {
		return result{Reason: "no_address"}
	}
	defer tunnel.Close()
	online := false
	for range 3 { // the first packets can be lost while the connection opens
		if online = tunnel.up(ctx); online {
			break
		}
	}
	if !online {
		if tunnel.answered() {
			return result{Reason: "no_internet"}
		}
		return result{Reason: "no_answer"}
	}
	seen, err := tunnel.seenFrom(ctx, page)
	if err != nil {
		return result{Reason: "no_page"}
	}
	return result{Works: true, SameAddress: slices.Contains(tunnel.own, seen)}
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

// checker answers POST /check. It reads the file each time, so a new one counts at once. Someone who
// already holds another file can send that in the body instead.
type checker struct {
	read func(context.Context) (string, error)
	page string
	own  []netip.Addr
	busy chan struct{} // room for one, because two at once with the same file interrupt each other
}

func newChecker(read func(context.Context) (string, error), page string, own ...netip.Addr) *checker {
	return &checker{read: read, page: page, own: own, busy: make(chan struct{}, 1)}
}

func (c *checker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost || r.URL.Path != "/check" {
		http.NotFound(w, r)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), checkTimeout)
	defer cancel()
	sent, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 8192))
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	select {
	case c.busy <- struct{}{}:
		defer func() { <-c.busy }()
	case <-ctx.Done():
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	file := string(sent)
	if file == "" {
		if file, err = c.read(ctx); err != nil {
			fmt.Fprintln(os.Stderr, "the key vault did not answer")
			w.WriteHeader(http.StatusBadGateway)
			return
		}
	}
	found := result{Reason: "no_file"}
	if file != "" {
		found = checkFile(ctx, file, c.page, c.own...)
	}
	if ctx.Err() != nil { // the time ran out, so the reason can be wrong
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	fmt.Printf("check works=%t reason=%s same_address=%t\n", found.Works, found.Reason, found.SameAddress)
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(found)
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
