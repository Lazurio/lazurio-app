//go:build lazurio_mobile && lazurio_trial

package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/netip"
	"runtime/debug"
	"sync"
	"time"
)

// The measurement of the phone trial (docs/adr/0010, point 6): when the first answer from an
// Environment comes after the app returned to the front or the network changed. It sits between the
// proxy and the nodes, so it sees each tunnel's bytes, and the proxy knows nothing of it. Only a
// build with the tag lazurio_trial holds it, and it goes away with the trial.
//
// What it reports has no field for an address, a name or content: numbers, and words of its own.

// An answer is the first data that arrives after something new was sent. Data the phone's buffers
// kept while the app stood still is no answer: a read that returns at once took what already lay
// there, so only a read that had to wait counts.
const waited = time.Millisecond

const (
	// marksKept bounds the moments measured at the same time.
	marksKept = 8
	// markLife is how long after a moment an answer still belongs to it.
	markLife = 10 * time.Minute
	// lastByteEvery bounds how often the time of the last byte is reported.
	lastByteEvery = time.Second
)

// trialEvent is one line of the measurement.
type trialEvent struct {
	// "answer", "dialed", "dial_failed", "closed" or "last_byte", or what the safety net of a return
	// did: "reached" or "renewed" (mobile_return.go).
	Kind string `json:"kind"`
	// The moment it belongs to, and how long after it, in milliseconds.
	Mark int64 `json:"mark,omitempty"`
	MS   int64 `json:"ms"`
	// Whether the connection was opened before the moment.
	Old bool `json:"old"`
	// How the node reached the Environment: "direct", "relay", "peer_relay" or "unknown".
	Path string `json:"path,omitempty"`
	// When the last byte came, in milliseconds since 1970 (UTC).
	At int64 `json:"at,omitempty"`
}

type trialMark struct {
	id       int64
	at       time.Time
	answered map[bool]bool // by whether the connection was old
}

// trialObserver measures every tunnel of the process.
type trialObserver struct {
	mu       sync.Mutex
	out      io.Writer
	marks    []*trialMark
	lastByte time.Time
	// reporting is set while a report of the last byte waits its turn.
	reporting bool
	now       func() time.Time
	pathTo    func(address string) string
}

var trial = &trialObserver{now: time.Now, pathTo: func(string) string { return "unknown" }}

func init() {
	debug.SetTraceback("all") // A crash of the trial says what every part was doing.
	afterReturn = trial.returned
	routerOf = func(nodes *Nodes) Router {
		trial.mu.Lock()
		trial.pathTo = nodes.pathTo
		trial.mu.Unlock()
		return &trialRouter{router: ownWay{nodes}, observer: trial}
	}
}

// observe sends the measurement's lines to out from now on.
func (o *trialObserver) observe(out io.Writer) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.out = out
}

// mark notes a moment to measure from: a return to the front or a change of the network.
func (o *trialObserver) mark(id int64) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.marks = append(o.marks, &trialMark{id: id, at: o.now(), answered: map[bool]bool{}})
	if len(o.marks) > marksKept {
		o.marks = o.marks[len(o.marks)-marksKept:]
	}
}

// send writes one line; the caller holds o.mu.
func (o *trialObserver) send(event trialEvent) {
	if o.out == nil {
		return
	}
	line, err := json.Marshal(event)
	if err != nil {
		return
	}
	_, _ = o.out.Write(append(line, '\n'))
}

// recent gives the moments an event at the time still belongs to; the caller holds o.mu.
func (o *trialObserver) recent(at time.Time) []*trialMark {
	recent := make([]*trialMark, 0, len(o.marks))
	for _, mark := range o.marks {
		if !at.Before(mark.at) && at.Sub(mark.at) <= markLife {
			recent = append(recent, mark)
		}
	}
	return recent
}

func (o *trialObserver) dialed(err error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	now := o.now()
	kind := "dialed"
	if err != nil {
		kind = "dial_failed"
	}
	recent := o.recent(now)
	if len(recent) == 0 {
		o.send(trialEvent{Kind: kind})
		return
	}
	// A failure counts once, for the newest moment.
	mark := recent[len(recent)-1]
	o.send(trialEvent{Kind: kind, Mark: mark.id, MS: now.Sub(mark.at).Milliseconds()})
}

// returned notes what the safety net does after the last return.
func (o *trialObserver) returned() func(kind string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	recent := o.recent(o.now())
	if len(recent) == 0 {
		return func(string) {}
	}
	mark := recent[len(recent)-1]
	return func(kind string) {
		o.mu.Lock()
		defer o.mu.Unlock()
		o.send(trialEvent{Kind: kind, Mark: mark.id, MS: o.now().Sub(mark.at).Milliseconds()})
	}
}

// received notes data that came to a connection at the time, after a read that began at began.
func (o *trialObserver) received(conn *trialConn, began, at time.Time) {
	o.mu.Lock()
	o.lastByte = at
	if !o.reporting {
		o.reporting = true
		time.AfterFunc(lastByteEvery, o.reportLastByte)
	}
	var answers []trialEvent
	for _, mark := range o.recent(at) {
		old := conn.opened.Before(mark.at)
		if mark.answered[old] || conn.sent.Before(mark.at) || at.Sub(began) < waited {
			continue
		}
		mark.answered[old] = true
		answers = append(answers, trialEvent{
			Kind: "answer", Mark: mark.id, MS: at.Sub(mark.at).Milliseconds(), Old: old,
		})
	}
	pathTo := o.pathTo
	o.mu.Unlock()
	if len(answers) == 0 {
		return
	}
	// The node's status takes a moment, which must hold up neither the data nor the measurement.
	go func() {
		path := pathTo(conn.remote)
		o.mu.Lock()
		defer o.mu.Unlock()
		for _, answer := range answers {
			answer.Path = path
			o.send(answer)
		}
	}()
}

func (o *trialObserver) reportLastByte() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.reporting = false
	o.send(trialEvent{Kind: "last_byte", At: o.lastByte.UnixMilli()})
}

func (o *trialObserver) sent(conn *trialConn) {
	o.mu.Lock()
	defer o.mu.Unlock()
	conn.sent = o.now()
}

func (o *trialObserver) closed(conn *trialConn) {
	o.mu.Lock()
	defer o.mu.Unlock()
	now := o.now()
	for _, mark := range o.recent(now) {
		if conn.opened.Before(mark.at) {
			o.send(trialEvent{Kind: "closed", Mark: mark.id, MS: now.Sub(mark.at).Milliseconds(), Old: true})
		}
	}
}

// trialRouter gives the proxy the nodes' dialers with the measurement around them.
type trialRouter struct {
	router   Router
	observer *trialObserver
}

func (r *trialRouter) DialerFor(hostname string) (DialFunc, bool) {
	dial, ok := r.router.DialerFor(hostname)
	if !ok {
		return nil, false
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := dial(ctx, network, address)
		r.observer.dialed(err)
		if err != nil {
			return nil, err
		}
		opened := &trialConn{Conn: conn, observer: r.observer, opened: r.observer.now()}
		// A connection that ended has no address any more, and this one may have ended by now.
		if remote := conn.RemoteAddr(); remote != nil {
			opened.remote = remote.String()
		}
		return opened, nil
	}, true
}

// trialConn is one tunnel's connection to an Environment. opened and remote never change;
// observer.mu guards sent.
type trialConn struct {
	net.Conn
	observer *trialObserver
	opened   time.Time
	remote   string
	sent     time.Time
	once     sync.Once
}

func (c *trialConn) Read(buffer []byte) (int, error) {
	began := c.observer.now()
	n, err := c.Conn.Read(buffer)
	if n > 0 {
		c.observer.received(c, began, c.observer.now())
	}
	return n, err
}

func (c *trialConn) Write(data []byte) (int, error) {
	c.observer.sent(c)
	return c.Conn.Write(data)
}

func (c *trialConn) Close() error {
	c.once.Do(func() { c.observer.closed(c) })
	return c.Conn.Close()
}

// pathTo tells how a node reaches the peer at an address of its tailnet.
func (n *Nodes) pathTo(address string) string {
	peer, err := netip.ParseAddrPort(address)
	if err != nil {
		return "unknown"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for _, server := range n.servers() {
		client, err := server.LocalClient()
		if err != nil {
			continue
		}
		status, err := client.Status(ctx)
		if err != nil {
			continue
		}
		for _, candidate := range status.Peer {
			for _, ip := range candidate.TailscaleIPs {
				if ip != peer.Addr() {
					continue
				}
				switch {
				case candidate.CurAddr != "":
					return "direct"
				case candidate.PeerRelay != "":
					return "peer_relay"
				case candidate.Relay != "":
					return "relay"
				}
				return "unknown"
			}
		}
	}
	return "unknown"
}
