package host

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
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
	return frame, json.Unmarshal(buf, &frame)
}

type pipeSession struct {
	host                *Host
	conn                net.Conn
	writeMu, inFlightMu sync.Mutex
	inFlight            map[string]context.CancelFunc
	wg                  sync.WaitGroup
}

func (s *pipeSession) send(f contract.PipeFrame) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return WriteFrame(s.conn, f)
}

func (s *pipeSession) sendErr(ctx context.Context, id string, err error) {
	proj := diag.Project(ctx, err)
	_ = s.send(contract.PipeFrame{Type: contract.FrameError, ID: id, TraceID: proj.TraceID, Error: &proj})
}

func (s *pipeSession) spawnOp(baseCtx context.Context, id string, fn func(ctx context.Context)) {
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		ctx, cancel := context.WithCancel(baseCtx)
		if id != "" {
			s.inFlightMu.Lock()
			if prev, ok := s.inFlight[id]; ok {
				prev()
			}
			s.inFlight[id] = cancel
			s.inFlightMu.Unlock()
		}
		defer func() {
			cancel()
			if id != "" {
				s.inFlightMu.Lock()
				delete(s.inFlight, id)
				s.inFlightMu.Unlock()
			}
		}()
		fn(ctx)
	}()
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
			if h.serveCtx.Err() != nil || errors.Is(err, net.ErrClosed) {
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
	sess := &pipeSession{host: h, conn: conn, inFlight: map[string]context.CancelFunc{}}
	connCtx, connCancel := context.WithCancel(h.serveCtx)
	stopClose := context.AfterFunc(h.serveCtx, func() { _ = conn.Close() })
	defer func() {
		stopClose()
		connCancel()
		sess.cancelAll()
		sess.wg.Wait()
		_ = conn.Close()
	}()
	caller := auth.AnonymousCaller()
	welcomed := false
	requireWelcome := func(id, action string) bool {
		if !welcomed {
			proj := contract.APIError{Code: contract.ErrValidation, Message: "hello handshake required before " + action}
			_ = sess.send(contract.PipeFrame{Type: contract.FrameError, ID: id, Error: &proj})
		}
		return welcomed
	}
	for {
		frame, err := ReadFrame(conn)
		if err != nil {
			return
		}
		switch frame.Type {
		case contract.FrameHello:
			if welcomed {
				proj := contract.APIError{Code: contract.ErrValidation, Message: "duplicate hello handshake"}
				_ = sess.send(contract.PipeFrame{Type: contract.FrameError, ID: frame.ID, Error: &proj})
				return
			}
			hctx := diag.WithTrace(connCtx, diag.NewTrace())
			if frame.Token != "" {
				authed, err := h.rt.Auth.AuthenticateToken(hctx, frame.Token)
				if err != nil {
					h.rt.Stream.LogFailure(hctx, "pipe.hello", err)
					sess.sendErr(hctx, frame.ID, err)
					return
				}
				caller = authed
			}
			welcomed = true
			cv := caller.View()
			if sess.send(contract.PipeFrame{Type: contract.FrameWelcome, ID: frame.ID, Build: contract.Build, Caller: &cv}) != nil {
				return
			}
		case contract.FrameCancel:
			sess.cancelOp(frame.ID)
		case contract.FrameCall:
			if !requireWelcome(frame.ID, "call") {
				return
			}
			curCaller, f := caller, frame
			sess.spawnOp(connCtx, f.ID, func(opCtx context.Context) {
				tr := diag.NewTrace()
				if f.TraceID != "" {
					tr.ID = f.TraceID
				}
				opCtx = diag.WithTrace(opCtx, tr)
				out, err := h.rt.Catalog.Dispatch(opCtx, curCaller, "cli", f.Op, f.Input)
				if err != nil {
					sess.sendErr(opCtx, f.ID, err)
					return
				}
				_ = sess.send(contract.PipeFrame{Type: contract.FrameResult, ID: f.ID, TraceID: tr.ID, Output: out})
			})
		case contract.FrameSubscribe:
			if !requireWelcome(frame.ID, "subscribe") {
				return
			}
			curCaller, f := caller, frame
			sess.spawnOp(connCtx, f.ID, func(subCtx context.Context) {
				evCh, err := h.rt.Catalog.Subscribe(subCtx, curCaller, "cli", f.FromSeq)
				if err != nil {
					sess.sendErr(subCtx, f.ID, err)
					return
				}
				for {
					select {
					case <-subCtx.Done():
						_ = sess.send(contract.PipeFrame{Type: contract.FrameResult, ID: f.ID, EOF: true})
						return
					case ev, ok := <-evCh:
						if !ok {
							_ = sess.send(contract.PipeFrame{Type: contract.FrameResult, ID: f.ID, EOF: true})
							return
						}
						evCopy := ev
						if sess.send(contract.PipeFrame{Type: contract.FrameEvent, ID: f.ID, Event: &evCopy}) != nil {
							return
						}
					}
				}
			})
		case contract.FrameReadMedia:
			if !requireWelcome(frame.ID, "readMedia") {
				return
			}
			curCaller, f := caller, frame
			sess.spawnOp(connCtx, f.ID, func(mCtx context.Context) {
				rc, mimeType, err := h.rt.Catalog.ReadMedia(mCtx, curCaller, "cli", f.Variant, f.SHA256)
				if err != nil {
					sess.sendErr(mCtx, f.ID, err)
					return
				}
				defer func() { _ = rc.Close() }()
				buf := make([]byte, 64*1024)
				for seq := 0; mCtx.Err() == nil; {
					n, rerr := rc.Read(buf)
					if n > 0 {
						if sess.send(contract.PipeFrame{Type: contract.FrameChunk, ID: f.ID, Seq: seq, MimeType: mimeType, DataB64: base64.StdEncoding.EncodeToString(buf[:n])}) != nil {
							return
						}
						seq++
					}
					if errors.Is(rerr, io.EOF) {
						_ = sess.send(contract.PipeFrame{Type: contract.FrameChunk, ID: f.ID, Seq: seq, MimeType: mimeType, EOF: true})
						return
					}
					if rerr != nil {
						sess.sendErr(mCtx, f.ID, rerr)
						return
					}
				}
			})
		default:
		}
	}
}
