package testnet

import (
	"context"
	"crypto/tls"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"tailscale.com/envknob"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/dnstype"
	"tailscale.com/types/logger"
)

// Organization is a tailnet with a control server of its own and one Environment in it.
type Organization struct {
	world *Network
	// Its name in Lazurio Auth's list, the zone of its Environments, and the hosts of the one that answers
	// and of an application in one that does not.
	name, domain, controlHost, bob, down string

	Control *testcontrol.Server
	// Registrations are the devices on their way into the tailnet, SignIns how many got there.
	Registrations *Registrations
	SignIns       atomic.Int64

	envNode *tsnet.Server
	env     *http.Server
	envCert tls.Certificate
}

func newOrganization(world *Network, domain, person, other string) *Organization {
	name, _, _ := strings.Cut(domain, ".")
	return &Organization{
		world: world, name: name, domain: domain, controlHost: "headscale." + domain, bob: person + "." + domain,
		down: "t3code." + other + "." + domain, Registrations: newRegistrations(),
	}
}

func (o *Organization) serveControlServer(relays *tailcfg.DERPMap) {
	o.Control = &testcontrol.Server{
		DERPMap:         relays,
		DNSConfig:       &tailcfg.DNSConfig{Proxied: true},
		MagicDNSDomain:  "tailnet." + o.domain,
		RequireAuth:     true,
		ExplicitBaseURL: "https://" + o.controlHost,
		Logf:            logger.Discard,
		// Not to refuse anything, but because it is the way between a node and the server.
		MaybeRejectRequest: o.translate,
	}
}

// serveLocally serves the control server at an address of its own, for the Environment's node, which does
// not ask our names.
func (o *Organization) serveLocally() (string, error) {
	certificate, err := o.world.Leaf(nil, []net.IP{o.world.bind.AsSlice()})
	if err != nil {
		return "", err
	}
	listener, err := net.Listen("tcp", net.JoinHostPort(o.world.bind.String(), "0"))
	if err != nil {
		return "", err
	}
	server := &http.Server{ReadHeaderTimeout: 10 * time.Second, Handler: http.HandlerFunc(o.serveControl)}
	o.world.closers = append(o.world.closers, func() { _ = server.Close() })
	// The control server's protocol takes the connection over, which HTTP/2 does not allow.
	config := &tls.Config{Certificates: []tls.Certificate{certificate}, NextProtos: []string{"http/1.1"}, MinVersion: tls.VersionTLS12}
	go func() { _ = server.Serve(tls.NewListener(listener, config)) }()
	return "https://" + listener.Addr().String(), nil
}

// ExpirePhone ends the phone's key, as an Admin does who takes its access away. The Environment's
// node keeps its own.
func (o *Organization) ExpirePhone() { o.setPhoneExpiry(time.Now().Add(-time.Minute)) }

func (o *Organization) setPhoneExpiry(at time.Time) {
	for _, node := range o.Control.AllNodes() {
		if !node.Hostinfo.Valid() || node.Hostinfo.Hostname() == environmentName {
			continue
		}
		node.KeyExpiry = at
		o.Control.UpdateNode(node)
	}
}

func (o *Organization) serveControl(w http.ResponseWriter, r *http.Request) {
	switch {
	case o.serveRegistration(w, r):
	case r.URL.Path == "/key", r.URL.Path == "/ts2021", strings.HasPrefix(r.URL.Path, "/machine/"):
		o.Control.ServeHTTP(w, r)
	default:
		// testcontrol panics on a path it does not know, such as a browser's icon.
		http.NotFound(w, r)
	}
}

// serveEnvironment joins the tailnet with a node that serves the test Environment's hosts.
func (o *Organization) serveEnvironment(ctx context.Context) error {
	certificate, err := o.world.Leaf([]string{"t3code." + o.bob, "launchpad." + o.bob, o.bob}, nil)
	if err != nil {
		return err
	}
	// A real Environment sends with its system's TCP. This one has the TCP of the phone's node, so it
	// needs the same switch (helpers/tailnet/mobile_recovery.go).
	envknob.Setenv("TS_NETSTACK_ENABLE_RACK", "false")
	local, err := o.serveLocally()
	if err != nil {
		return err
	}
	o.envNode = &tsnet.Server{
		Dir:        filepath.Join(o.world.Dir, "environment-"+o.name),
		ControlURL: local,
		Hostname:   environmentName,
		Store:      new(mem.Store),
		Ephemeral:  true,
		Logf:       logger.Discard,
		UserLogf:   logger.Discard,
	}
	o.world.closers = append(o.world.closers, func() { _ = o.envNode.Close() })
	up := make(chan error, 1)
	go func() { _, err := o.envNode.Up(ctx); up <- err }()
	if err := o.signInEnvironment(ctx, up); err != nil {
		return fmt.Errorf("the Environment's node: %w", err)
	}
	if err := o.serveTailnetNames(); err != nil {
		return err
	}

	o.envCert = certificate
	o.world.closers = append(o.world.closers, o.StopEnvironment)
	return o.StartEnvironment()
}

// serveTailnetNames leads the names of the Environments to a resolver inside the tailnet, as a real
// control server does. A list of names from the control server would hide it when the app's library
// cannot ask such a resolver.
func (o *Organization) serveTailnetNames() error {
	address, _ := o.envNode.TailscaleIPs()
	packets, err := o.envNode.ListenPacket("udp", net.JoinHostPort(address.String(), "53"))
	if err != nil {
		return fmt.Errorf("serve the tailnet's names: %w", err)
	}
	o.world.closers = append(o.world.closers, func() { _ = packets.Close() })
	addresses := map[string]netip.Addr{
		"t3code." + o.bob: address, "launchpad." + o.bob: address, o.bob: address,
		// Nobody has this address, as if the Environment were switched off.
		o.down: netip.MustParseAddr("100.99.99.99"),
	}
	go answerNames(packets, func(name string) (netip.Addr, bool) {
		found, ok := addresses[name]
		return found, ok
	})
	o.Control.SetDNSConfig(&tailcfg.DNSConfig{
		Proxied: true,
		Routes:  map[string][]*dnstype.Resolver{o.domain: {{Addr: address.String()}}},
	})
	return nil
}

// StartEnvironment makes the Environment answer.
func (o *Organization) StartEnvironment() error {
	listener, err := o.envNode.Listen("tcp", ":443")
	if err != nil {
		return err
	}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		o.world.Sites.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), throughNetwork{}, o.name)))
	})
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	o.env = server
	config := &tls.Config{Certificates: []tls.Certificate{o.envCert}, MinVersion: tls.VersionTLS12}
	go func() { _ = server.Serve(tls.NewListener(listener, config)) }()
	return nil
}

// throughNetwork marks a request with the Organization whose network it came by.
type throughNetwork struct{}

func networkOf(r *http.Request) string {
	name, _ := r.Context().Value(throughNetwork{}).(string)
	return name
}

// StopEnvironment ends its services while its node stays in the network, so every new connection
// is refused.
func (o *Organization) StopEnvironment() {
	if o.env != nil {
		_ = o.env.Close()
	}
}

func (o *Organization) signInEnvironment(ctx context.Context, up <-chan error) error {
	for {
		select {
		case err := <-up:
			return err
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
		client, err := o.envNode.LocalClient()
		if err != nil {
			continue
		}
		if status, err := client.StatusWithoutPeers(ctx); err == nil && status.AuthURL != "" {
			o.completes(status.AuthURL)
		}
	}
}
