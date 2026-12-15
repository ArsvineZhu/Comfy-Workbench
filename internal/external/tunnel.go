package external

import (
	"fmt"
	"io"
	"net"
	"os"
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
	readTimer, writeTimer       *time.Timer
	reading, writing            bool
	readTimedOut, writeTimedOut bool
	closeOnce                   sync.Once
	closeErr                    error
}

func NewStdioConn(r io.ReadCloser, w io.WriteCloser, onClose func() error) net.Conn {
	return &stdioConn{r: r, w: w, onClose: onClose}
}

func (c *stdioConn) armReadTimerLocked(dl time.Time) {
	if c.readTimer != nil {
		c.readTimer.Stop()
		c.readTimer = nil
	}
	if dl.IsZero() || !c.reading {
		return
	}
	rem := time.Until(dl)
	if rem <= 0 {
		c.readTimedOut = true
		go func() { _ = c.Close() }()
		return
	}
	c.readTimer = time.AfterFunc(rem, func() {
		c.mu.Lock()
		if !c.reading || c.readDeadline.IsZero() || time.Now().Before(c.readDeadline) {
			c.mu.Unlock()
			return
		}
		c.readTimedOut = true
		c.mu.Unlock()
		_ = c.Close()
	})
}

func (c *stdioConn) armWriteTimerLocked(dl time.Time) {
	if c.writeTimer != nil {
		c.writeTimer.Stop()
		c.writeTimer = nil
	}
	if dl.IsZero() || !c.writing {
		return
	}
	rem := time.Until(dl)
	if rem <= 0 {
		c.writeTimedOut = true
		go func() { _ = c.Close() }()
		return
	}
	c.writeTimer = time.AfterFunc(rem, func() {
		c.mu.Lock()
		if !c.writing || c.writeDeadline.IsZero() || time.Now().Before(c.writeDeadline) {
			c.mu.Unlock()
			return
		}
		c.writeTimedOut = true
		c.mu.Unlock()
		_ = c.Close()
	})
}

func (c *stdioConn) Read(b []byte) (int, error) {
	c.mu.Lock()
	dl := c.readDeadline
	c.mu.Unlock()

	if rd, ok := c.r.(readDeadliner); ok {
		if err := rd.SetReadDeadline(dl); err == nil {
			return c.r.Read(b)
		}
	}

	c.mu.Lock()
	dl = c.readDeadline
	if !dl.IsZero() && !time.Now().Before(dl) {
		c.readTimedOut = true
		c.mu.Unlock()
		_ = c.Close()
		return 0, os.ErrDeadlineExceeded
	}
	c.reading = true
	c.readTimedOut = false
	c.armReadTimerLocked(dl)
	c.mu.Unlock()

	n, err := c.r.Read(b)

	c.mu.Lock()
	c.reading = false
	if c.readTimer != nil {
		c.readTimer.Stop()
		c.readTimer = nil
	}
	timedOut := c.readTimedOut
	c.mu.Unlock()

	if err != nil && timedOut {
		return n, os.ErrDeadlineExceeded
	}
	return n, err
}

func (c *stdioConn) Write(b []byte) (int, error) {
	c.mu.Lock()
	dl := c.writeDeadline
	c.mu.Unlock()

	if wd, ok := c.w.(writeDeadliner); ok {
		if err := wd.SetWriteDeadline(dl); err == nil {
			return c.w.Write(b)
		}
	}

	c.mu.Lock()
	dl = c.writeDeadline
	if !dl.IsZero() && !time.Now().Before(dl) {
		c.writeTimedOut = true
		c.mu.Unlock()
		_ = c.Close()
		return 0, os.ErrDeadlineExceeded
	}
	c.writing = true
	c.writeTimedOut = false
	c.armWriteTimerLocked(dl)
	c.mu.Unlock()

	n, err := c.w.Write(b)

	c.mu.Lock()
	c.writing = false
	if c.writeTimer != nil {
		c.writeTimer.Stop()
		c.writeTimer = nil
	}
	timedOut := c.writeTimedOut
	c.mu.Unlock()

	if err != nil && timedOut {
		return n, os.ErrDeadlineExceeded
	}
	return n, err
}

func (c *stdioConn) Close() error {
	c.closeOnce.Do(func() {
		c.mu.Lock()
		if c.readTimer != nil {
			c.readTimer.Stop()
			c.readTimer = nil
		}
		if c.writeTimer != nil {
			c.writeTimer.Stop()
			c.writeTimer = nil
		}
		c.mu.Unlock()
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
	if rd, ok := c.r.(readDeadliner); ok {
		if err := rd.SetReadDeadline(t); err == nil {
			c.mu.Lock()
			c.readDeadline = t
			if c.readTimer != nil {
				c.readTimer.Stop()
				c.readTimer = nil
			}
			c.mu.Unlock()
			return nil
		}
	}
	c.mu.Lock()
	c.readDeadline = t
	c.armReadTimerLocked(t)
	c.mu.Unlock()
	return nil
}

func (c *stdioConn) SetWriteDeadline(t time.Time) error {
	if wd, ok := c.w.(writeDeadliner); ok {
		if err := wd.SetWriteDeadline(t); err == nil {
			c.mu.Lock()
			c.writeDeadline = t
			if c.writeTimer != nil {
				c.writeTimer.Stop()
				c.writeTimer = nil
			}
			c.mu.Unlock()
			return nil
		}
	}
	c.mu.Lock()
	c.writeDeadline = t
	c.armWriteTimerLocked(t)
	c.mu.Unlock()
	return nil
}
