//go:build lazurio_mobile

package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/tsnet"

	tailnetv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/tailnet/v1"
)

// The safety net of a return (docs/adr/0010-phone-app.md, point 3). After each return of the app to
// the front the library opens one connection to the Environment on the screen, through the proxy as
// a page would. When none opens within reachPatience, the node starts anew behind the same proxy,
// once for each return: the port and the password stay, so the page keeps its way.
//
// The app hears of the way back as a Running state, also when the node ran all the time. It can
// then wake its page.
const (
	reachPatience = 10 * time.Second
	// renewedPatience is how long the node that started anew has.
	renewedPatience = 30 * time.Second
	// tryPatience is how long one attempt may take. A lost first packet is sent again only after 1, 3
	// and 7 seconds, so another attempt is sooner there.
	tryPatience = 4 * time.Second
	// closePatience is how long the old node has to stop. One that works needs a few milliseconds. One
	// whose packet buffers ran out never finishes; what is left of it ends with the process.
	closePatience = time.Second
	// tryAgainAfter is the pause after an attempt that failed at once.
	tryAgainAfter = 300 * time.Millisecond
)

// afterReturn begins one search for the trial's measurement and gives the function that notes what
// came of it: "renewed" and "reached"
// (mobile_trial.go).
var afterReturn = func() func(string) { return func(string) {} }

// wayBack looks after the last return only.
type wayBack struct {
	nodes  *Nodes
	proxy  *phoneProxy
	online func() bool
	logger *slog.Logger
	// nodeStays is held while the node is being registered: it must not start anew then.
	nodeStays *sync.Mutex
	// patience is how long the way may take before the node starts anew.
	patience time.Duration

	mu      sync.Mutex
	cancel  context.CancelFunc
	running sync.WaitGroup
}

// returned begins to look for the way to the host, a host name of an Environment.
func (w *wayBack) returned(host string) {
	ctx, cancel := context.WithCancel(context.Background())
	w.mu.Lock()
	if w.cancel != nil {
		w.cancel()
	}
	w.cancel = cancel
	w.running.Add(1)
	w.mu.Unlock()
	go func() {
		defer w.running.Done()
		defer cancel()
		w.find(ctx, host)
	}()
}

// left ends the search: the app is away again, and the time it stands still says nothing.
func (w *wayBack) left() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.cancel != nil {
		w.cancel()
	}
}

func (w *wayBack) close() {
	w.left()
	w.running.Wait()
}

func (w *wayBack) find(ctx context.Context, host string) {
	note := afterReturn()
	if !w.reaches(ctx, host, w.patience) {
		if ctx.Err() != nil || !w.nodeStays.TryLock() {
			return
		}
		if w.nodes.waitsForPerson(ctx, host) {
			w.nodeStays.Unlock()
			return
		}
		w.logger.Warn("no way to the Environment after a return; the node starts anew")
		note("renewed")
		err := w.nodes.renew(host)
		w.nodeStays.Unlock()
		if err != nil {
			w.logger.Error("the node did not start anew", "error", redactNetworkAddresses(err.Error()))
			return
		}
		if !w.reaches(ctx, host, renewedPatience) {
			return
		}
	}
	note("reached")
	w.nodes.reportRunning(host)
}

// reaches tries until a tunnel to the host opens or the patience ends. Time without a network does
// not count, because no node helps there.
func (w *wayBack) reaches(ctx context.Context, host string, patience time.Duration) bool {
	for patience > 0 && ctx.Err() == nil {
		began := time.Now()
		if w.online() {
			attempt, cancel := context.WithTimeout(ctx, min(patience, tryPatience))
			err := w.proxy.tunnel(attempt, host)
			cancel()
			if err == nil {
				return true
			}
		}
		select {
		case <-ctx.Done():
		case <-time.After(tryAgainAfter):
		}
		if w.online() {
			patience -= time.Since(began)
		}
	}
	return false
}

// tunnel opens a tunnel to the host through the proxy, as the web view does, and closes it again.
func (p *phoneProxy) tunnel(ctx context.Context, host string) error {
	p.mu.Lock()
	port, username, password := p.proxy.Port(), p.proxy.username, p.proxy.password
	p.mu.Unlock()
	conn, err := openTunnel(ctx, port, username, password, host)
	if err != nil {
		return err
	}
	return conn.Close()
}

func openTunnel(ctx context.Context, port uint32, username, password, host string) (_ net.Conn, err error) {
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			_ = conn.Close()
		}
	}()
	defer context.AfterFunc(ctx, func() { _ = conn.SetDeadline(time.Unix(1, 0)) })()
	word := base64.StdEncoding.EncodeToString([]byte(username + ":" + password))
	if _, err := fmt.Fprintf(conn, "CONNECT %s HTTP/1.1\r\nHost: %[1]s\r\nProxy-Authorization: Basic %s\r\n\r\n",
		net.JoinHostPort(host, "443"), word); err != nil {
		return nil, err
	}
	response, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodConnect})
	if err != nil {
		return nil, err
	}
	// What follows a 200 is the tunnel and not a body, so there is nothing to close.
	if response.StatusCode != http.StatusOK {
		_ = response.Body.Close()
		return nil, errors.New(response.Status)
	}
	return conn, nil
}

// nodeOf gives the node whose domains the host belongs to, or nil.
func (n *Nodes) nodeOf(host string) *node {
	name := normalizeDomain(host)
	n.mu.Lock()
	defer n.mu.Unlock()
	for _, candidate := range n.nodes {
		for _, domain := range candidate.domains {
			if name == domain || strings.HasSuffix(name, "."+domain) {
				return candidate
			}
		}
	}
	return nil
}

// waitsForPerson tells whether the node of the host waits for a sign-in or an approval, which
// another start would not bring.
func (n *Nodes) waitsForPerson(ctx context.Context, host string) bool {
	candidate := n.nodeOf(host)
	if candidate == nil {
		return true
	}
	client, err := candidate.server.LocalClient()
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	status, err := client.StatusWithoutPeers(ctx)
	return err == nil && (waitsForSignIn(status) || status.BackendState == ipn.NeedsMachineAuth.String())
}

// renew ends the node of the host and starts the same one again: the same identity, settings and
// sealed state. The open tunnels of the old one end with it.
func (n *Nodes) renew(host string) error {
	old := n.nodeOf(host)
	if old == nil {
		return errors.New("no node serves the host")
	}
	n.mu.Lock()
	delete(n.nodes, old.tailnet)
	n.mu.Unlock()
	if !old.stop(closePatience) {
		n.logger.Warn("the old node does not stop")
	}

	server := &tsnet.Server{
		Dir: old.server.Dir, Store: old.server.Store, Hostname: old.server.Hostname,
		ControlURL: old.server.ControlURL, Logf: old.server.Logf, UserLogf: old.server.UserLogf,
	}
	ctx, cancel := context.WithCancel(context.Background())
	err := server.Start()
	if err == nil {
		if err = shieldsUp(ctx, server); err != nil {
			_ = server.Close()
		}
	}
	if err != nil {
		cancel()
		n.emit(&tailnetv1.NodeState{
			Tailnet: old.tailnet,
			State:   &tailnetv1.NodeState_Stopped{Stopped: &tailnetv1.Stopped{Reason: "the node did not start anew"}},
		})
		return err
	}
	renewed := &node{tailnet: old.tailnet, domains: old.domains, server: server, cancel: cancel, reports: &reports{}}
	n.mu.Lock()
	n.nodes[old.tailnet] = renewed
	n.mu.Unlock()
	n.emit(&tailnetv1.NodeState{
		Tailnet: old.tailnet,
		State:   &tailnetv1.NodeState_Starting{Starting: &tailnetv1.Starting{}},
	})
	go n.watch(ctx, renewed, n.logger.With("tailnet", old.tailnet))
	return nil
}

// stop ends the node and tells whether it did in time.
func (n *node) stop(within time.Duration) bool {
	n.cancel()
	stopped := make(chan struct{})
	go func() {
		_ = n.server.Close()
		close(stopped)
	}()
	select {
	case <-stopped:
		return true
	case <-time.After(within):
		return false
	}
}

// forgetPatience is how long a node has to stop before its state may go.
const forgetPatience = 10 * time.Second

// forget ends every node and removes its state, so that the next start makes a new one
// (docs/adr/0011, point 5). A node that does not stop could write its old state into the new one's
// folder, so then nothing is removed.
func (n *Nodes) forget() error {
	n.mu.Lock()
	defer n.mu.Unlock()
	for tailnet, candidate := range n.nodes {
		if !candidate.stop(forgetPatience) {
			return errors.New("the node does not stop")
		}
		delete(n.nodes, tailnet)
		if err := os.RemoveAll(candidate.server.Dir); err != nil {
			return errors.New("the node's state stays")
		}
	}
	return nil
}

// reportRunning says once more that the node of the host runs, now that a tunnel proved it.
func (n *Nodes) reportRunning(host string) {
	candidate := n.nodeOf(host)
	if candidate == nil {
		return
	}
	client, err := candidate.server.LocalClient()
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	state, err := n.stateOf(ctx, client)
	if err != nil || state.GetRunning() == nil {
		return
	}
	state.Tailnet = candidate.tailnet
	n.emit(state)
}
