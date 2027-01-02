// Package testnet plays the outside world for the phone app in an emulator: a small tailnet with a
// test Environment in it, and the few sites of the internet the app meets. The tests drive the app
// from this side alone, through adb and through what its pages do, so the app holds nothing for
// them.
//
// For the emulator everything listens on one address of the computer that no other machine reaches:
// the bridge of Docker, which a GitHub runner has. The emulator is told to ask this package for
// names. A simulator of an iPhone is a part of its Mac: it uses the Mac's own loopback address and
// asks the Mac for names, whose list simulator.sh fills in.
package testnet

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"tailscale.com/derp/derpserver"
	"tailscale.com/envknob"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/net/netns"
	"tailscale.com/net/stun"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/dnstype"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

// The names of the test world. The tailnet's are in tailnets/directory.json too, which the
// emulator's build of the app carries in place of the real list.
const (
	domain       = "exampleorganization.lazurio.io"
	controlHost  = "headscale." + domain
	chatHost     = "t3code.bob." + domain
	appsHost     = "launchpad.bob." + domain
	envHost      = "bob." + domain
	downHost     = "t3code.eve." + domain // in the network, and nobody answers there
	overviewHost = "dashboard.lazurio.ai"
	authHost     = "auth.lazurio.ai"
	gitHubHost   = "github.com"
	googleHost   = "accounts.google.com"
	appleHost    = "appleid.apple.com"
	foreignHost  = "attacker.example"
	loopbackHost = "phone.attacker.example" // resolves to the phone itself
)

// environmentName is the name of the Environment's node.
const environmentName = "environment"

// Network is the running test world.
type Network struct {
	Dir     string
	CA      *x509.Certificate
	Sites   *Sites
	Control *testcontrol.Server
	SignIns atomic.Int64
	bind    netip.Addr
	caKey   *ecdsa.PrivateKey
	closers []func()
	envNode *tsnet.Server
	env     *http.Server
	envCert tls.Certificate
}

// Start brings the test world up on the address. Its ports 443 and 53 need the right to listen on
// low ports (CAP_NET_BIND_SERVICE).
func Start(ctx context.Context, bind, dir string) (*Network, error) {
	// On Linux a node binds its dials to the default route's interface, which never reaches the
	// bridge; tsnet's own tests turn that off the same way.
	netns.SetEnabled(false)
	n := &Network{Dir: dir, Sites: newSites(), bind: netip.MustParseAddr(bind)}
	if err := n.start(ctx); err != nil {
		n.Close()
		return nil, err
	}
	return n, nil
}

func (n *Network) start(ctx context.Context) error {
	ca, caKey, err := newCA()
	if err != nil {
		return err
	}
	n.CA, n.caKey = ca, caKey
	caFile := filepath.Join(n.Dir, "ca.pem")
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: ca.Raw})
	if err := os.WriteFile(caFile, caPEM, 0o600); err != nil {
		return err
	}
	// The Environment's node, which runs in this process, trusts the control server by it.
	if err := os.Setenv("SSL_CERT_FILE", caFile); err != nil {
		return err
	}
	if runtime.GOOS != "darwin" {
		if err := n.serveNames(); err != nil {
			return err
		}
	}
	relays, err := n.serveRelay()
	if err != nil {
		return err
	}
	n.Control = &testcontrol.Server{
		DERPMap:         relays,
		DNSConfig:       &tailcfg.DNSConfig{Proxied: true},
		MagicDNSDomain:  "tailnet." + domain,
		RequireAuth:     true,
		ExplicitBaseURL: "https://" + controlHost,
		Logf:            logger.Discard,
	}
	if err := n.serveInternet(); err != nil {
		return err
	}
	return n.serveEnvironment(ctx)
}

// ExpirePhone ends the phone's key, as an Admin does who takes its access away. The Environment's
// node keeps its own.
func (n *Network) ExpirePhone() { n.setPhoneExpiry(time.Now().Add(-time.Minute)) }

func (n *Network) setPhoneExpiry(at time.Time) {
	for _, node := range n.Control.AllNodes() {
		if !node.Hostinfo.Valid() || node.Hostinfo.Hostname() == environmentName {
			continue
		}
		node.KeyExpiry = at
		n.Control.UpdateNode(node)
	}
}

// Close stops everything.
func (n *Network) Close() {
	for i := len(n.closers) - 1; i >= 0; i-- {
		n.closers[i]()
	}
}

// serveNames answers every question for a name with this computer's address, except the name that
// leads to the phone itself.
func (n *Network) serveNames() error {
	packets, err := net.ListenPacket("udp", net.JoinHostPort(n.bind.String(), "53"))
	if err != nil {
		return fmt.Errorf("serve names: %w", err)
	}
	n.closers = append(n.closers, func() { _ = packets.Close() })
	go answerNames(packets, func(name string) (netip.Addr, bool) {
		switch {
		case name == loopbackHost:
			return netip.MustParseAddr("127.0.0.1"), true
		// The names of the Environments exist only inside the tailnet.
		case strings.HasSuffix(name, "."+domain) && name != controlHost:
			return netip.Addr{}, false
		}
		return n.bind, true
	})
	return nil
}

// answerNames answers questions for the IPv4 address of a name with what find gives.
func answerNames(packets net.PacketConn, find func(name string) (netip.Addr, bool)) {
	buffer := make([]byte, 1500)
	for {
		size, from, err := packets.ReadFrom(buffer)
		if err != nil {
			return
		}
		if answer, err := answerName(buffer[:size], find); err == nil {
			_, _ = packets.WriteTo(answer, from)
		}
	}
}

func answerName(question []byte, find func(name string) (netip.Addr, bool)) ([]byte, error) {
	var message dnsmessage.Message
	if err := message.Unpack(question); err != nil {
		return nil, err
	}
	if len(message.Questions) != 1 {
		return nil, errors.New("not one question")
	}
	asked := message.Questions[0]
	message.Response, message.RecursionAvailable = true, true
	message.Answers, message.Additionals = nil, nil
	address, known := find(strings.ToLower(strings.TrimSuffix(asked.Name.String(), ".")))
	switch {
	case !known:
		message.RCode = dnsmessage.RCodeNameError
	case asked.Type == dnsmessage.TypeA:
		message.Answers = []dnsmessage.Resource{{
			Header: dnsmessage.ResourceHeader{Name: asked.Name, Class: dnsmessage.ClassINET, TTL: 1},
			Body:   &dnsmessage.AResource{A: address.As4()},
		}}
	}
	return message.Pack()
}

// serveInternet serves the sites of the internet and the tailnet's control server on one port, told
// apart by name.
func (n *Network) serveInternet() error {
	certificate, err := n.Leaf(
		[]string{
			controlHost, overviewHost, authHost, gitHubHost, googleHost, appleHost, foreignHost,
			"*." + foreignHost, "www.google.com", "connectivitycheck.gstatic.com",
		}, []net.IP{n.bind.AsSlice()})
	if err != nil {
		return err
	}
	address := n.bind.String()
	if runtime.GOOS == "darwin" {
		address = "" // A Mac gives its low ports to anybody who listens on every address.
	}
	listener, err := net.Listen("tcp", net.JoinHostPort(address, "443"))
	if err != nil {
		return fmt.Errorf("serve the internet: %w", err)
	}
	server := &http.Server{
		ReadHeaderTimeout: 10 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// The Environment's own node comes by the address, because it does not ask our names.
			host := strings.TrimSuffix(r.Host, ":443")
			if host == controlHost || host == n.bind.String() {
				n.serveControl(w, r)
				return
			}
			n.Sites.ServeHTTP(w, r)
		}),
	}
	n.closers = append(n.closers, func() { _ = server.Close() })
	// The control server's protocol takes the connection over, which HTTP/2 does not allow.
	config := &tls.Config{Certificates: []tls.Certificate{certificate}, NextProtos: []string{"http/1.1"}}
	go func() { _ = server.Serve(tls.NewListener(listener, config)) }()
	return nil
}

func (n *Network) serveControl(w http.ResponseWriter, r *http.Request) {
	switch {
	// The address a person signs a node in at. Lazurio Auth says who they are, and that is enough here:
	// the real server asks once more whether this device is meant.
	case strings.HasPrefix(r.URL.Path, "/auth/"):
		http.Redirect(w, r, signInAt("headscale", "https://"+controlHost+"/oidc/callback", r.URL.Path), http.StatusFound)
	case r.URL.Path == "/oidc/callback":
		// A new key gets a new time from a real control server; this one would copy the old key's.
		n.setPhoneExpiry(time.Time{})
		if n.Control.CompleteAuth(r.URL.Query().Get("state")) {
			n.SignIns.Add(1)
		}
		_, _ = fmt.Fprint(w, "signed in")
	case r.URL.Path == "/key", r.URL.Path == "/ts2021", strings.HasPrefix(r.URL.Path, "/machine/"):
		n.Control.ServeHTTP(w, r)
	default:
		// testcontrol panics on a path it does not know, such as a browser's icon.
		http.NotFound(w, r)
	}
}

// serveEnvironment joins the tailnet with a node that serves the test Environment's hosts.
func (n *Network) serveEnvironment(ctx context.Context) error {
	certificate, err := n.Leaf([]string{chatHost, appsHost, envHost}, nil)
	if err != nil {
		return err
	}
	// A real Environment sends with its system's TCP. This one has the TCP of the phone's node, so it
	// needs the same switch (helpers/tailnet/mobile_recovery.go).
	envknob.Setenv("TS_NETSTACK_ENABLE_RACK", "false")
	n.envNode = &tsnet.Server{
		Dir:        filepath.Join(n.Dir, "environment"),
		ControlURL: "https://" + n.bind.String(),
		Hostname:   environmentName,
		Store:      new(mem.Store),
		Ephemeral:  true,
		Logf:       logger.Discard,
		UserLogf:   logger.Discard,
	}
	n.closers = append(n.closers, func() { _ = n.envNode.Close() })
	up := make(chan error, 1)
	go func() { _, err := n.envNode.Up(ctx); up <- err }()
	if err := n.signInEnvironment(ctx, up); err != nil {
		return fmt.Errorf("the Environment's node: %w", err)
	}
	if err := n.serveTailnetNames(); err != nil {
		return err
	}

	n.envCert = certificate
	n.closers = append(n.closers, n.StopEnvironment)
	return n.StartEnvironment()
}

// serveTailnetNames leads the names of the Environments to a resolver inside the tailnet, as a real
// control server does. A list of names from the control server would hide it when the app's library
// cannot ask such a resolver.
func (n *Network) serveTailnetNames() error {
	address, _ := n.envNode.TailscaleIPs()
	packets, err := n.envNode.ListenPacket("udp", net.JoinHostPort(address.String(), "53"))
	if err != nil {
		return fmt.Errorf("serve the tailnet's names: %w", err)
	}
	n.closers = append(n.closers, func() { _ = packets.Close() })
	addresses := map[string]netip.Addr{
		chatHost: address, appsHost: address, envHost: address,
		// Nobody has this address, as if the Environment were switched off.
		downHost: netip.MustParseAddr("100.99.99.99"),
	}
	go answerNames(packets, func(name string) (netip.Addr, bool) {
		found, ok := addresses[name]
		return found, ok
	})
	n.Control.SetDNSConfig(&tailcfg.DNSConfig{
		Proxied: true,
		Routes:  map[string][]*dnstype.Resolver{domain: {{Addr: address.String()}}},
	})
	return nil
}

// StartEnvironment makes the Environment answer.
func (n *Network) StartEnvironment() error {
	listener, err := n.envNode.Listen("tcp", ":443")
	if err != nil {
		return err
	}
	server := &http.Server{Handler: n.Sites, ReadHeaderTimeout: 10 * time.Second}
	n.env = server
	config := &tls.Config{Certificates: []tls.Certificate{n.envCert}, MinVersion: tls.VersionTLS12}
	go func() { _ = server.Serve(tls.NewListener(listener, config)) }()
	return nil
}

// StopEnvironment ends its services while its node stays in the network, so every new connection
// is refused.
func (n *Network) StopEnvironment() {
	if n.env != nil {
		_ = n.env.Close()
	}
}

func (n *Network) signInEnvironment(ctx context.Context, up <-chan error) error {
	for {
		select {
		case err := <-up:
			return err
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
		client, err := n.envNode.LocalClient()
		if err != nil {
			continue
		}
		if status, err := client.StatusWithoutPeers(ctx); err == nil && status.AuthURL != "" {
			n.Control.CompleteAuth(status.AuthURL)
		}
	}
}

func (n *Network) serveRelay() (*tailcfg.DERPMap, error) {
	certificate, err := n.Leaf(nil, []net.IP{n.bind.AsSlice()})
	if err != nil {
		return nil, err
	}
	relay := derpserver.New(key.NewNode(), logger.Discard)
	n.closers = append(n.closers, func() { _ = relay.Close() })
	listener, err := net.Listen("tcp", net.JoinHostPort(n.bind.String(), "0"))
	if err != nil {
		return nil, err
	}
	server := &http.Server{
		Handler:           derpserver.Handler(relay),
		ReadHeaderTimeout: 10 * time.Second,
		TLSConfig: &tls.Config{
			Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS12,
		},
		TLSNextProto: map[string]func(*http.Server, *tls.Conn, http.Handler){},
	}
	n.closers = append(n.closers, func() { _ = server.Close() })
	go func() { _ = server.ServeTLS(listener, "", "") }()
	packets, err := net.ListenPacket("udp", net.JoinHostPort(n.bind.String(), "0"))
	if err != nil {
		return nil, err
	}
	n.closers = append(n.closers, func() { _ = packets.Close() })
	go serveSTUN(packets)
	return &tailcfg.DERPMap{Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
		1: {RegionID: 1, RegionCode: "test", Nodes: []*tailcfg.DERPNode{{
			Name:             "t1",
			RegionID:         1,
			HostName:         n.bind.String(),
			IPv4:             n.bind.String(),
			IPv6:             "none",
			STUNPort:         packets.LocalAddr().(*net.UDPAddr).Port,
			DERPPort:         listener.Addr().(*net.TCPAddr).Port,
			InsecureForTests: true,
			STUNTestIP:       n.bind.String(),
		}}},
	}}, nil
}

func serveSTUN(packets net.PacketConn) {
	buffer := make([]byte, 1500)
	for {
		size, from, err := packets.ReadFrom(buffer)
		if err != nil {
			return
		}
		id, err := stun.ParseBindingRequest(buffer[:size])
		if err != nil {
			continue
		}
		source := from.(*net.UDPAddr).AddrPort()
		_, _ = packets.WriteTo(
			stun.Response(id, netip.AddrPortFrom(source.Addr().Unmap(), source.Port())), from)
	}
}

func newCA() (*x509.Certificate, *ecdsa.PrivateKey, error) {
	private, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(time.Now().UnixNano()),
		Subject:               pkix.Name{CommonName: "Lazurio App test network"},
		NotBefore:             time.Now().Add(-24 * time.Hour),
		NotAfter:              time.Now().Add(7 * 24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &private.PublicKey, private)
	if err != nil {
		return nil, nil, err
	}
	certificate, err := x509.ParseCertificate(der)
	return certificate, private, err
}

// Leaf makes a server's certificate of the test authority.
func (n *Network) Leaf(names []string, addresses []net.IP) (tls.Certificate, error) {
	private, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()),
		Subject:      pkix.Name{CommonName: "test"},
		DNSNames:     names,
		IPAddresses:  addresses,
		NotBefore:    time.Now().Add(-24 * time.Hour),
		NotAfter:     time.Now().Add(7 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, n.CA, &private.PublicKey, n.caKey)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: private}, nil
}
