package host

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

const MaxPipeFrameBytes = 8 * 1024 * 1024

func WriteFrame(w io.Writer, frame contract.PipeFrame) error {
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	if len(payload) > MaxPipeFrameBytes {
		return fmt.Errorf("pipe frame size %d exceeds max %d bytes", len(payload), MaxPipeFrameBytes)
	}
	var hdr [4]byte
	binary.LittleEndian.PutUint32(hdr[:], uint32(len(payload)))
	if _, err := w.Write(hdr[:]); err != nil {
		return err
	}
	_, err = w.Write(payload)
	return err
}

func ReadFrame(r io.Reader) (contract.PipeFrame, error) {
	var hdr [4]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return contract.PipeFrame{}, err
	}
	size := binary.LittleEndian.Uint32(hdr[:])
	if size == 0 || size > MaxPipeFrameBytes {
		return contract.PipeFrame{}, fmt.Errorf("invalid pipe frame length %d", size)
	}
	buf := make([]byte, size)
	if _, err := io.ReadFull(r, buf); err != nil {
		return contract.PipeFrame{}, err
	}
	var frame contract.PipeFrame
	if err := json.Unmarshal(buf, &frame); err != nil {
		return contract.PipeFrame{}, err
	}
	return frame, nil
}

type pipeSession struct {
	host    *Host
	conn    net.Conn
	writeMu sync.Mutex

	inFlightMu sync.Mutex
	inFlight   map[string]context.CancelFunc
	wg         sync.WaitGroup
}

func (s *pipeSession) send(f contract.PipeFrame) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return WriteFrame(s.conn, f)
}

func (s *pipeSession) registerOp(baseCtx context.Context, id string) (context.Context, func()) {
	ctx, cancel := context.WithCancel(baseCtx)
	if id != "" {
		s.inFlightMu.Lock()
		if prev, ok := s.inFlight[id]; ok {
			prev()
		}
		s.inFlight[id] = cancel
		s.inFlightMu.Unlock()
	}
	cleanup := func() {
		cancel()
		if id != "" {
			s.inFlightMu.Lock()
			delete(s.inFlight, id)
			s.inFlightMu.Unlock()
		}
	}
	return ctx, cleanup
}

func (s *pipeSession) cancelOp(id string) {
	s.inFlightMu.Lock()
	cancel, ok := s.inFlight[id]
	s.inFlightMu.Unlock()
	if ok {
		cancel()
	}
}

func (s *pipeSession) cancelAll() {
	s.inFlightMu.Lock()
	cancels := make([]context.CancelFunc, 0, len(s.inFlight))
	for _, fn := range s.inFlight {
		cancels = append(cancels, fn)
	}
	s.inFlightMu.Unlock()
	for _, fn := range cancels {
		fn()
	}
}

func (h *Host) acceptLoop() {
	defer h.serveWG.Done()
	for {
		conn, err := h.pipeLn.Accept()
		if err != nil {
			select {
			case <-h.serveCtx.Done():
				return
			default:
			}
			if errors.Is(err, net.ErrClosed) {
				return
			}
			continue
		}
		h.serveWG.Add(1)
		go func(c net.Conn) {
			defer h.serveWG.Done()
			h.serveConn(c)
		}(conn)
	}
}

func (h *Host) serveConn(conn net.Conn) {
	sess := &pipeSession{
		host:     h,
		conn:     conn,
		inFlight: map[string]context.CancelFunc{},
	}
	connCtx, connCancel := context.WithCancel(h.serveCtx)
	stopClose := context.AfterFunc(h.serveCtx, func() {
		_ = conn.Close()
	})
	defer func() {
		stopClose()
		connCancel()
		sess.cancelAll()
		sess.wg.Wait()
		_ = conn.Close()
	}()

	caller := auth.AnonymousCaller()
	welcomed := false

	for {
		frame, err := ReadFrame(conn)
		if err != nil {
			return
		}

		switch frame.Type {
		case contract.FrameHello:
			tr := diag.NewTrace()
			hctx := diag.WithTrace(connCtx, tr)
			if frame.Token != "" {
				authed, err := h.rt.Auth.AuthenticateToken(hctx, frame.Token)
				if err != nil {
					h.rt.Stream.LogFailure(hctx, "pipe.hello", err)
					proj := diag.Project(hctx, err)
					_ = sess.send(contract.PipeFrame{
						Type:    contract.FrameError,
						ID:      frame.ID,
						TraceID: proj.TraceID,
						Error:   &proj,
					})
					return
				}
				caller = authed
			} else {
				caller = auth.AnonymousCaller()
			}
			welcomed = true
			cv := caller.View()
			if err := sess.send(contract.PipeFrame{
				Type:   contract.FrameWelcome,
				ID:     frame.ID,
				Build:  contract.Build,
				Caller: &cv,
			}); err != nil {
				return
			}

		case contract.FrameCancel:
			sess.cancelOp(frame.ID)

		case contract.FrameCall:
			if !welcomed {
				proj := contract.APIError{Code: contract.ErrValidation, Message: "hello handshake required before call"}
				_ = sess.send(contract.PipeFrame{Type: contract.FrameError, ID: frame.ID, Error: &proj})
				return
			}
			curCaller := caller
			f := frame
			sess.wg.Add(1)
			go func() {
				defer sess.wg.Done()
				opCtx, cleanup := sess.registerOp(connCtx, f.ID)
				defer cleanup()

				tr := diag.NewTrace()
				if f.TraceID != "" {
					tr.ID = f.TraceID
				}
				opCtx = diag.WithTrace(opCtx, tr)

				out, err := h.rt.Catalog.Dispatch(opCtx, curCaller, "cli", f.Op, f.Input)
				if err != nil {
					proj := diag.Project(opCtx, err)
					_ = sess.send(contract.PipeFrame{
						Type:    contract.FrameError,
						ID:      f.ID,
						TraceID: proj.TraceID,
						Error:   &proj,
					})
					return
				}
				_ = sess.send(contract.PipeFrame{
					Type:    contract.FrameResult,
					ID:      f.ID,
					TraceID: tr.ID,
					Output:  out,
				})
			}()

		case contract.FrameSubscribe:
			if !welcomed {
				proj := contract.APIError{Code: contract.ErrValidation, Message: "hello handshake required before subscribe"}
				_ = sess.send(contract.PipeFrame{Type: contract.FrameError, ID: frame.ID, Error: &proj})
				return
			}
			curCaller := caller
			f := frame
			sess.wg.Add(1)
			go func() {
				defer sess.wg.Done()
				subCtx, cleanup := sess.registerOp(connCtx, f.ID)
				defer cleanup()

				evCh, err := h.rt.Catalog.Subscribe(subCtx, curCaller, "cli", f.FromSeq)
				if err != nil {
					proj := diag.Project(subCtx, err)
					_ = sess.send(contract.PipeFrame{
						Type:    contract.FrameError,
						ID:      f.ID,
						TraceID: proj.TraceID,
						Error:   &proj,
					})
					return
				}
				for {
					select {
					case <-subCtx.Done():
						_ = sess.send(contract.PipeFrame{
							Type: contract.FrameResult,
							ID:   f.ID,
							EOF:  true,
						})
						return
					case ev, ok := <-evCh:
						if !ok {
							_ = sess.send(contract.PipeFrame{
								Type: contract.FrameResult,
								ID:   f.ID,
								EOF:  true,
							})
							return
						}
						evCopy := ev
						if err := sess.send(contract.PipeFrame{
							Type:  contract.FrameEvent,
							ID:    f.ID,
							Event: &evCopy,
						}); err != nil {
							return
						}
					}
				}
			}()

		case contract.FrameReadMedia:
			if !welcomed {
				proj := contract.APIError{Code: contract.ErrValidation, Message: "hello handshake required before readMedia"}
				_ = sess.send(contract.PipeFrame{Type: contract.FrameError, ID: frame.ID, Error: &proj})
				return
			}
			curCaller := caller
			f := frame
			sess.wg.Add(1)
			go func() {
				defer sess.wg.Done()
				mCtx, cleanup := sess.registerOp(connCtx, f.ID)
				defer cleanup()

				rc, mimeType, err := h.rt.Catalog.ReadMedia(mCtx, curCaller, "cli", f.Variant, f.SHA256)
				if err != nil {
					proj := diag.Project(mCtx, err)
					_ = sess.send(contract.PipeFrame{
						Type:    contract.FrameError,
						ID:      f.ID,
						TraceID: proj.TraceID,
						Error:   &proj,
					})
					return
				}
				defer func() { _ = rc.Close() }()

				buf := make([]byte, 64*1024)
				seq := 0
				for {
					select {
					case <-mCtx.Done():
						return
					default:
					}
					n, rerr := rc.Read(buf)
					if n > 0 {
						b64 := base64.StdEncoding.EncodeToString(buf[:n])
						if err := sess.send(contract.PipeFrame{
							Type:     contract.FrameChunk,
							ID:       f.ID,
							Seq:      seq,
							MimeType: mimeType,
							DataB64:  b64,
							EOF:      false,
						}); err != nil {
							return
						}
						seq++
					}
					if errors.Is(rerr, io.EOF) {
						_ = sess.send(contract.PipeFrame{
							Type:     contract.FrameChunk,
							ID:       f.ID,
							Seq:      seq,
							MimeType: mimeType,
							EOF:      true,
						})
						return
					}
					if rerr != nil {
						proj := diag.Project(mCtx, rerr)
						_ = sess.send(contract.PipeFrame{
							Type:  contract.FrameError,
							ID:    f.ID,
							Error: &proj,
						})
						return
					}
				}
			}()

		default:
		}
	}
}
