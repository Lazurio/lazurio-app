//go:build lazurio_mobile

package main

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

// The port a service returns to after a sign-in in the system's window (RFC 8252), with the rules of
// the desktop's IntegrationReturn.ts: one exact path and Host, GET alone, no parameter twice, both
// families of localhost, 10 minutes at most and one answer.

const (
	integrationReturnPath = "/api/oauth/callback"
	longestReturn         = 16384
	longestParameter      = 8192
	longestName           = 256
	// portTries is how many ports are tried until one is free in both families.
	portTries = 10
)

// returnFields is what the Environment takes of an answer; the service may add others.
var returnFields = []string{"state", "code", "error", "error_description", "domain", "site"}

type integrationReturn struct {
	port int
	now  func() time.Time
	ends time.Time
	// answer gets the one answer, lost ends when the port cannot be taken again.
	answer chan map[string]string
	lost   chan struct{}

	mu sync.Mutex
	// state is the one of this attempt, "" before the service has it and after the answer.
	state   string
	took    bool
	closed  bool
	knock   string
	knocked chan struct{}
	// servers holds one for 127.0.0.1 and one for ::1: localhost may lead to either.
	servers map[string]*http.Server
}

var loopbacks = []string{"127.0.0.1", "::1"}

// listenForIntegration takes a port in both families, or none.
func listenForIntegration(now func() time.Time, ends time.Time) (*integrationReturn, error) {
	for range portTries {
		first, err := net.Listen("tcp", net.JoinHostPort(loopbacks[0], "0"))
		if err != nil {
			return nil, errPortLost
		}
		port := first.Addr().(*net.TCPAddr).Port
		second, err := listenOn(loopbacks[1], port)
		if err != nil {
			_ = first.Close()
			continue
		}
		back := &integrationReturn{
			port: port, now: now, ends: ends,
			answer: make(chan map[string]string, 1), lost: make(chan struct{}), servers: map[string]*http.Server{},
		}
		back.serve(loopbacks[0], first)
		back.serve(loopbacks[1], second)
		return back, nil
	}
	return nil, errPortLost
}

func listenOn(host string, port int) (net.Listener, error) {
	return net.Listen("tcp", net.JoinHostPort(host, fmt.Sprint(port)))
}

func (b *integrationReturn) serve(host string, listener net.Listener) {
	server := &http.Server{
		Handler: b, ReadHeaderTimeout: 10 * time.Second, MaxHeaderBytes: 4 * longestReturn,
		// Its own words could name an address.
		ErrorLog: log.New(io.Discard, "", 0),
	}
	b.servers[host] = server
	go func() { _ = server.Serve(listener) }()
}

func (b *integrationReturn) address() string {
	return fmt.Sprintf("http://localhost:%d%s", b.port, integrationReturnPath)
}

// expect lets an answer with this state in. Before it the port takes nothing.
func (b *integrationReturn) expect(state string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.state = state
}

func (b *integrationReturn) answered() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.took
}

func (b *integrationReturn) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Connection", "close")
	answer := b.take(r)
	if answer == nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	words := integrationWords(r.Header.Get("Accept-Language"))
	w.Header().Set("Content-Security-Policy",
		"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = fmt.Fprintf(w, returnPage, words[0], words[1], words[2])
	b.answer <- answer
}

// take gives the answer the request brings, for the first one that fits.
func (b *integrationReturn) take(r *http.Request) map[string]string {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.knock != "" && r.RequestURI == b.knock {
		b.knock = ""
		close(b.knocked)
		return nil
	}
	if b.state == "" || b.took || !b.now().Before(b.ends) {
		return nil
	}
	answer := answerOf(r.Method, r.Host, r.RequestURI, fmt.Sprintf("localhost:%d", b.port), b.state)
	if answer != nil {
		b.took, b.state = true, ""
	}
	return answer
}

// answerOf reads a request as the return of the sign-in with this state, or gives nil. It looks at the
// request's target as it came, before anybody makes another address of it.
func answerOf(method, host, target, authority, state string) map[string]string {
	query, found := strings.CutPrefix(target, integrationReturnPath+"?")
	if method != http.MethodGet || host != authority || !found || strings.Contains(target, "#") || len(target) > longestReturn {
		return nil
	}
	fields, ok := queryOf(query)
	if !ok {
		return nil
	}
	for name, values := range fields {
		if len(values) != 1 || len(name) > longestName || len(values[0]) > longestParameter ||
			!utf8.ValidString(name) || !utf8.ValidString(values[0]) {
			return nil
		}
	}
	answer := map[string]string{}
	for _, name := range returnFields {
		if values, given := fields[name]; given {
			if !isParameter(values[0]) {
				return nil
			}
			answer[name] = values[0]
		}
	}
	_, code := answer["code"]
	_, refusal := answer["error"]
	_, words := answer["error_description"]
	if subtle.ConstantTimeCompare([]byte(answer["state"]), []byte(state)) != 1 || code == refusal || code && words {
		return nil
	}
	return answer
}

// isParameter tells whether the text can be a value of an answer: something to read, no control signs.
func isParameter(value string) bool {
	return len(value) <= longestParameter && strings.TrimSpace(value) != "" &&
		strings.IndexFunc(value, unicode.IsControl) == -1
}

// keepListening opens the port again where the system took it away. Another port would not do: the
// service returns to this one.
func (b *integrationReturn) keepListening() {
	for _, host := range loopbacks {
		if b.listens(host) {
			continue
		}
		b.mu.Lock()
		if b.closed || b.took {
			b.mu.Unlock()
			return
		}
		_ = b.servers[host].Close()
		listener, err := listenOn(host, b.port)
		if err != nil {
			b.closed = true
			close(b.lost)
			b.mu.Unlock()
			return
		}
		b.serve(host, listener)
		b.mu.Unlock()
	}
}

// listens knocks with a word only this listener knows: another app may have the port by now.
func (b *integrationReturn) listens(host string) bool {
	word, heard := "/"+secret(), make(chan struct{})
	b.mu.Lock()
	b.knock, b.knocked = word, heard
	b.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+net.JoinHostPort(host, fmt.Sprint(b.port))+word, nil)
	if err != nil {
		return false
	}
	response, err := (&http.Transport{DisableKeepAlives: true}).RoundTrip(request)
	if err != nil {
		return false
	}
	_ = response.Body.Close()
	select {
	case <-heard:
		return true
	default:
		return false
	}
}

// close gives the port back, once the browser has its page.
func (b *integrationReturn) close() {
	b.mu.Lock()
	b.state, b.closed = "", true
	servers := b.servers
	b.servers = map[string]*http.Server{}
	b.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	for _, server := range servers {
		if err := server.Shutdown(ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
			_ = server.Close()
		}
	}
}

func integrationWords(language string) [3]string {
	if strings.HasPrefix(strings.ToLower(language), "cs") {
		return [3]string{"cs", "Vraťte se do Lazurio App", "Připojení se dokončí tam a uvidíte, jak dopadlo."}
	}
	return [3]string{"en", "Go back to Lazurio App", "The connection finishes there, and you will see how it went."}
}
