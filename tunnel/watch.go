package main

import (
	"net"
	"sync"
	"time"
)

// Connections are watched once nothing has arrived for a while, and then asked about less often.
const (
	quietBeforeProbe = 3 * time.Second
	betweenProbes    = 10 * time.Second
)

// watch closes the open connections when the home network has gone down. Otherwise a browser waits
// for a long time on a connection it already has.
type watch struct {
	up func() bool

	mu      sync.Mutex
	open    map[*watched]bool
	arrived time.Time // when something last came through the tunnel, or a connection was opened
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
	w.arrived = time.Now()
	return out
}

func (w *watch) remove(c *watched) {
	w.mu.Lock()
	defer w.mu.Unlock()
	delete(w.open, c)
}

func (w *watch) heard() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.arrived = time.Now()
}

// quiet says whether something is open and nothing has arrived since the pause began.
func (w *watch) quiet() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.open) > 0 && time.Since(w.arrived) > quietBeforeProbe
}

func (w *watch) closeAll() {
	w.mu.Lock()
	var all []*watched
	for c := range w.open {
		all = append(all, c)
	}
	w.mu.Unlock()
	for _, c := range all {
		c.Close()
	}
}

func (w *watch) run(stopped <-chan struct{}) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	var next time.Time
	for {
		select {
		case <-stopped:
			return
		case <-tick.C:
		}
		if !w.quiet() || time.Now().Before(next) {
			continue
		}
		// Something can arrive during the probe, and then the network is up after all.
		if up := w.up(); !up && w.quiet() {
			w.closeAll()
		}
		next = time.Now().Add(betweenProbes)
	}
}

func (c *watched) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if n > 0 {
		c.by.heard()
	}
	return n, err
}

func (c *watched) CloseWrite() error { return closeWrite(c.Conn) }

func (c *watched) Close() error {
	c.by.remove(c)
	return c.Conn.Close()
}

func closeWrite(c net.Conn) error {
	if half, ok := c.(interface{ CloseWrite() error }); ok {
		return half.CloseWrite()
	}
	return nil
}
