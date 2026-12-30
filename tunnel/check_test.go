package main

import (
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

func checked(t *testing.T, file string) result {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), checkTimeout)
	defer cancel()
	tunnel, reason := open(ctx, file, []netip.Addr{netip.MustParseAddr(ownHome)})
	if tunnel == nil {
		return result{Reason: reason}
	}
	defer tunnel.Close()
	return tunnel.check(ctx, "http://side.dk/address")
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
	// Each case has a server of its own. The clients run at the same time, and a server refuses a client
	// that uses the same key as another just did.
	home := func() string { return pagesAt(ownHome).config }
	silent, _ := newServer(t, dns)
	shared := newKey(t).private
	secured := func() string {
		h := pagesAt(ownHome)
		h.requirePresharedKey(t, shared)
		return h.config
	}
	withShared := func(file string, key []byte) string {
		return file + "PresharedKey = " + base64.StdEncoding.EncodeToString(key) + "\n"
	}
	stranger := home()
	stranger = strings.Replace(stranger, field(stranger, "PrivateKey"), base64.StdEncoding.EncodeToString(newKey(t).private), 1)
	stopped := newHome(t, names)
	stopped.device.Close()
	for name, c := range map[string]struct {
		file string
		want result
	}{
		"works":                     {home(), result{Works: true, SameAddress: true}},
		"other address":             {pagesAt("93.184.216.99").config, result{Works: true}},
		"not a page":                {pagesAt("<html>").config, result{Reason: "no_page"}},
		"firewall":                  {silent.config, result{Reason: "no_internet"}},
		"preshared key":             {withShared(secured(), shared), result{Works: true, SameAddress: true}},
		"wrong preshared key":       {withShared(secured(), newKey(t).private), result{Reason: "wrong_preshared_key"}},
		"preshared key not wanted":  {withShared(home(), shared), result{Reason: "wrong_preshared_key"}},
		"preshared key is missing":  {secured(), result{Reason: "no_preshared_key"}},
		"client the server deleted": {stranger, result{Reason: "no_answer"}},
		"stopped":                   {stopped.config, result{Reason: "no_answer"}},
		"wrong key":                 {strings.Replace(home(), "PublicKey = ", "PublicKey = AAAA", 1), result{Reason: "bad_file"}},
		"bad port":                  {regexp.MustCompile(`127.0.0.1:\d+`).ReplaceAllString(home(), "127.0.0.1:99999"), result{Reason: "bad_file"}},
		"unknown name":              {strings.Replace(home(), "127.0.0.1:", "findes-ikke.invalid:", 1), result{Reason: "no_address"}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			if got := checked(t, c.file); got != c.want {
				t.Errorf("got %+v, want %+v", got, c.want)
			}
		})
	}
}

// field is one value from a WireGuard file.
func field(file, name string) string {
	_, rest, _ := strings.Cut(file, name+" = ")
	value, _, _ := strings.Cut(rest, "\n")
	return value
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
	k := newKeeper(keyVault(azure(t, &secret), "wireguard"), "http://side.dk/", netip.MustParseAddr(ownHome))
	ask := func(method, path, body string) (int, string) {
		w := httptest.NewRecorder()
		k.checks().ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		return w.Code, strings.TrimSpace(w.Body.String())
	}
	defer k.close()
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
	if code, _ := ask("GET", "/check", ""); code != 405 {
		t.Errorf("GET: %d", code)
	}
}

func TestAStalledCallerHoldsNobodyUp(t *testing.T) {
	k := newKeeper(func(context.Context) (string, error) { return "", nil }, "")
	server := httptest.NewServer(k.checks())
	defer server.Close()
	stalled, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer stalled.Close()
	fmt.Fprint(stalled, "POST /check HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabc")
	time.Sleep(100 * time.Millisecond)
	client := &http.Client{Timeout: 5 * time.Second}
	answer, err := client.Post(server.URL+"/check", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	answer.Body.Close()
}

func TestTheProxyUsesTheFileInTheKeyVault(t *testing.T) {
	names := map[string][]string{"side.dk.": {site}}
	says := func(what string) *home {
		h := newHome(t, names)
		h.page.Store(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, what) }))
		return h
	}
	home, other := says("hjemme"), says("et andet sted")
	secret := ""
	k := newKeeper(keyVault(azure(t, &secret), "wireguard"), "http://side.dk/")
	defer k.close()
	front := httptest.NewServer(k)
	defer front.Close()
	address, _ := url.Parse(front.URL)
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(address)}, Timeout: 20 * time.Second}
	check := func() {
		k.checks().ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("POST", "/check", nil))
	}

	if code, _ := get(t, client, "http://side.dk/"); code != 503 {
		t.Errorf("without a file: %d", code)
	}
	secret = home.config
	if _, got := get(t, client, "http://side.dk/"); got != "hjemme" {
		t.Errorf("the file came later: %q", got)
	}
	open := k.now.Load()
	check()
	if k.now.Load() != open {
		t.Error("the check opened the connection again and interrupted what went through it")
	}
	secret = other.config
	check()
	if _, got := get(t, client, "http://side.dk/"); got != "et andet sted" {
		t.Errorf("a new file: %q", got)
	}
	secret = "slettet"
	check()
	if code, _ := get(t, client, "http://side.dk/"); code != 503 {
		t.Errorf("a deleted file: %d", code)
	}
}

func TestACheckDoesNotInterruptWhatIsLoading(t *testing.T) {
	home := newHome(t, map[string][]string{"side.dk.": {site}})
	more := make(chan struct{})
	home.page.Store(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "først ")
		w.(http.Flusher).Flush()
		if r.URL.Path == "/langsom" {
			<-more
		}
		fmt.Fprint(w, "sidst")
	}))
	secret := home.config
	k := newKeeper(keyVault(azure(t, &secret), "wireguard"), "http://side.dk/")
	defer k.close()
	front := httptest.NewServer(k)
	defer front.Close()
	address, _ := url.Parse(front.URL)
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(address)}, Timeout: 20 * time.Second}
	loading, err := client.Get("http://side.dk/langsom")
	if err != nil {
		t.Fatal(err)
	}
	defer loading.Body.Close()

	k.checks().ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("POST", "/check", nil))
	ctx, cancel := context.WithCancel(context.Background())
	k.read = func(context.Context) (string, error) {
		cancel() // the caller gives up
		return home.config, nil
	}
	time.Sleep(quietBeforeProbe + 100*time.Millisecond)
	k.checks().ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(ctx, "POST", "/check", nil))
	close(more)
	if body, err := io.ReadAll(loading.Body); err != nil || string(body) != "først sidst" {
		t.Errorf("got %q, %v", body, err)
	}
}

func TestANewFileCanBeTakenIntoUseWhilePagesLoad(t *testing.T) {
	names := map[string][]string{"side.dk.": {site}}
	files := []string{newHome(t, names).config, newHome(t, names).config}
	secret := files[0]
	k := newKeeper(keyVault(azure(t, &secret), "wireguard"), "http://side.dk/")
	stop := make(chan struct{})
	var all sync.WaitGroup
	for range 64 {
		all.Go(func() {
			for {
				select {
				case <-stop:
					return
				default:
					if tunnel := k.now.Load(); tunnel != nil {
						ctx, cancel := context.WithTimeout(context.Background(), 5*time.Millisecond)
						tunnel.lookup(ctx, "side.dk")
						cancel()
					}
				}
			}
		})
	}
	for i := range 30 {
		secret = files[i%2]
		k.lock(context.Background())
		if _, reason, err := k.renew(context.Background()); reason != "" || err != nil {
			t.Errorf("%s %v", reason, err)
		}
		k.unlock()
		time.Sleep(30 * time.Millisecond)
	}
	k.close()
	k.close()
	close(stop)
	all.Wait()
}
