package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
)

func checked(t *testing.T, file string) result {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), checkTimeout)
	defer cancel()
	return checkFile(ctx, file, "http://side.dk/address", netip.MustParseAddr(ownHome))
}

func TestTheCheckTellsWhatIsWrong(t *testing.T) {
	names := map[string][]string{"side.dk.": {site}}
	page := func(says string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) { fmt.Fprintln(w, says) }
	}
	pagesAt := func(says string) *home {
		h := newHome(t, names)
		h.page.Store(page(says))
		return h
	}
	home := pagesAt(ownHome)
	silent, _ := newServer(t, dns)
	stopped := newHome(t, names)
	stopped.device.Close()
	for name, c := range map[string]struct {
		file string
		want result
	}{
		"works":         {home.config, result{Works: true, SameAddress: true}},
		"other address": {pagesAt("93.184.216.99").config, result{Works: true}},
		"not a page":    {pagesAt("<html>").config, result{Reason: "no_page"}},
		"firewall":      {silent.config, result{Reason: "no_internet"}},
		"stopped":       {stopped.config, result{Reason: "no_answer"}},
		"wrong key":     {strings.Replace(home.config, "PublicKey = ", "PublicKey = AAAA", 1), result{Reason: "bad_file"}},
		"unknown name":  {strings.Replace(home.config, "127.0.0.1:", "findes-ikke.invalid:", 1), result{Reason: "no_address"}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			if got := checked(t, c.file); got != c.want {
				t.Errorf("got %+v, want %+v", got, c.want)
			}
		})
	}
}

// A made-up Azure: a managed identity and a key vault with one secret.
func azure(t *testing.T, secret *string) string {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/token" && r.Header.Get("X-IDENTITY-HEADER") == "header" && r.URL.Query().Get("resource") == "https://vault.azure.net":
			fmt.Fprint(w, `{"access_token":"token"}`)
		case r.URL.Path == "/secrets/wireguard" && r.Header.Get("Authorization") == "Bearer token" && *secret != "":
			fmt.Fprintf(w, `{"value":%q}`, *secret)
		case r.URL.Path == "/secrets/wireguard":
			w.WriteHeader(http.StatusNotFound)
		default:
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	t.Cleanup(server.Close)
	t.Setenv("IDENTITY_ENDPOINT", server.URL+"/token")
	t.Setenv("IDENTITY_HEADER", "header")
	return server.URL + "/"
}

func TestTheServerTestsTheNewestFileInTheKeyVault(t *testing.T) {
	home := newHome(t, map[string][]string{"side.dk.": {site}})
	home.page.Store(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, ownHome) }))
	secret := ""
	c := &checker{read: keyVault(azure(t, &secret), "wireguard"), page: "http://side.dk/", own: []netip.Addr{netip.MustParseAddr(ownHome)}}
	ask := func(method, path, body string) (int, string) {
		w := httptest.NewRecorder()
		c.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		return w.Code, strings.TrimSpace(w.Body.String())
	}
	works := `{"works":true,"reason":"","same_address":true}`

	if _, got := ask("POST", "/check", ""); got != `{"works":false,"reason":"no_file","same_address":false}` {
		t.Errorf("without a file: %s", got)
	}
	secret = home.config
	if _, got := ask("POST", "/check", ""); got != works {
		t.Errorf("with a file: %s", got)
	}
	secret = "slettet"
	if _, got := ask("POST", "/check", ""); !strings.Contains(got, "bad_file") {
		t.Errorf("a deleted file: %s", got)
	}
	if _, got := ask("POST", "/check", home.config); got != works {
		t.Errorf("a file in the body: %s", got)
	}
	t.Setenv("IDENTITY_HEADER", "wrong")
	if code, _ := ask("POST", "/check", ""); code != 502 {
		t.Errorf("without a login: %d", code)
	}
	if code, _ := ask("GET", "/check", ""); code != 404 {
		t.Errorf("GET: %d", code)
	}
}
