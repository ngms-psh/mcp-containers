package main

import (
	"net"
	"sync"
	"time"
)

// When nothing has arrived for a while, the network is asked about, and then again as soon as
// something is sent. Connections that are only open are asked about less often.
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
	sent    time.Time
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

// silent says whether nothing has arrived for a while, also when nothing is open.
func (w *watch) silent() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return time.Since(w.arrived) > quietBeforeProbe
}

func (w *watch) sentSince(t time.Time) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.sent.After(t)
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
	var probed time.Time
	for {
		select {
		case <-stopped:
			return
		case <-tick.C:
		}
		if !w.quiet() || time.Since(probed) < betweenProbes && !w.sentSince(probed) {
			continue
		}
		probed = time.Now()
		// Something can arrive during the probe, and then the network is up after all.
		if up := w.up(); !up && w.quiet() {
			w.closeAll()
		}
	}
}

func (c *watched) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if n > 0 {
		c.by.heard()
	}
	return n, err
}

func (c *watched) Write(p []byte) (int, error) {
	c.by.mu.Lock()
	c.by.sent = time.Now()
	c.by.mu.Unlock()
	return c.Conn.Write(p)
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
