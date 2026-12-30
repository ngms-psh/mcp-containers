// Command tunnel is an HTTP proxy that sends everything through a home network over WireGuard.
//
// It runs as a sidecar beside a browser. The browser only knows the address of the proxy, and only
// this container gets the key.
package main

import (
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

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if vault := os.Getenv("CHECK_VAULT_URL"); vault != "" {
		return serve(ctx, ":8080", &checker{read: keyVault(vault, "wireguard"), page: addressPage})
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

	// Only the containers in the same app can reach 127.0.0.1.
	listen := os.Getenv("LISTEN")
	if listen == "" {
		listen = "127.0.0.1:3128"
	}
	return serve(ctx, listen, tunnel)
}

func serve(ctx context.Context, listen string, handler http.Handler) error {
	port, err := net.Listen("tcp", listen)
	if err != nil {
		return err
	}
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	failed := make(chan error, 1)
	go func() { failed <- server.Serve(port) }()
	fmt.Println("ready")
	select {
	case <-ctx.Done():
		return server.Close()
	case err := <-failed:
		return errors.Join(errors.New("the server stopped"), err)
	}
}
