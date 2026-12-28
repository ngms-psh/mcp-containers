package main

import (
	"net"
	"sync"
	"time"
)

// watch closes the open connections when the home network has gone down. Otherwise a browser waits
// for a long time on a connection it has used before.
type watch struct {
	probe func() bool // whether the home network is up
	quiet time.Duration

	mu      sync.Mutex
	open    map[*watched]bool
	waiting time.Time // when something was sent that nothing has answered yet
}

type watched struct {
	net.Conn
	by *watch
}

func (w *watch) add(c net.Conn) net.Conn {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.open == nil {
		w.open = map[*watched]bool{}
	}
	out := &watched{c, w}
	w.open[out] = true
	return out
}

// run looks once a second until stopped.
func (w *watch) run(stopped <-chan struct{}) {
	for tick := time.NewTicker(time.Second); ; {
		select {
		case <-stopped:
			tick.Stop()
			return
		case <-tick.C:
		}
		w.mu.Lock()
		silent := !w.waiting.IsZero() && time.Since(w.waiting) > w.quiet
		w.mu.Unlock()
		if !silent {
			continue
		}
		up := w.probe()
		w.mu.Lock()
		w.waiting = time.Time{}
		var dead []*watched
		for c := range w.open {
			if !up {
				dead = append(dead, c)
			}
		}
		w.mu.Unlock()
		for _, c := range dead {
			c.Close()
		}
	}
}

func (c *watched) Write(p []byte) (int, error) {
	c.by.mu.Lock()
	if c.by.waiting.IsZero() {
		c.by.waiting = time.Now()
	}
	c.by.mu.Unlock()
	return c.Conn.Write(p)
}

func (c *watched) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if n > 0 {
		c.by.mu.Lock()
		c.by.waiting = time.Time{}
		c.by.mu.Unlock()
	}
	return n, err
}

func (c *watched) CloseWrite() error {
	if half, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return half.CloseWrite()
	}
	return nil
}

func (c *watched) Close() error {
	c.by.mu.Lock()
	delete(c.by.open, c)
	c.by.mu.Unlock()
	return c.Conn.Close()
}
