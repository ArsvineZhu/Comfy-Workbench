package external

import (
	"fmt"
	"io"
	"net"
	"os"
	"slices"
	"sync"
	"time"
)

func ListenLoopback(port int) (net.Listener, int, error) {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return nil, 0, err
	}
	tcpAddr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		_ = ln.Close()
		return nil, 0, fmt.Errorf("unexpected listener addr %T", ln.Addr())
	}
	return ln, tcpAddr.Port, nil
}

type stdioAddr string

func (a stdioAddr) Network() string { return "stdio" }

func (a stdioAddr) String() string { return string(a) }

type readDeadliner interface{ SetReadDeadline(time.Time) error }

type writeDeadliner interface{ SetWriteDeadline(time.Time) error }

type stdioConn struct {
	r                           io.ReadCloser
	w                           io.WriteCloser
	onClose                     func() error
	mu                          sync.Mutex
	readDeadline, writeDeadline time.Time
	closeOnce                   sync.Once
	closeErr                    error
}

func NewStdioConn(r io.ReadCloser, w io.WriteCloser, onClose func() error) net.Conn {
	return &stdioConn{r: r, w: w, onClose: onClose}
}

func awaitDeadline[T any](dl time.Time, fn func() T) (T, bool) {
	var zero T
	rem := time.Until(dl)
	if rem <= 0 {
		return zero, false
	}
	ch := make(chan T, 1)
	go func() { ch <- fn() }()
	timer := time.NewTimer(rem)
	defer timer.Stop()
	select {
	case out := <-ch:
		return out, true
	case <-timer.C:
		return zero, false
	}
}

func (c *stdioConn) Read(b []byte) (int, error) {
	c.mu.Lock()
	dl := c.readDeadline
	c.mu.Unlock()
	if dl.IsZero() {
		return c.r.Read(b)
	}
	if rd, ok := c.r.(readDeadliner); ok {
		_ = rd.SetReadDeadline(dl)
		return c.r.Read(b)
	}
	type res struct {
		buf []byte
		err error
	}
	sz := len(b)
	out, ok := awaitDeadline(dl, func() res {
		tmp := make([]byte, sz)
		n, err := c.r.Read(tmp)
		return res{buf: tmp[:n], err: err}
	})
	if !ok {
		return 0, os.ErrDeadlineExceeded
	}
	return copy(b, out.buf), out.err
}

func (c *stdioConn) Write(b []byte) (int, error) {
	c.mu.Lock()
	dl := c.writeDeadline
	c.mu.Unlock()
	if dl.IsZero() {
		return c.w.Write(b)
	}
	if wd, ok := c.w.(writeDeadliner); ok {
		_ = wd.SetWriteDeadline(dl)
		return c.w.Write(b)
	}
	type res struct {
		n   int
		err error
	}
	owned := slices.Clone(b)
	out, ok := awaitDeadline(dl, func() res {
		n, err := c.w.Write(owned)
		return res{n: n, err: err}
	})
	if !ok {
		return 0, os.ErrDeadlineExceeded
	}
	return out.n, out.err
}

func (c *stdioConn) Close() error {
	c.closeOnce.Do(func() {
		if c.w != nil {
			if err := c.w.Close(); err != nil && c.closeErr == nil {
				c.closeErr = err
			}
		}
		if c.r != nil {
			if err := c.r.Close(); err != nil && c.closeErr == nil {
				c.closeErr = err
			}
		}
		if c.onClose != nil {
			if err := c.onClose(); err != nil && c.closeErr == nil {
				c.closeErr = err
			}
		}
	})
	return c.closeErr
}

func (c *stdioConn) LocalAddr() net.Addr { return stdioAddr("stdio:local") }

func (c *stdioConn) RemoteAddr() net.Addr { return stdioAddr("stdio:remote") }

func (c *stdioConn) SetDeadline(t time.Time) error {
	_ = c.SetReadDeadline(t)
	return c.SetWriteDeadline(t)
}

func (c *stdioConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	c.readDeadline = t
	c.mu.Unlock()
	if rd, ok := c.r.(readDeadliner); ok {
		_ = rd.SetReadDeadline(t)
	}
	return nil
}

func (c *stdioConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	c.writeDeadline = t
	c.mu.Unlock()
	if wd, ok := c.w.(writeDeadliner); ok {
		_ = wd.SetWriteDeadline(t)
	}
	return nil
}
