package main

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func program(t *testing.T, env ...string) (*exec.Cmd, *bytes.Buffer) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "tunnel")
	if out, err := exec.Command("go", "build", "-o", path, ".").CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	var said bytes.Buffer
	cmd := exec.Command(path)
	cmd.Env, cmd.Stdout, cmd.Stderr = env, &said, &said
	return cmd, &said
}

func TestTheProgramServesTheBrowserAndLogsNoAddresses(t *testing.T) {
	t.Parallel()
	home := newHome(t, map[string][]string{"side.dk.": {site}})
	listen := fmt.Sprintf("127.0.0.1:%d", freePort(t))
	cmd, said := program(t, "WIREGUARD_CONFIG="+home.config, "LISTEN="+listen)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	proxy := &url.URL{Scheme: "http", Host: listen}
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxy)}, Timeout: 10 * time.Second}
	for end := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if r, err := client.Get(statusPage); err == nil {
			r.Body.Close()
			break
		} else if time.Now().After(end) {
			t.Fatal(err)
		}
	}

	if status, _ := get(t, client, "http://side.dk/privat"); status != 200 {
		t.Errorf("got %d", status)
	}
	get(t, client, "http://findes-ikke.dk/privat")
	get(t, client, "http://127.0.0.1/privat")

	cmd.Process.Signal(os.Interrupt)
	if err := cmd.Wait(); err != nil {
		t.Errorf("the program did not stop cleanly: %v", err)
	}
	if got := said.String(); got != "ready\n" {
		t.Errorf("the log is %q", got)
	}
}

func TestABadFileIsRefusedWithoutRepeatingIt(t *testing.T) {
	t.Parallel()
	const good = "[Interface]\nPrivateKey = aGVtbWVsaWdoZW1tZWxpZ2hlbW1lbGlnaGVtbWVsaWc=\nAddress = 192.168.30.2/32\n" +
		"[Peer]\nPublicKey = aGVtbWVsaWdoZW1tZWxpZ2hlbW1lbGlnaGVtbWVsaWc=\nEndpoint = 192.0.2.7:51820\n"
	if _, err := ParseConfig(good); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		"", "HEMMELIG", good + good,
		strings.Replace(good, "PrivateKey = a", "PrivateKey = HEMMELIG", 1),
		strings.Replace(good, "PrivateKey", "Private", 1),
		strings.Replace(good, "192.168.30.2/32", "HEMMELIG", 1),
		strings.Replace(good, "192.0.2.7:51820", "HEMMELIG", 1),
		good + "PresharedKey = HEMMELIG\n",
	} {
		_, err := ParseConfig(bad)
		if err == nil {
			t.Errorf("accepted %q", bad)
		} else if strings.Contains(err.Error(), "HEMMELIG") || strings.Contains(err.Error(), "aGVtb") {
			t.Errorf("repeated the file: %v", err)
		}
	}

	cmd, said := program(t, "WIREGUARD_CONFIG=HEMMELIG")
	if cmd.Run() == nil {
		t.Error("started with a bad file")
	}
	if got := said.String(); got == "" || strings.Contains(got, "HEMMELIG") {
		t.Errorf("the log is %q", got)
	}
}

func TestTheProgramStartsWithoutAFileAndTestsOne(t *testing.T) {
	home := newHome(t, map[string][]string{})
	secret := ""
	vault := azure(t, &secret)
	proxy, check := fmt.Sprintf("127.0.0.1:%d", freePort(t)), fmt.Sprintf("127.0.0.1:%d", freePort(t))
	cmd, said := program(t, "VAULT_URL="+vault, "LISTEN="+proxy, "CHECK_LISTEN="+check,
		"IDENTITY_ENDPOINT="+os.Getenv("IDENTITY_ENDPOINT"), "IDENTITY_HEADER="+os.Getenv("IDENTITY_HEADER"))
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	ask := func(file string) string {
		for end := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
			r, err := http.Post("http://"+check+"/check", "", strings.NewReader(file))
			if err == nil {
				defer r.Body.Close()
				body, _ := io.ReadAll(r.Body)
				return string(body)
			}
			if time.Now().After(end) {
				t.Fatal(err)
			}
		}
	}
	if got := ask(""); !strings.Contains(got, `"no_file"`) {
		t.Errorf("without a file: %s", got)
	}
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(&url.URL{Scheme: "http", Host: proxy})}}
	if status, says := get(t, client, statusPage); status != 503 || says != "down" {
		t.Errorf("got %d %s", status, says)
	}
	// The site that tells the address is not in this home network.
	if got := ask(home.config); !strings.Contains(got, `"no_page"`) {
		t.Errorf("with a file: %s", got)
	}
	cmd.Process.Signal(os.Interrupt)
	if err := cmd.Wait(); err != nil {
		t.Errorf("the program did not stop cleanly: %v", err)
	}
	want := "ready\ncheck works=false reason=no_file same_address=false\ncheck works=false reason=no_page same_address=false\n"
	if got := said.String(); got != want {
		t.Errorf("the log is %q", got)
	}
}

func TestTheSecretIsNamedWireguardUnlessAnotherNameIsGiven(t *testing.T) {
	t.Setenv("VAULT_SECRET", "")
	if got := secretName(); got != "wireguard" {
		t.Fatalf("got %q", got)
	}
	t.Setenv("VAULT_SECRET", "wireguard-browser")
	if got := secretName(); got != "wireguard-browser" {
		t.Fatalf("got %q", got)
	}
}
