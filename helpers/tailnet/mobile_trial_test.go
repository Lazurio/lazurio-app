//go:build lazurio_mobile && lazurio_trial

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"reflect"
	"regexp"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// trialBench is an observer with a clock the test moves, one dialed connection and its lines.
type trialBench struct {
	observer *trialObserver
	lines    *bufio.Reader
	mu       sync.Mutex
	clock    time.Time
}

func newTrialBench(t *testing.T) *trialBench {
	t.Helper()
	read, write := io.Pipe()
	b := &trialBench{lines: bufio.NewReader(read), clock: time.Unix(1_800_000_000, 0)}
	b.observer = &trialObserver{
		pathTo: func(string) string { return "relay" },
		now: func() time.Time {
			b.mu.Lock()
			defer b.mu.Unlock()
			return b.clock
		},
	}
	// The observer writes while it holds its lock, so a writer without a reader would stop it.
	buffered := make(chan []byte, 64)
	go func() {
		for line := range buffered {
			_, _ = write.Write(line)
		}
	}()
	b.observer.observe(writerFunc(func(line []byte) (int, error) {
		buffered <- append([]byte(nil), line...)
		return len(line), nil
	}))
	t.Cleanup(func() { _ = read.Close() })
	return b
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(data []byte) (int, error) { return f(data) }

func (b *trialBench) pass(d time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.clock = b.clock.Add(d)
}

// next gives the next line that is not the report of the last byte.
func (b *trialBench) next(t *testing.T) trialEvent {
	t.Helper()
	for {
		line, err := b.lines.ReadBytes('\n')
		if err != nil {
			t.Fatal(err)
		}
		var event trialEvent
		if err := json.Unmarshal(line, &event); err != nil {
			t.Fatal(err)
		}
		if event.Kind != "last_byte" {
			return event
		}
	}
}

// scriptedConn gives data whose arrival moves the clock, as waiting for it would.
type scriptedConn struct {
	net.Conn
	reads chan func()
	ended atomic.Bool
}

func (c *scriptedConn) Read(buffer []byte) (int, error) {
	arrive, ok := <-c.reads
	if !ok {
		return 0, io.EOF
	}
	arrive()
	return copy(buffer, "x"), nil
}

func (c *scriptedConn) Write(data []byte) (int, error) { return len(data), nil }
func (c *scriptedConn) Close() error                   { c.ended.Store(true); return nil }

// RemoteAddr knows no address once the connection ended, like the node's own connections.
func (c *scriptedConn) RemoteAddr() net.Addr {
	if c.ended.Load() {
		return nil
	}
	return &net.TCPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 443}
}

type oneRoute struct{ dial DialFunc }

func (r oneRoute) DialerFor(string) (DialFunc, bool) { return r.dial, true }

func (b *trialBench) dial(t *testing.T) (net.Conn, chan func()) {
	t.Helper()
	reads := make(chan func(), 4)
	router := &trialRouter{observer: b.observer, router: oneRoute{func(context.Context, string, string) (net.Conn, error) {
		return &scriptedConn{reads: reads}, nil
	}}}
	dial, _ := router.DialerFor("environment.example")
	conn, err := dial(context.Background(), "tcp", "environment.example:443")
	if err != nil {
		t.Fatal(err)
	}
	if event := b.next(t); event.Kind != "dialed" {
		t.Fatalf("event = %+v", event)
	}
	return conn, reads
}

func TestOnlyAnAnswerToSomethingNewCounts(t *testing.T) {
	b := newTrialBench(t)
	conn, reads := b.dial(t)
	buffer := make([]byte, 8)
	read := func(arrive func()) {
		reads <- arrive
		if _, err := conn.Read(buffer); err != nil {
			t.Fatal(err)
		}
	}
	_, _ = conn.Write([]byte("before"))
	b.pass(time.Minute)
	b.observer.mark(1)

	// Data the server sent on its own arrives before anything new was sent.
	read(func() { b.pass(100 * time.Millisecond) })
	// Something new is sent, and what the buffers kept is read at once.
	b.pass(100 * time.Millisecond)
	_, _ = conn.Write([]byte("after"))
	read(func() {})
	// The answer.
	read(func() { b.pass(300 * time.Millisecond) })
	if event := b.next(t); event != (trialEvent{Kind: "answer", Mark: 1, MS: 500, Old: true, Path: "relay"}) {
		t.Fatalf("event = %+v", event)
	}

	// A second answer on the same connection says nothing new; one on a new connection does.
	read(func() { b.pass(time.Second) })
	fresh, freshReads := b.dial(t)
	_, _ = fresh.Write([]byte("hello"))
	freshReads <- func() { b.pass(200 * time.Millisecond) }
	if _, err := fresh.Read(buffer); err != nil {
		t.Fatal(err)
	}
	if event := b.next(t); event != (trialEvent{Kind: "answer", Mark: 1, MS: 1700, Old: false, Path: "relay"}) {
		t.Fatalf("event = %+v", event)
	}
	_ = conn.Close()
	_ = conn.Close()
	_ = fresh.Close()
	if event := b.next(t); event != (trialEvent{Kind: "closed", Mark: 1, MS: 1700, Old: true}) {
		t.Fatalf("event = %+v", event)
	}
}

// A page often ends a connection right after its answer. The way it went is looked up only then.
func TestAnAnswerOfAConnectionThatEndedAtOnce(t *testing.T) {
	b := newTrialBench(t)
	asked := make(chan string, 1)
	b.observer.pathTo = func(address string) string {
		asked <- address
		return "relay"
	}
	conn, reads := b.dial(t)
	b.pass(time.Second)
	b.observer.mark(1)
	b.pass(time.Second)
	_, _ = conn.Write([]byte("question"))
	reads <- func() {
		b.pass(time.Second)
		_ = conn.(*trialConn).Conn.Close()
	}
	if _, err := conn.Read(make([]byte, 8)); err != nil {
		t.Fatal(err)
	}
	if event := b.next(t); event != (trialEvent{Kind: "answer", Mark: 1, MS: 2000, Old: true, Path: "relay"}) {
		t.Errorf("event = %+v", event)
	}
	if address := <-asked; address != "192.0.2.1:443" {
		t.Errorf("asked for the way to %q", address)
	}
}

func TestAFailedDialCountsForTheNewestMoment(t *testing.T) {
	b := newTrialBench(t)
	b.observer.mark(1)
	b.pass(time.Second)
	b.observer.mark(2)
	b.pass(2 * time.Second)
	router := &trialRouter{observer: b.observer, router: oneRoute{func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("dial 192.0.2.1: no way to environment.example")
	}}}
	dial, _ := router.DialerFor("environment.example")
	if _, err := dial(context.Background(), "tcp", "environment.example:443"); err == nil {
		t.Fatal("the failure got lost")
	}
	if event := b.next(t); event != (trialEvent{Kind: "dial_failed", Mark: 2, MS: 2000}) {
		t.Fatalf("event = %+v", event)
	}
}

// The measurement has no way to carry an address: every text field holds one of its own words.
func TestTheMeasurementHoldsNoAddress(t *testing.T) {
	texts := map[string]bool{}
	for field := range reflect.TypeFor[trialEvent]().Fields() {
		if field.Type.Kind() == reflect.String {
			texts[field.Name] = true
		}
	}
	if len(texts) != 2 || !texts["Kind"] || !texts["Path"] {
		t.Fatalf("text fields %v: a new one needs a closed list of words", texts)
	}
	nodes := NewNodes(nil, nil)
	for _, address := range []string{"192.0.2.1:443", "[2001:db8::1]:443", "environment.example:443", ""} {
		if path := nodes.pathTo(address); !regexp.MustCompile(`^(direct|relay|peer_relay|unknown)$`).MatchString(path) {
			t.Fatalf("path = %q", path)
		}
	}
}

// What the safety net does counts from its own return, also when the network changes meanwhile.
func TestTheSafetyNetCountsFromItsReturn(t *testing.T) {
	b := newTrialBench(t)
	b.observer.returned()("renewed") // No return, nothing to report.
	b.observer.mark(1)
	b.pass(10 * time.Millisecond)
	note := b.observer.returned()
	b.observer.mark(2)
	b.pass(10 * time.Second)
	note("renewed")
	var event trialEvent
	if err := json.NewDecoder(b.lines).Decode(&event); err != nil {
		t.Fatal(err)
	}
	if want := (trialEvent{Kind: "renewed", Mark: 1, MS: 10_010}); event != want {
		t.Fatalf("event = %+v", event)
	}
}
