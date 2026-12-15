package comfyui

import (
	"bufio"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	wsGUID     = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	wsMaxFrame = 1 << 25
)

type ProgressUpdate struct {
	Phase        string
	NodeID       string
	PreviewMime  string
	Step         int
	Total        int
	PreviewBytes []byte
	CachedNodes  []string
	Outputs      []contract.ComfyImageRef
}

// Session holds a pre-opened ComfyUI /ws connection dialed before SubmitPrompt so fast cached runs never drop early frames.
type Session struct {
	mu   sync.Mutex
	conn *wsClientConn
}

// Close closes the underlying WebSocket connection if it has not been consumed by TrackExecutionWithOptions.
func (s *Session) Close() error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	conn := s.conn
	s.conn = nil
	s.mu.Unlock()
	return conn.close()
}

func (s *Session) takeConn() *wsClientConn {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	conn := s.conn
	s.conn = nil
	s.mu.Unlock()
	return conn
}

// OpenSession pre-dials /ws?clientId=<clientID> before SubmitPrompt so execution frames emitted immediately after submission are captured.
func (c *Client) OpenSession(ctx context.Context, baseURL, clientID string) (*Session, error) {
	conn, err := c.dialWS(ctx, baseURL, clientID)
	if err != nil {
		return nil, err
	}
	return &Session{conn: conn}, nil
}

type TrackOptions struct {
	Session            *Session
	SkipDial           bool
	PollInterval       time.Duration
	HistoryPollTimeout time.Duration
}

type ExecutionResult struct {
	PromptID        string
	Outputs         []contract.ComfyImageRef
	CachedNodes     []string
	UsedHistoryPoll bool
}

type wsReadItem struct {
	opcode  byte
	payload []byte
	err     error
}

func spawnWSTask(wg *sync.WaitGroup, fn func()) {
	wg.Add(1)
	time.AfterFunc(0, func() {
		defer wg.Done()
		fn()
	})
}

func (c *Client) historyWithTimeout(ctx context.Context, baseURL, promptID string, reqTimeout time.Duration) (*HistoryRecord, error) {
	reqCtx := ctx
	if reqTimeout > 0 {
		var cancel context.CancelFunc
		reqCtx, cancel = context.WithTimeout(ctx, reqTimeout)
		defer cancel()
	}
	return c.History(reqCtx, baseURL, promptID)
}

func (c *Client) checkIdleHistory(ctx context.Context, baseURL, promptID string, reqTimeout time.Duration, seenOutputs []contract.ComfyImageRef, cachedNodes []string) (ExecutionResult, bool, error) {
	rec, err := c.historyWithTimeout(ctx, baseURL, promptID, reqTimeout)
	if err != nil {
		return ExecutionResult{}, false, err
	}
	if rec == nil {
		return ExecutionResult{}, false, nil
	}
	if rec.NodeError != nil {
		return ExecutionResult{PromptID: promptID, Outputs: mergeOutputs(rec.Outputs, seenOutputs), CachedNodes: cachedNodes}, true, wrapNodeExecutionError(*rec.NodeError)
	}
	if rec.Completed {
		return ExecutionResult{PromptID: promptID, Outputs: mergeOutputs(rec.Outputs, seenOutputs), CachedNodes: cachedNodes}, true, nil
	}
	return ExecutionResult{}, false, nil
}

func (c *Client) processWSFrame(ctx context.Context, baseURL, promptID string, reqTimeout time.Duration, item wsReadItem, seenOutputs *[]contract.ComfyImageRef, cachedNodes *[]string, onProgress func(ProgressUpdate)) (ExecutionResult, bool, error) {
	switch item.opcode {
	case 0x02:
		if len(item.payload) > 0x08 && onProgress != nil && binary.BigEndian.Uint32(item.payload[0:4]) == 1 {
			mime := "image/jpeg"
			if binary.BigEndian.Uint32(item.payload[4:8]) == 2 {
				mime = "image/png"
			}
			onProgress(ProgressUpdate{Phase: "preview", PreviewBytes: append([]byte(nil), item.payload[0x08:]...), PreviewMime: mime})
		}
	case 0x01:
		done, termErr := handleWSJSONFrame(promptID, item.payload, seenOutputs, cachedNodes, onProgress)
		if termErr != nil {
			return ExecutionResult{PromptID: promptID, Outputs: *seenOutputs, CachedNodes: *cachedNodes}, true, termErr
		}
		if done {
			outputs := *seenOutputs
			if rec, hErr := c.historyWithTimeout(ctx, baseURL, promptID, reqTimeout); hErr == nil && rec != nil {
				if rec.NodeError != nil {
					return ExecutionResult{PromptID: promptID, Outputs: mergeOutputs(rec.Outputs, *seenOutputs), CachedNodes: *cachedNodes}, true, wrapNodeExecutionError(*rec.NodeError)
				}
				outputs = mergeOutputs(rec.Outputs, *seenOutputs)
			}
			return ExecutionResult{PromptID: promptID, Outputs: outputs, CachedNodes: *cachedNodes}, true, nil
		}
	}
	return ExecutionResult{}, false, nil
}

func startWSReader(trackCtx context.Context, wsConn *wsClientConn) (<-chan wsReadItem, func()) {
	stopWS := context.AfterFunc(trackCtx, func() { _ = wsConn.close() })
	var readerWG sync.WaitGroup
	var cleanupOnce sync.Once
	msgCh := make(chan wsReadItem, 0x10)
	spawnWSTask(&readerWG, func() {
		defer close(msgCh)
		for {
			opcode, payload, readErr := wsConn.readMessage()
			select {
			case msgCh <- wsReadItem{opcode: opcode, payload: payload, err: readErr}:
			case <-trackCtx.Done():
				return
			}
			if readErr != nil {
				return
			}
		}
	})
	cleanup := func() {
		cleanupOnce.Do(func() {
			stopWS()
			_ = wsConn.close()
			readerWG.Wait()
		})
	}
	return msgCh, cleanup
}

func (c *Client) TrackExecution(ctx context.Context, baseURL, clientID, promptID string, pollInterval time.Duration, onProgress func(ProgressUpdate)) (ExecutionResult, error) {
	return c.TrackExecutionWithOptions(ctx, baseURL, clientID, promptID, TrackOptions{PollInterval: pollInterval}, onProgress)
}

func (c *Client) TrackExecutionWithOptions(ctx context.Context, baseURL, clientID, promptID string, opts TrackOptions, onProgress func(ProgressUpdate)) (ExecutionResult, error) {
	cleanID := strings.TrimSpace(promptID)
	if cleanID == "" {
		return ExecutionResult{}, diag.NewFault(contract.ErrValidation, "promptId is required to track execution", nil)
	}
	pollInterval := opts.PollInterval
	if pollInterval <= 0 {
		pollInterval = time.Second / 0x04
	}
	wsConn := opts.Session.takeConn()
	if wsConn == nil && !opts.SkipDial {
		var err error
		wsConn, err = c.dialWS(ctx, baseURL, clientID)
		if err != nil && ctx.Err() != nil {
			return ExecutionResult{}, ctx.Err()
		}
	}
	if wsConn == nil {
		if ctx.Err() != nil {
			return ExecutionResult{}, ctx.Err()
		}
		return c.pollHistoryUntilDone(ctx, baseURL, cleanID, pollInterval, opts.HistoryPollTimeout, nil, nil, onProgress)
	}

	trackCtx, cancelTrack := context.WithCancel(ctx)
	msgCh, stopReader := startWSReader(trackCtx, wsConn)
	cleanupWS := func() {
		cancelTrack()
		stopReader()
	}
	defer cleanupWS()

	idleInterval := max(pollInterval, 2*time.Second)
	idleTimer := time.NewTimer(idleInterval)
	defer idleTimer.Stop()
	resetIdleTimer := func() {
		if !idleTimer.Stop() {
			select {
			case <-idleTimer.C:
			default:
			}
		}
		idleTimer.Reset(idleInterval)
	}

	var seenOutputs []contract.ComfyImageRef
	var cachedNodes []string
	for {
		select {
		case <-ctx.Done():
			return ExecutionResult{PromptID: cleanID, Outputs: seenOutputs, CachedNodes: cachedNodes}, ctx.Err()
		case <-idleTimer.C:
			if res, finished, err := c.checkIdleHistory(ctx, baseURL, cleanID, opts.HistoryPollTimeout, seenOutputs, cachedNodes); finished {
				return res, err
			}
			idleTimer.Reset(idleInterval)
		case item, ok := <-msgCh:
			resetIdleTimer()
			if !ok || item.err != nil {
				if ctx.Err() != nil {
					return ExecutionResult{PromptID: cleanID, Outputs: seenOutputs, CachedNodes: cachedNodes}, ctx.Err()
				}
				cleanupWS()
				return c.pollHistoryUntilDone(ctx, baseURL, cleanID, pollInterval, opts.HistoryPollTimeout, seenOutputs, cachedNodes, onProgress)
			}
			if res, finished, err := c.processWSFrame(ctx, baseURL, cleanID, opts.HistoryPollTimeout, item, &seenOutputs, &cachedNodes, onProgress); finished {
				return res, err
			}
		}
	}
}

type wsFrameEnvelope struct {
	Type string         `json:"type"`
	Data map[string]any `json:"data"`
}

func decodeWSFrame(payload []byte) (wsFrameEnvelope, bool) {
	var env wsFrameEnvelope
	if err := json.Unmarshal(payload, &env); err != nil {
		return wsFrameEnvelope{}, false
	}
	return env, true
}

func handleWSJSONFrame(targetPromptID string, payload []byte, seenOutputs *[]contract.ComfyImageRef, cachedNodes *[]string, onProgress func(ProgressUpdate)) (bool, error) {
	env, ok := decodeWSFrame(payload)
	if !ok {
		return false, nil
	}
	if msgID := strings.TrimSpace(asString(env.Data["prompt_id"])); msgID != "" && msgID != targetPromptID {
		return false, nil
	}
	switch env.Type {
	case "executing":
		nodeRaw, hasNode := env.Data["node"]
		nodeID := strings.TrimSpace(asString(nodeRaw))
		if !hasNode || nodeRaw == nil || nodeID == "" {
			return true, nil
		}
		if onProgress != nil {
			onProgress(ProgressUpdate{Phase: "executing", NodeID: nodeID})
		}
	case "progress":
		if onProgress != nil {
			onProgress(ProgressUpdate{Phase: "sampling", NodeID: asString(env.Data["node"]), Step: int(asInt64(env.Data["value"])), Total: int(asInt64(env.Data["max"]))})
		}
	case "executed":
		nodeID := asString(env.Data["node"])
		var nodeOutputs []contract.ComfyImageRef
		if outObj, ok := env.Data["output"].(map[string]any); ok {
			nodeOutputs = extractNodeImages(nodeID, outObj)
			*seenOutputs = mergeOutputs(*seenOutputs, nodeOutputs)
		}
		if onProgress != nil {
			onProgress(ProgressUpdate{Phase: "executed", NodeID: nodeID, Outputs: nodeOutputs})
		}
	case "execution_cached":
		var batch []string
		if rawNodes, ok := env.Data["nodes"].([]any); ok {
			for _, item := range rawNodes {
				if s := asString(item); s != "" {
					batch = append(batch, s)
					if !slices.Contains(*cachedNodes, s) {
						*cachedNodes = append(*cachedNodes, s)
					}
				}
			}
		}
		if onProgress != nil {
			onProgress(ProgressUpdate{Phase: "cached", CachedNodes: batch})
		}
	case "execution_error":
		return false, wrapNodeExecutionError(parseExecutionErrorData(targetPromptID, env.Data))
	}
	return false, nil
}

func (c *Client) pollHistoryUntilDone(ctx context.Context, baseURL, promptID string, pollInterval, reqTimeout time.Duration, priorOutputs []contract.ComfyImageRef, cachedNodes []string, onProgress func(ProgressUpdate)) (ExecutionResult, error) {
	if onProgress != nil {
		onProgress(ProgressUpdate{Phase: "polling"})
	}
	partial := func() ExecutionResult {
		return ExecutionResult{PromptID: promptID, Outputs: priorOutputs, CachedNodes: cachedNodes, UsedHistoryPoll: true}
	}
	var (
		lastErr         error
		errSince        time.Time
		consecutiveErrs int
	)
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()
	for {
		if err := ctx.Err(); err != nil {
			return partial(), err
		}
		callStart := time.Now()
		rec, err := c.historyWithTimeout(ctx, baseURL, promptID, reqTimeout)
		if err == nil {
			consecutiveErrs = 0
			errSince = time.Time{}
			if rec != nil {
				if rec.NodeError != nil {
					return ExecutionResult{PromptID: promptID, Outputs: mergeOutputs(rec.Outputs, priorOutputs), CachedNodes: cachedNodes, UsedHistoryPoll: true}, wrapNodeExecutionError(*rec.NodeError)
				}
				if rec.Completed {
					return ExecutionResult{PromptID: promptID, Outputs: mergeOutputs(rec.Outputs, priorOutputs), CachedNodes: cachedNodes, UsedHistoryPoll: true}, nil
				}
			}
		} else {
			if ctx.Err() != nil {
				return partial(), ctx.Err()
			}
			lastErr = err
			if consecutiveErrs == 0 {
				errSince = callStart
			}
			consecutiveErrs++
			if reqTimeout > 0 && consecutiveErrs >= 2 && !time.Now().Before(errSince.Add(reqTimeout)) {
				return partial(), diag.Wrap(lastErr, contract.ErrUpstream, "comfyui history polling timed out after websocket disconnect", map[string]any{"promptId": promptID})
			}
		}
		select {
		case <-ctx.Done():
			return partial(), ctx.Err()
		case <-ticker.C:
		}
	}
}

func mergeOutputs(primary, secondary []contract.ComfyImageRef) []contract.ComfyImageRef {
	out := []contract.ComfyImageRef{}
	for _, item := range append(append([]contract.ComfyImageRef{}, primary...), secondary...) {
		if !slices.Contains(out, item) {
			out = append(out, item)
		}
	}
	return out
}

type wsClientConn struct {
	conn net.Conn
	br   *bufio.Reader
}

func (c *Client) dialWS(ctx context.Context, baseURL, clientID string) (*wsClientConn, error) {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "ws" && u.Scheme != "wss") || u.Host == "" {
		return nil, diag.NewFault(contract.ErrValidation, "invalid comfyui baseUrl for websocket", map[string]any{"baseUrl": baseURL})
	}
	useTLS := u.Scheme == "https" || u.Scheme == "wss"
	hostPort := u.Host
	if !strings.Contains(hostPort, ":") {
		if useTLS {
			hostPort += ":443"
		} else {
			hostPort += ":80"
		}
	}
	conn, err := (&net.Dialer{Timeout: c.dialTimeout}).DialContext(ctx, "tcp", hostPort)
	if err != nil {
		return nil, err
	}
	if useTLS {
		tlsConn := tls.Client(conn, &tls.Config{ServerName: u.Hostname(), MinVersion: tls.VersionTLS12})
		if err := tlsConn.HandshakeContext(ctx); err != nil {
			_ = conn.Close()
			return nil, err
		}
		conn = tlsConn
	}
	var keyBytes [0x10]byte
	_, _ = rand.Read(keyBytes[:])
	secKey := base64.StdEncoding.EncodeToString(keyBytes[:])
	wsPath := strings.TrimRight(u.Path, "/") + "/ws"
	if strings.TrimSpace(clientID) != "" {
		wsPath += "?" + url.Values{"clientId": {strings.TrimSpace(clientID)}}.Encode()
	}
	_ = conn.SetDeadline(time.Now().Add(c.dialTimeout))
	handshakeReq := "GET " + wsPath + " HTTP/1.1\r\n" +
		"Host: " + u.Host + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: " + secKey + "\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := io.WriteString(conn, handshakeReq); err != nil {
		_ = conn.Close()
		return nil, err
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	_ = resp.Body.Close()
	_ = conn.SetDeadline(time.Time{})
	h := sha1.New()
	_, _ = io.WriteString(h, secKey+wsGUID)
	expectedAccept := base64.StdEncoding.EncodeToString(h.Sum(nil))
	if resp.StatusCode != http.StatusSwitchingProtocols || !strings.EqualFold(strings.TrimSpace(resp.Header.Get("Sec-WebSocket-Accept")), expectedAccept) {
		_ = conn.Close()
		return nil, diag.NewFault(contract.ErrUpstream, "websocket upgrade rejected", map[string]any{"status": resp.StatusCode})
	}
	return &wsClientConn{conn: conn, br: br}, nil
}

func (w *wsClientConn) readMessage() (byte, []byte, error) {
	var msgOpcode byte
	var msgBuf []byte
	assembling := false
	_ = w.conn.SetReadDeadline(time.Time{})
	for {
		var hdr [0x02]byte
		if _, err := io.ReadFull(w.br, hdr[:]); err != nil {
			return 0, nil, err
		}
		fin := (hdr[0] & 0x80) != 0
		opcode := hdr[0] & 0x0f
		masked := (hdr[1] & 0x80) != 0
		payloadLen := int64(hdr[1] & 0x7f)
		switch payloadLen {
		case 0x7e:
			var ext [0x02]byte
			if _, err := io.ReadFull(w.br, ext[:]); err != nil {
				return 0, nil, err
			}
			payloadLen = int64(binary.BigEndian.Uint16(ext[:]))
		case 0x7f:
			var ext [0x08]byte
			if _, err := io.ReadFull(w.br, ext[:]); err != nil {
				return 0, nil, err
			}
			if u := binary.BigEndian.Uint64(ext[:]); u <= wsMaxFrame {
				payloadLen = int64(u)
			} else {
				return 0, nil, diag.NewFault(contract.ErrUpstream, "websocket frame exceeds maximum size", nil)
			}
		}
		if payloadLen > wsMaxFrame {
			return 0, nil, diag.NewFault(contract.ErrUpstream, "websocket frame exceeds maximum size", nil)
		}
		var maskKey [0x04]byte
		if masked {
			if _, err := io.ReadFull(w.br, maskKey[:]); err != nil {
				return 0, nil, err
			}
		}
		frameData := make([]byte, payloadLen)
		if payloadLen > 0 {
			if _, err := io.ReadFull(w.br, frameData); err != nil {
				return 0, nil, err
			}
			for i := range frameData {
				if masked {
					frameData[i] ^= maskKey[i%0x04]
				}
			}
		}
		switch opcode {
		case 0x08:
			_ = w.writeControlFrame(0x08, nil)
			return 0, nil, io.EOF
		case 0x09:
			_ = w.writeControlFrame(0x0a, frameData)
		case 0x0a:
		case 0x01, 0x02:
			msgOpcode = opcode
			msgBuf = frameData
			if fin {
				return msgOpcode, msgBuf, nil
			}
			assembling = true
		case 0x00:
			if !assembling {
				continue
			}
			if int64(len(msgBuf))+int64(len(frameData)) > wsMaxFrame {
				return 0, nil, diag.NewFault(contract.ErrUpstream, "fragmented websocket message exceeds maximum size", nil)
			}
			msgBuf = append(msgBuf, frameData...)
			if fin {
				return msgOpcode, msgBuf, nil
			}
		}
	}
}

func (w *wsClientConn) writeControlFrame(opcode byte, payload []byte) error {
	if len(payload) > 0x7d {
		payload = payload[:0x7d]
	}
	var maskKey [0x04]byte
	_, _ = rand.Read(maskKey[:])
	frame := make([]byte, 0x06+len(payload))
	frame[0] = 0x80 | (opcode & 0x0f)
	frame[1] = 0x80 | byte(len(payload))
	copy(frame[0x02:0x06], maskKey[:])
	for i, b := range payload {
		frame[0x06+i] = b ^ maskKey[i%0x04]
	}
	_ = w.conn.SetWriteDeadline(time.Now().Add(time.Second))
	_, err := w.conn.Write(frame)
	return err
}

func (w *wsClientConn) close() error {
	if w == nil || w.conn == nil {
		return nil
	}
	return w.conn.Close()
}
