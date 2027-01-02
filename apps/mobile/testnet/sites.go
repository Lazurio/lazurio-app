package testnet

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

//go:embed page.html
var pageHTML []byte

const (
	sessionCookie = "session"
	fileSize      = 3 << 20
	// chatPrivate opens only with a session of the Environment.
	chatPrivate = "https://" + chatHost + "/private"
)

// Request is what a site saw. App tells the app's own web view from the phone's browser by the
// word the app adds to its user agent.
type Request struct {
	Host, Path, Method, Body string
	App, Document            bool
}

// Page is a page of a site that the app's main frame shows and that keeps its connection open.
type Page struct {
	ID, Address string
	socket      *websocket.Conn
	answers     map[int]chan answer
	next        int
}

type answer struct {
	ID      string `json:"id"`
	Address string `json:"address"`
	Top     bool   `json:"top"`
	Run     *int   `json:"run"`
	Value   string `json:"value"`
	Error   string `json:"error"`
}

// Sites serves every site of the test world: any address gives the same page, unless it is one of
// the few below or a test has set a redirect there.
type Sites struct {
	Auth *Auth
	// Integrations plays the services and the Launchpad that connects them.
	Integrations *Integrations
	mu           sync.Mutex
	requests     []Request
	redirects    map[string]redirect
	waits        map[string]time.Duration // before the answer; less than nothing: no answer at all
	pages        []*Page
	uploads      []string
	file         []byte
	session      int // the one session the Environment knows; an older cookie is no session
	lately       []string
}

// note keeps what the app's pages did, for a test that failed. The caller holds the lock.
func (s *Sites) note(format string, values ...any) {
	const kept = 60
	s.lately = append(s.lately, time.Now().UTC().Format("15:04:05.000 ")+fmt.Sprintf(format, values...))
	s.lately = s.lately[max(0, len(s.lately)-kept):]
}

// Lately is what the app's pages did last: what they asked for and when their connections began
// and ended. Also what the app itself or a browser asked Lazurio Auth.
func (s *Sites) Lately() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return strings.Join(s.lately, "\n")
}

type redirect struct {
	status int
	to     string
}

func newSites() *Sites {
	file := make([]byte, fileSize)
	for i := range file {
		file[i] = byte(i * 7 >> 3)
	}
	return &Sites{Auth: newAuth(), Integrations: newIntegrations(), redirects: map[string]redirect{}, file: file}
}

// FileSum is the SHA-256 of the file every site offers.
func (s *Sites) FileSum() string { return sumOf(s.file) }

func sumOf(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// Redirect makes an address answer with a redirect.
func (s *Sites) Redirect(from string, status int, to string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.redirects[strings.TrimPrefix(from, "https://")] = redirect{status, to}
}

// Seen lists the requests so far that match.
func (s *Sites) Seen(match func(Request) bool) []Request {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.DeleteFunc(slices.Clone(s.requests), func(r Request) bool { return !match(r) })
}

// Uploads lists the SHA-256 of every file a page sent.
func (s *Sites) Uploads() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.uploads)
}

// Wait makes the address answer late. With less than nothing it ends the connection instead.
func (s *Sites) Wait(address string, wait time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.waits == nil {
		s.waits = map[string]time.Duration{}
	}
	s.waits[address] = wait
}

func (s *Sites) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/live" {
		s.live(w, r)
		return
	}
	var body []byte
	if r.URL.Path != "/upload" {
		body, _ = io.ReadAll(io.LimitReader(r.Body, 1<<16))
		again(r, body)
	}
	s.mu.Lock()
	s.requests = append(s.requests, Request{
		Host: r.Host, Path: r.URL.RequestURI(), Method: r.Method, Body: string(body),
		App:      fromApp(r),
		Document: strings.HasPrefix(r.Header.Get("Accept"), "text/html"),
	})
	if last := s.requests[len(s.requests)-1]; last.App {
		s.note("%s %s%s", last.Method, last.Host, last.Path)
	} else if r.Host == authHost {
		// Tells whether a tap on "Sign in" did anything at all.
		s.note("%s %s%s, not by a page of the app", r.Method, r.Host, r.URL.Path)
	}
	target, moved := s.redirects[r.Host+r.URL.Path]
	session, wait := s.session, s.waits[r.Host+r.URL.Path]
	s.mu.Unlock()
	if wait < 0 {
		panic(http.ErrAbortHandler)
	}
	select {
	case <-time.After(wait):
	case <-r.Context().Done():
	}
	w.Header().Set("Cache-Control", "no-store")
	switch {
	case moved:
		http.Redirect(w, r, target.to, target.status)
	case r.Host == envHost && r.URL.Path == "/oauth2/callback":
		if !s.Auth.page(r) {
			http.Error(w, "no sign-in", http.StatusForbidden)
			return
		}
		http.SetCookie(w, &http.Cookie{
			Name: sessionCookie, Value: strconv.Itoa(session), Path: "/", Domain: envHost,
			MaxAge: 7 * 24 * 3600, Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode,
		})
		http.Redirect(w, r, chatPrivate, http.StatusFound)
	case s.Auth.serve(w, r):
	case s.Integrations.serve(w, r):
	case r.URL.Path == "/generate_204" || r.URL.Path == "/favicon.ico":
		w.WriteHeader(http.StatusNoContent)
	case r.URL.Path == "/private" && !s.hasSession(r):
		http.Redirect(w, r, "https://"+envHost+"/oauth2/start", http.StatusFound)
	case r.URL.Path == "/file.bin":
		// Only the page's own session gets the file, as an Environment would have it.
		if !s.hasSession(r) {
			http.Error(w, "no session", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", `attachment; filename="trial.bin"`)
		_, _ = w.Write(s.file)
	case r.URL.Path == "/upload":
		s.upload(w, r)
	default:
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(pageHTML)
	}
}

func (s *Sites) hasSession(r *http.Request) bool {
	cookie, err := r.Cookie(sessionCookie)
	s.mu.Lock()
	defer s.mu.Unlock()
	return err == nil && cookie.Value == strconv.Itoa(s.session)
}

// EndSession signs the app's pages out of the Environment.
func (s *Sites) EndSession() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.session++
}

func (s *Sites) upload(w http.ResponseWriter, r *http.Request) {
	parts, err := r.MultipartReader()
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	for {
		part, err := parts.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		data, err := io.ReadAll(part)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		s.mu.Lock()
		s.uploads = append(s.uploads, sumOf(data))
		s.mu.Unlock()
	}
	_, _ = fmt.Fprint(w, "ok")
}

// live keeps the connection of a page and passes the answers to the test's code.
func (s *Sites) live(w http.ResponseWriter, r *http.Request) {
	if !fromApp(r) {
		http.Error(w, "only the app's pages", http.StatusForbidden)
		return
	}
	socket, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer func() { _ = socket.CloseNow() }()
	page := &Page{socket: socket, answers: map[int]chan answer{}}
	defer func() {
		s.mu.Lock()
		s.pages = slices.DeleteFunc(s.pages, func(p *Page) bool { return p == page })
		for _, waiting := range page.answers {
			close(waiting)
		}
		page.answers = nil
		s.note("connection of page %.8s ended", page.ID)
		s.mu.Unlock()
	}()
	for {
		// The page speaks every second; its connection is dead when it does not.
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, data, err := socket.Read(ctx)
		cancel()
		if err != nil {
			return
		}
		var message answer
		if json.Unmarshal(data, &message) != nil {
			continue
		}
		s.mu.Lock()
		switch {
		case message.Run != nil:
			if waiting, ok := page.answers[*message.Run]; ok {
				delete(page.answers, *message.Run)
				waiting <- message
			}
		case message.ID != "":
			page.ID, page.Address = message.ID, message.Address
			s.note("connection of page %.8s began: %s", page.ID, page.Address)
			if message.Top {
				s.pages = append(s.pages, page)
			}
		}
		s.mu.Unlock()
		if message.Run == nil && message.ID == "" {
			if err := socket.Write(context.Background(), websocket.MessageText, []byte("{}")); err != nil {
				return
			}
		}
	}
}

// Page gives the newest page of the app whose address starts so, waiting for it.
func (s *Sites) Page(ctx context.Context, address string) (*Page, error) {
	for {
		s.mu.Lock()
		for _, page := range slices.Backward(s.pages) {
			if strings.HasPrefix(page.Address, address) {
				s.mu.Unlock()
				return page, nil
			}
		}
		s.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil, fmt.Errorf("no page of %s: %w", address, ctx.Err())
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// errGone is a page whose connection ended: it left, or it only opened another one.
var errGone = errors.New("the page is gone")

// again finds the connection the very same page has now, which is another one after an outage. A
// page that was loaded anew is another page.
func (s *Sites) again(page *Page) *Page {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, candidate := range slices.Backward(s.pages) {
		if candidate.ID == page.ID {
			return candidate
		}
	}
	return page
}

// Run runs the code in the page and gives what it returns, as a text.
func (s *Sites) Run(ctx context.Context, page *Page, code string) (string, error) {
	waiting := make(chan answer, 1)
	s.mu.Lock()
	if page.answers == nil {
		s.mu.Unlock()
		return "", errGone
	}
	page.next++
	run := page.next
	page.answers[run] = waiting
	s.mu.Unlock()
	request, err := json.Marshal(map[string]any{"run": run, "code": code})
	if err != nil {
		return "", err
	}
	if err := page.socket.Write(ctx, websocket.MessageText, request); err != nil {
		return "", err
	}
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case got, ok := <-waiting:
		if !ok {
			return "", errGone
		}
		if got.Error != "" {
			return "", errors.New(got.Error)
		}
		return got.Value, nil
	}
}

// addresses lists the pages the app has open.
func (s *Sites) addresses() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	addresses := make([]string, 0, len(s.pages))
	for _, page := range s.pages {
		addresses = append(addresses, page.Address)
	}
	return addresses
}
