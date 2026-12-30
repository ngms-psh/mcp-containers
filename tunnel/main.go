// Command tunnel is an HTTP proxy that sends everything through a home network over WireGuard.
//
// It runs as a sidecar beside a browser. The browser only knows the address of the proxy, and only
// this container gets the key.
package main

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	gvisor "gvisor.dev/gvisor/pkg/log"
)

func main() {
	// What the libraries log can name the sites that are visited.
	log.SetOutput(io.Discard)
	gvisor.SetTarget(gvisor.GoogleEmitter{Writer: &gvisor.Writer{Next: io.Discard}})
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "stopped:", err)
		os.Exit(1)
	}
}

// secretName is the secret with the file. Several apps can then share one key vault.
func secretName() string {
	return cmp.Or(os.Getenv("VAULT_SECRET"), "wireguard")
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	// Only the containers in the same app can reach 127.0.0.1.
	listen := cmp.Or(os.Getenv("LISTEN"), "127.0.0.1:3128")
	if vault := os.Getenv("VAULT_URL"); vault != "" {
		k := newKeeper(keyVault(vault, secretName()), addressPage)
		defer k.close()
		go k.start(ctx) // the first page does not wait for it
		return serve(ctx, map[string]http.Handler{
			listen: k, cmp.Or(os.Getenv("CHECK_LISTEN"), "127.0.0.1:8081"): k.checks()})
	}
	config, err := ParseConfig(os.Getenv("WIREGUARD_CONFIG"))
	if err != nil {
		return fmt.Errorf("WIREGUARD_CONFIG: %w", err)
	}
	opening, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	tunnel, err := Open(opening, config)
	if err != nil {
		return err
	}
	defer tunnel.Close()

	return serve(ctx, map[string]http.Handler{listen: tunnel})
}

func serve(ctx context.Context, handlers map[string]http.Handler) error {
	failed := make(chan error, len(handlers))
	for listen, handler := range handlers {
		port, err := net.Listen("tcp", listen)
		if err != nil {
			return err
		}
		server := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
		defer server.Close()
		go func() { failed <- server.Serve(port) }()
	}
	fmt.Println("ready")
	select {
	case <-ctx.Done():
		return nil
	case err := <-failed:
		return errors.Join(errors.New("the server stopped"), err)
	}
}
