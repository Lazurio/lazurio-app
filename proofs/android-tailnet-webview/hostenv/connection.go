// The connection trial: a page that keeps two WebSockets open and measures them, a page that moves
// a 50 MB file each way, and a loopback API for the script that drives the phone. The pages report
// to this server themselves, so nothing passes between a page and the app.
package main

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

//go:embed connection.html
var connectionPage []byte

//go:embed files.html
var filesPage []byte

const (
	messageInterval = 500 * time.Millisecond
	trialFileSize   = 50 << 20
	sessionCookie   = "proof_session"
)

// trial holds everything the pages and the driving script see of the measured runs.
type trial struct {
	dir     string
	file    []byte
	fileSHA string
	signIns atomic.Int64
	// One report is written at a time.
	reporting sync.Mutex

	mu   sync.Mutex
	runs map[string]*trialRun
}

type trialRun struct {
	Marks    []trialMark          `json:"marks"`
	Requests []trialRequest       `json:"requests"`
	Lanes    map[string]*laneView `json:"lanes"`
	Files    []json.RawMessage    `json:"files"`
}

type trialMark struct {
	Name string `json:"name"`
	At   int64  `json:"at"`
}

type trialRequest struct {
	Path    string `json:"path"`
	At      int64  `json:"at"`
	Remote  string `json:"remote"`
	Session bool   `json:"session"`
}

// laneView is one stream of numbered messages, which goes on counting while nobody is connected.
// Its key is "<page instance>/<lane>".
type laneView struct {
	Generated  int64       `json:"generated"`
	Conns      []*connView `json:"conns"`
	LastClient int64       `json:"lastClientAt"`
	FromClient int64       `json:"fromClient"`

	current *laneConn
}

type connView struct {
	OpenedAt int64  `json:"openedAt"`
	ClosedAt int64  `json:"closedAt,omitempty"`
	Error    string `json:"error,omitempty"`
	Remote   string `json:"remote"`
	First    int64  `json:"first"`
	Last     int64  `json:"last"`
}

type laneConn struct {
	view   *connView
	out    chan []byte
	cancel context.CancelFunc
}

func nowMillis() int64 { return time.Now().UnixMilli() }

func newTrial(outDir string) *trial {
	dir := filepath.Join(outDir, "runs")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		log.Fatal(err)
	}
	// The same bytes in every run, so a run's file can be checked against another's.
	source := rand.NewChaCha8([32]byte([]byte("lazurio phone connection trial 1")))
	file := make([]byte, trialFileSize)
	_, _ = source.Read(file)
	sum := sha256.Sum256(file)
	return &trial{dir: dir, file: file, fileSHA: hex.EncodeToString(sum[:]), runs: map[string]*trialRun{}}
}

var safeName = regexp.MustCompile(`^[A-Za-z0-9._-]{1,80}$`)

// run gives the named run; the caller holds t.mu.
func (t *trial) run(name string) *trialRun {
	current, ok := t.runs[name]
	if !ok {
		current = &trialRun{
			Marks: []trialMark{}, Requests: []trialRequest{}, Files: []json.RawMessage{},
			Lanes: map[string]*laneView{},
		}
		t.runs[name] = current
	}
	return current
}

func query(w http.ResponseWriter, r *http.Request, names ...string) ([]string, bool) {
	values := make([]string, 0, len(names))
	for _, name := range names {
		value := r.URL.Query().Get(name)
		if !safeName.MatchString(value) {
			http.Error(w, "missing "+name, http.StatusBadRequest)
			return nil, false
		}
		values = append(values, value)
	}
	return values, true
}

// routes adds the measured pages to the test Environment.
func (t *trial) routes(mux *http.ServeMux) {
	mux.HandleFunc("/connection", func(w http.ResponseWriter, r *http.Request) {
		t.logRequest(r)
		t.ensureSession(w, r)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(connectionPage)
	})
	mux.HandleFunc("/files", func(w http.ResponseWriter, r *http.Request) {
		t.logRequest(r)
		t.ensureSession(w, r)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(filesPage)
	})
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		_, _ = io.WriteString(w, "ok")
	})
	mux.HandleFunc("/ws", t.serveWebSocket)
	mux.HandleFunc("POST /report", t.saveReport)
	mux.HandleFunc("GET /files/trial.bin", t.serveFile)
	mux.HandleFunc("POST /files/upload", t.receiveFile)
	mux.HandleFunc("POST /files/result", func(w http.ResponseWriter, r *http.Request) {
		values, ok := query(w, r, "run")
		if !ok {
			return
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if err != nil || !json.Valid(body) {
			http.Error(w, "bad result", http.StatusBadRequest)
			return
		}
		log.Printf("files %s: %s", values[0], body)
		t.mu.Lock()
		current := t.run(values[0])
		current.Files = append(current.Files, body)
		t.mu.Unlock()
	})
}

func (t *trial) ensureSession(w http.ResponseWriter, r *http.Request) {
	if _, err := r.Cookie(sessionCookie); err == nil {
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name: sessionCookie, Value: strconv.FormatInt(time.Now().UnixNano(), 36), Path: "/",
		MaxAge: 7 * 24 * 3600, Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode,
	})
}

func (t *trial) logRequest(r *http.Request) {
	name := r.URL.Query().Get("run")
	_, err := r.Cookie(sessionCookie)
	log.Printf("trial request %s run %q from %s session %v", r.URL.Path, name, r.RemoteAddr, err == nil)
	if !safeName.MatchString(name) {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	current := t.run(name)
	current.Requests = append(current.Requests, trialRequest{
		Path: r.URL.Path, At: nowMillis(), Remote: r.RemoteAddr, Session: err == nil,
	})
}

type clientMessage struct {
	Kind   string `json:"k"`
	Number int64  `json:"n"`
	SentAt int64  `json:"t"`
}

func (t *trial) serveWebSocket(w http.ResponseWriter, r *http.Request) {
	values, ok := query(w, r, "run", "page", "lane")
	if !ok {
		return
	}
	socket, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	key := values[1] + "/" + values[2]
	conn := &laneConn{
		view:   &connView{OpenedAt: nowMillis(), Remote: r.RemoteAddr},
		out:    make(chan []byte, 1<<14),
		cancel: cancel,
	}
	t.mu.Lock()
	current := t.run(values[0])
	lane, known := current.Lanes[key]
	if !known {
		lane = &laneView{}
		current.Lanes[key] = lane
		go t.generate(lane)
	}
	// A lane has one live connection: a page that connects again has given the old one up.
	if lane.current != nil {
		lane.current.cancel()
	}
	lane.current = conn
	lane.Conns = append(lane.Conns, conn.view)
	t.mu.Unlock()
	log.Printf("websocket open: run %s lane %s from %s", values[0], key, r.RemoteAddr)

	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case message := <-conn.out:
				if err := socket.Write(ctx, websocket.MessageText, message); err != nil {
					cancel()
					return
				}
			}
		}
	}()
	for {
		_, data, readErr := socket.Read(ctx)
		if readErr != nil {
			err = readErr
			break
		}
		var message clientMessage
		if json.Unmarshal(data, &message) != nil {
			continue
		}
		at := nowMillis()
		t.mu.Lock()
		lane.LastClient = at
		if message.Kind == "m" {
			lane.FromClient++
		}
		t.mu.Unlock()
		conn.send(fmt.Appendf(nil, `{"k":"a","n":%d,"t":%d,"s":%d}`, message.Number, message.SentAt, at))
	}
	cancel()
	_ = socket.CloseNow()
	t.mu.Lock()
	conn.view.ClosedAt = nowMillis()
	conn.view.Error = err.Error()
	if lane.current == conn {
		lane.current = nil
	}
	t.mu.Unlock()
	log.Printf("websocket closed: run %s lane %s: %v", values[0], key, err)
}

// send never blocks: a message that does not fit the queue of a stalled connection is lost, which
// the page then counts.
func (c *laneConn) send(message []byte) {
	select {
	case c.out <- message:
	default:
	}
}

// generate numbers one message every half second for as long as the program runs, so messages of
// a time without a connection are missing and not merely late.
func (t *trial) generate(lane *laneView) {
	ticker := time.NewTicker(messageInterval)
	defer ticker.Stop()
	for range ticker.C {
		t.mu.Lock()
		lane.Generated++
		number, conn := lane.Generated, lane.current
		if conn != nil {
			if conn.view.First == 0 {
				conn.view.First = number
			}
			conn.view.Last = number
			conn.send(fmt.Appendf(nil, `{"k":"s","n":%d,"s":%d}`, number, nowMillis()))
		}
		t.mu.Unlock()
	}
}

func (t *trial) saveReport(w http.ResponseWriter, r *http.Request) {
	values, ok := query(w, r, "run", "page")
	if !ok {
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 16<<20))
	if err != nil || !json.Valid(body) {
		http.Error(w, "bad report", http.StatusBadRequest)
		return
	}
	target := filepath.Join(t.dir, values[0]+"."+values[1]+".page.json")
	t.reporting.Lock()
	defer t.reporting.Unlock()
	if err = os.WriteFile(target+".tmp", body, 0o644); err == nil {
		err = os.Rename(target+".tmp", target)
	}
	if err != nil {
		log.Printf("report: %v", err)
	}
	w.WriteHeader(http.StatusNoContent)
}

// serveFile gives the trial's file only to the page's own session, as an Environment would.
func (t *trial) serveFile(w http.ResponseWriter, r *http.Request) {
	t.logRequest(r)
	if _, err := r.Cookie(sessionCookie); err != nil {
		http.Error(w, "no session", http.StatusForbidden)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.Itoa(len(t.file)))
	if r.URL.Query().Get("attachment") != "" {
		w.Header().Set("Content-Disposition", `attachment; filename="trial.bin"`)
	}
	_, _ = w.Write(t.file)
}

func (t *trial) receiveFile(w http.ResponseWriter, r *http.Request) {
	t.logRequest(r)
	sum := sha256.New()
	started := time.Now()
	n, err := io.Copy(sum, r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"bytes": n, "sha256": hex.EncodeToString(sum.Sum(nil)), "ms": time.Since(started).Milliseconds(),
	})
}

// serveAPI is the driving script's side, on the runner's loopback and outside the tailnet.
func (t *trial) serveAPI(address string) {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /mark", func(w http.ResponseWriter, r *http.Request) {
		values, ok := query(w, r, "run", "name")
		if !ok {
			return
		}
		mark := trialMark{Name: values[1], At: nowMillis()}
		t.mu.Lock()
		current := t.run(values[0])
		current.Marks = append(current.Marks, mark)
		t.mu.Unlock()
		log.Printf("mark %s: %s", values[0], values[1])
		_ = json.NewEncoder(w).Encode(mark)
	})
	mux.HandleFunc("GET /state", func(w http.ResponseWriter, r *http.Request) {
		values, ok := query(w, r, "run")
		if !ok {
			return
		}
		t.mu.Lock()
		defer t.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"now": nowMillis(), "signIns": t.signIns.Load(), "fileSha256": t.fileSHA, "run": t.run(values[0]),
		})
	})
	mux.HandleFunc("GET /stacks", func(w http.ResponseWriter, _ *http.Request) {
		stacks := make([]byte, 4<<20)
		_, _ = w.Write(stacks[:runtime.Stack(stacks, true)])
	})
	log.Fatal(http.ListenAndServe(address, mux)) //nolint:gosec // A loopback test API.
}
