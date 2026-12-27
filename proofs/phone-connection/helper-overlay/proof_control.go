// The connection trial adds this file to helpers/tailnet through `go build -overlay`, on Android
// and on iOS. It lets the trial take the loopback proxy away and give it back, tell the node about
// a change of the network, and read which way the node reaches its peer. The helper's own code
// stays as it is; what the real helper would need is in proofs/phone-connection/README.md.

package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"tailscale.com/tsnet"
)

// proofProxy is the helper's proxy on a listener that knows its connections, so taking the proxy
// away also ends the tunnels in use, as a phone does when it reclaims a sleeping app's sockets.
type proofProxy struct {
	mu       sync.Mutex
	nodes    *Nodes
	logger   *slog.Logger
	username string
	password string
	port     uint32
	server   *http.Server
	listener *trackedListener
}

type trackedListener struct {
	net.Listener
	mu    sync.Mutex
	conns map[net.Conn]struct{}
	total int
}

type trackedConn struct {
	net.Conn
	owner *trackedListener
}

func (l *trackedListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	tracked := &trackedConn{Conn: conn, owner: l}
	l.mu.Lock()
	l.conns[tracked] = struct{}{}
	l.total++
	l.mu.Unlock()
	return tracked, nil
}

func (c *trackedConn) Close() error {
	c.owner.mu.Lock()
	delete(c.owner.conns, c)
	c.owner.mu.Unlock()
	return c.Conn.Close()
}

// takeProxy replaces the proxy the helper started with one the trial can stop, on the same port
// and with the same password.
func takeProxy(proxy *Proxy, nodes *Nodes, logger *slog.Logger) (*proofProxy, error) {
	taken := &proofProxy{
		nodes: nodes, logger: logger, username: proxy.username, password: proxy.password, port: proxy.Port(),
	}
	// The proxy may not serve yet, and then closing it leaves its listener open.
	_ = proxy.Close()
	_ = proxy.listener.Close()
	return taken, taken.start(taken.port)
}

func (p *proofProxy) start(port uint32) error {
	if p.server != nil {
		return fmt.Errorf("the proxy already runs")
	}
	inner, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return err
	}
	p.listener = &trackedListener{Listener: inner, conns: map[net.Conn]struct{}{}}
	handler := &Proxy{listener: p.listener, router: p.nodes, logger: p.logger, username: p.username, password: p.password}
	p.port = handler.Port()
	p.server = &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	go func(server *http.Server, listener net.Listener) { _ = server.Serve(listener) }(p.server, p.listener)
	return nil
}

func (p *proofProxy) stop() int {
	if p.server == nil {
		return 0
	}
	_ = p.server.Close()
	p.listener.mu.Lock()
	open := make([]net.Conn, 0, len(p.listener.conns))
	for conn := range p.listener.conns {
		open = append(open, conn)
	}
	p.listener.mu.Unlock()
	for _, conn := range open {
		_ = conn.Close()
	}
	p.server = nil
	return len(open)
}

func (p *proofProxy) probe(target string) (string, error) {
	conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", p.port), 3*time.Second)
	if err != nil {
		return "", err
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(8 * time.Second))
	request := &http.Request{Method: http.MethodConnect, URL: &url.URL{Opaque: target}, Host: target, Header: http.Header{}}
	credentials := base64.StdEncoding.EncodeToString([]byte(p.username + ":" + p.password))
	request.Header.Set("Proxy-Authorization", "Basic "+credentials)
	if err := request.Write(conn); err != nil {
		return "", err
	}
	response, err := http.ReadResponse(bufio.NewReader(conn), request)
	if err != nil {
		return "", err
	}
	_ = response.Body.Close()
	return response.Status, nil
}

// control answers one command of the trial in JSON.
func (p *proofProxy) control(line string) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	words := strings.Fields(line)
	answer := map[string]any{}
	var err error
	switch {
	case len(words) == 1 && words[0] == "proxy-stop":
		answer["closedTunnels"] = p.stop()
	case len(words) == 2 && words[0] == "proxy-start":
		port := uint64(p.port)
		if words[1] != "same" {
			port, err = strconv.ParseUint(words[1], 10, 16)
		}
		if err == nil {
			err = p.start(uint32(port))
		}
		answer["port"] = p.port
	case len(words) == 1 && words[0] == "network-changed":
		for _, server := range p.nodes.servers() {
			server.Sys().NetMon.Get().InjectEvent()
		}
	case len(words) == 1 && words[0] == "rebind":
		for _, server := range p.nodes.servers() {
			server.Sys().MagicSock.Get().Rebind()
			server.Sys().MagicSock.Get().ReSTUN("wake")
		}
	case len(words) == 2 && words[0] == "probe":
		// One tunnel through the own proxy to a name of the tailnet: does this half of the way work?
		started := time.Now()
		answer["proxy"], err = p.probe(words[1])
		answer["ms"] = time.Since(started).Milliseconds()
	case len(words) == 1 && words[0] == "stacks":
		// What every goroutine of the node waits for, to find why a woken node does not work.
		stacks := make([]byte, 4<<20)
		answer["stacks"] = string(stacks[:runtime.Stack(stacks, true)])
	case len(words) == 1 && words[0] == "status":
		answer["proxy"] = p.server != nil
		answer["port"] = p.port
		if p.listener != nil {
			p.listener.mu.Lock()
			answer["tunnels"], answer["accepted"] = len(p.listener.conns), p.listener.total
			p.listener.mu.Unlock()
		}
		answer["peers"] = p.nodes.paths()
	default:
		err = fmt.Errorf("unknown command %q", line)
	}
	if err != nil {
		answer["error"] = err.Error()
	}
	data, _ := json.Marshal(answer)
	return string(data)
}

func (n *Nodes) servers() []*tsnet.Server {
	n.mu.Lock()
	defer n.mu.Unlock()
	servers := make([]*tsnet.Server, 0, len(n.nodes))
	for _, candidate := range n.nodes {
		servers = append(servers, candidate.server)
	}
	return servers
}

// paths tells how each node reaches its peers: directly, or through the relay.
func (n *Nodes) paths() []map[string]any {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var paths []map[string]any
	for _, server := range n.servers() {
		client, err := server.LocalClient()
		if err != nil {
			continue
		}
		status, err := client.Status(ctx)
		if err != nil {
			continue
		}
		for _, peer := range status.Peer {
			paths = append(paths, map[string]any{
				"state": status.BackendState, "direct": peer.CurAddr, "relay": peer.Relay,
				"rx": peer.RxBytes, "tx": peer.TxBytes, "handshake": peer.LastHandshake.UnixMilli(),
			})
		}
	}
	return paths
}

// watchStandstill writes a line to a file whenever this process stood still for over 3 seconds,
// which is how a frozen or suspended process shows afterwards.
func watchStandstill(path string) {
	last := time.Now().Round(0)
	for {
		time.Sleep(500 * time.Millisecond)
		now := time.Now().Round(0)
		if gap := now.Sub(last); gap > 3*time.Second {
			if file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {
				_, _ = fmt.Fprintf(file, "%d %d\n", last.UnixMilli(), now.UnixMilli())
				_ = file.Close()
			}
		}
		last = now
	}
}
