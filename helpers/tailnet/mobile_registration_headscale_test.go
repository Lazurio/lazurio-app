//go:build lazurio_mobile

package main

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// The phone's registration with the library's own node against a real Headscale, on this computer only.
// LAZURIO_HEADSCALE names Headscale's binary; without it nothing runs here. Lazurio Auth is a stand-in
// that signs Headscale's question in.

const (
	headscaleChild = "LAZURIO_HEADSCALE_FOLDER"
	// headscaleName is the control server's public name. The node asks it at the loopback address.
	headscaleName = "headscale.example-org.lazurio.io"
)

func TestRegistrationWithHeadscale(t *testing.T) {
	binary := os.Getenv("LAZURIO_HEADSCALE")
	if binary == "" {
		t.Skip("LAZURIO_HEADSCALE names no Headscale")
	}
	if folder := os.Getenv(headscaleChild); folder != "" {
		withHeadscale(t, binary, folder)
		return
	}
	// The node trusts the control server by a file, which has to be there before the process looks.
	folder := t.TempDir()
	certificateOfLocalhost(t, folder)
	child := exec.Command(os.Args[0], "-test.run=^TestRegistrationWithHeadscale$", "-test.v") //nolint:gosec // This very test.
	child.Env = append(os.Environ(), headscaleChild+"="+folder, "SSL_CERT_FILE="+filepath.Join(folder, "cert.pem"), "TS_LOGS_DIR="+folder)
	said, err := child.CombinedOutput()
	t.Logf("%s", said)
	if err != nil {
		t.Fatal(err)
	}
}

func certificateOfLocalhost(t *testing.T, folder string) {
	t.Helper()
	private, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "localhost"}, DNSNames: []string{"localhost", headscaleName},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	made, err := x509.CreateCertificate(rand.Reader, template, template, &private.PublicKey, private)
	if err != nil {
		t.Fatal(err)
	}
	key, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		t.Fatal(err)
	}
	for name, block := range map[string]*pem.Block{
		"cert.pem": {Type: "CERTIFICATE", Bytes: made}, "key.pem": {Type: "PRIVATE KEY", Bytes: key},
	} {
		if err := os.WriteFile(filepath.Join(folder, name), pem.EncodeToMemory(block), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func freePort(t *testing.T) int {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = listener.Close() }()
	return listener.Addr().(*net.TCPAddr).Port
}

// authForHeadscale signs the app and, by its session, Headscale's question in.
type authForHeadscale struct {
	*httptest.Server
	issuer string
	key    *rsa.PrivateKey

	mu     sync.Mutex
	nonces map[string]string
}

func startAuthForHeadscale(t *testing.T, folder string) *authForHeadscale {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	certificate, err := tls.LoadX509KeyPair(filepath.Join(folder, "cert.pem"), filepath.Join(folder, "key.pem"))
	if err != nil {
		t.Fatal(err)
	}
	a := &authForHeadscale{key: key, nonces: map[string]string{}}
	a.Server = httptest.NewUnstartedServer(a)
	a.TLS = &tls.Config{Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS12}
	a.StartTLS()
	t.Cleanup(a.Close)
	a.issuer = fmt.Sprintf("https://localhost:%d/realms/workspace", a.Listener.Addr().(*net.TCPAddr).Port)
	return a
}

func (a *authForHeadscale) idToken(client, nonce string) string {
	part := func(value any) string {
		data, _ := json.Marshal(value)
		return base64.RawURLEncoding.EncodeToString(data)
	}
	signed := part(map[string]string{"alg": "RS256", "kid": "test", "typ": "JWT"}) + "." + part(map[string]any{
		"iss": a.issuer, "aud": client, "azp": client, "sub": "a-person", "nonce": nonce, "iat": time.Now().Unix(),
		"exp": time.Now().Add(time.Hour).Unix(), "preferred_username": "alice", "email": "alice@example.test", "email_verified": true,
	})
	sum := sha256.Sum256([]byte(signed))
	signature, _ := rsa.SignPKCS1v15(rand.Reader, a.key, crypto.SHA256, sum[:])
	return signed + "." + base64.RawURLEncoding.EncodeToString(signature)
}

func (a *authForHeadscale) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	reply := func(value any) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(value)
	}
	switch strings.TrimPrefix(r.URL.Path, "/realms/workspace") {
	case "/.well-known/openid-configuration":
		reply(map[string]any{
			"issuer": a.issuer, "authorization_endpoint": a.issuer + authorizationPath,
			"token_endpoint": a.issuer + "/protocol/openid-connect/token", "jwks_uri": a.issuer + "/certs",
			"scopes_supported":                      []string{"openid", handOverScope, directoryScope},
			"id_token_signing_alg_values_supported": []string{"RS256"},
		})
	case "/certs":
		number := base64.RawURLEncoding.EncodeToString
		reply(map[string]any{"keys": []map[string]string{{
			"kty": "RSA", "alg": "RS256", "use": "sig", "kid": "test",
			"n": number(a.key.N.Bytes()), "e": number(big.NewInt(int64(a.key.E)).Bytes()),
		}}})
	case authorizationPath:
		if _, err := r.Cookie("KEYCLOAK_IDENTITY"); err != nil {
			_, _ = io.WriteString(w, "<form>")
			return
		}
		asked := r.URL.Query()
		a.nonces["secret-code"] = asked.Get("nonce")
		http.Redirect(w, r, asked.Get("redirect_uri")+"?"+url.Values{"code": {"secret-code"}, "state": {asked.Get("state")}, "iss": {a.issuer}}.Encode(), http.StatusFound) //nolint:gosec // A test's own.
	case "/protocol/openid-connect/token":
		client, _, basic := r.BasicAuth()
		if !basic {
			client = r.PostFormValue("client_id")
		}
		reply(map[string]any{
			"access_token": "secret-access", "refresh_token": "secret-refresh", "token_type": "Bearer", "expires_in": 300,
			"id_token": a.idToken(client, a.nonces[r.PostFormValue("code")]),
		})
	case "/lazurio-network-directory/networks":
		reply(map[string]any{
			"schema": directorySchema, "networks": []map[string]string{{"tailnet": "example-org", "controlUrl": "https://" + headscaleName}},
			"appRegistration": true,
		})
	case "/lazurio-session-handover/session":
		//nolint:gosec // As the real one.
		http.SetCookie(w, &http.Cookie{Name: "KEYCLOAK_IDENTITY", Value: "secret-identity", Path: "/realms/workspace/", Secure: true, HttpOnly: true, SameSite: http.SameSiteNoneMode})
		w.WriteHeader(http.StatusNoContent)
	default:
		http.NotFound(w, r)
	}
}

// headscaleNode is a node as Headscale lists it.
type headscaleNode struct {
	ID        json.Number `json:"id"`
	NodeKey   string      `json:"node_key"`
	GivenName string      `json:"given_name"`
	User      struct {
		Name string `json:"name"`
	} `json:"user"`
}

// phoneWithHeadscale is one run of the app: the library's own node and its registration.
type phoneWithHeadscale struct {
	t       *testing.T
	auth    *authForHeadscale
	control string // at the loopback address
	folder  string
	log     *lockedBuffer
	nodes   *Nodes
	person  *signIn
	end     context.CancelFunc
	devices chan deviceEvent
	opened  chan string
}

func (p *phoneWithHeadscale) Write(line []byte) (int, error) {
	var event libraryEvent
	if err := json.Unmarshal(line, &event); err != nil {
		p.t.Errorf("%s: %v", line, err)
	}
	if event.Networks != nil {
		device := deviceEvent{}
		if event.Networks.SignedOut {
			device.Step = stepSignIn
		}
		for _, one := range event.Networks.Networks {
			if one.Device != nil {
				device = *one.Device
			}
		}
		p.devices <- device
	}
	if event.Open != "" {
		p.opened <- event.Open
	}
	return len(line), nil
}

// atLoopback starts the nodes at the control server's real address.
type atLoopback struct {
	ownNodes
	control string
}

func (a atLoopback) start(network listedNetwork, hostname, folder string, key []byte) (registrationNode, func(), bool, error) {
	network.ControlURL = a.control
	return a.ownNodes.start(network, hostname, folder, key)
}

func (p *phoneWithHeadscale) start() {
	p.t.Helper()
	logger := slog.New(slog.NewTextHandler(p.log, &slog.HandlerOptions{Level: slog.LevelDebug}))
	p.devices, p.opened = make(chan deviceEvent, 100), make(chan string, 10)
	person := newSignIn(filepath.Join(p.folder, "library"), p, logger)
	person.issuer, person.port = p.auth.issuer, 4711
	person.http.Transport.(*http.Transport).DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		if address == headscaleName+":443" {
			address = strings.TrimPrefix(p.control, "https://")
		}
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}
	p.person = person
	p.nodes = NewNodes(person.networks.reported, logger)
	person.networks.host = atLoopback{ownNodes{p.nodes}, p.control}
	ctx, cancel := context.WithCancel(context.Background())
	p.end = cancel
	go person.networks.follow(ctx)
	person.networks.open(appKey, "lazurio-app-phone", "")
}

func (p *phoneWithHeadscale) stop() {
	p.end()
	p.nodes.Close()
}

// hears waits until the app hears of a device that fits.
func (p *phoneWithHeadscale) hears(what string, fits func(deviceEvent) bool) deviceEvent {
	p.t.Helper()
	late := time.After(60 * time.Second)
	for {
		select {
		case device := <-p.devices:
			if fits(device) {
				return device
			}
		case <-late:
			p.t.Fatalf("the app never hears that %s\n%s", what, p.log.String())
		}
	}
}

func (p *phoneWithHeadscale) signIn() {
	p.t.Helper()
	p.person.start(context.Background())
	opened, err := url.Parse(<-p.opened)
	if err != nil {
		p.t.Fatal(err)
	}
	p.auth.mu.Lock()
	p.auth.nonces["the-persons"] = opened.Query().Get("nonce")
	p.auth.mu.Unlock()
	back, _ := url.Parse(opened.Query().Get("redirect_uri"))
	request := httptest.NewRequest(http.MethodGet, back.Path+"?"+url.Values{"code": {"the-persons"}, "state": {opened.Query().Get("state")}}.Encode(), nil)
	request.Host = back.Host
	recorder := httptest.NewRecorder()
	if !p.person.take(recorder, request) || recorder.Header().Get("Location") != "" {
		p.t.Fatalf("the window goes on to %q", recorder.Header().Get("Location"))
	}
}

func withHeadscale(t *testing.T, binary, folder string) {
	control := fmt.Sprintf("https://localhost:%d", freePort(t))
	auth := startAuthForHeadscale(t, folder)
	file := func(name string) string { return filepath.Join(folder, name) }
	write := func(name, text string) {
		if err := os.WriteFile(file(name), []byte(text), 0o600); err != nil { //nolint:gosec // The test's own folder.
			t.Fatal(err)
		}
	}
	write("derp.yaml", "regions:\n  900:\n    regionid: 900\n    regioncode: test\n    regionname: test\n    nodes:\n"+
		"      - {name: 900a, regionid: 900, hostname: 127.0.0.1, ipv4: 127.0.0.1, derpport: 1, stunport: -1}\n")
	write("config.yaml", fmt.Sprintf(`server_url: %[1]s
listen_addr: %[2]s
metrics_listen_addr: 127.0.0.1:%[3]d
grpc_listen_addr: 127.0.0.1:%[4]d
tls_cert_path: %[5]s/cert.pem
tls_key_path: %[5]s/key.pem
noise: {private_key_path: %[5]s/noise.key}
prefixes: {v4: 100.64.0.0/10, v6: "fd7a:115c:a1e0::/48", allocation: sequential}
derp: {server: {enabled: false}, urls: [], paths: [%[5]s/derp.yaml], auto_update_enabled: false}
disable_check_updates: true
node: {expiry: 0}
database: {type: sqlite, sqlite: {path: %[5]s/db.sqlite}}
log: {level: warn}
policy: {mode: file, path: ""}
dns: {magic_dns: false, base_domain: test.example, override_local_dns: false, nameservers: {global: []}}
unix_socket: %[5]s/hs.sock
oidc: {issuer: "%[6]s", client_id: headscale-test, client_secret: test, scope: [openid], pkce: {enabled: true, method: S256}}
`, "https://"+headscaleName, strings.TrimPrefix(control, "https://"), freePort(t), freePort(t), folder, auth.issuer))
	server := exec.Command(binary, "-c", file("config.yaml"), "serve") //nolint:gosec // The binary the test was given.
	server.Env = append(os.Environ(), "SSL_CERT_FILE="+file("cert.pem"))
	said := &lockedBuffer{}
	server.Stdout, server.Stderr = said, said
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = server.Process.Kill()
		_ = server.Wait()
		if t.Failed() {
			t.Logf("Headscale: %s", said)
		}
	})
	admin := func(arguments ...string) ([]byte, error) {
		return exec.Command(binary, append([]string{"-c", file("config.yaml"), "-o", "json"}, arguments...)...).Output() //nolint:gosec // The same.
	}
	for deadline := time.Now().Add(30 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		if _, err := admin("nodes", "list"); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("Headscale does not serve: %s", said)
		}
	}
	only := func() headscaleNode {
		t.Helper()
		data, err := admin("nodes", "list")
		var nodes []headscaleNode
		if err != nil || json.Unmarshal(data, &nodes) != nil || len(nodes) != 1 {
			t.Fatalf("Headscale lists %s, %v", data, err)
		}
		return nodes[0]
	}
	app := &phoneWithHeadscale{t: t, auth: auth, control: control, folder: filepath.Join(folder, "app"), log: &lockedBuffer{}}
	runs := func(device deviceEvent) bool { return device.Name != "" }
	waits := func(device deviceEvent) bool { return device.Step == stepTap }
	confirmed := func() int { return strings.Count(app.log.String(), "end=confirmed") }
	// A node that is let in again says for a moment that it runs with the key before.
	isShown := func(device deviceEvent) headscaleNode {
		t.Helper()
		node := only()
		right := func(device deviceEvent) bool { return device.Code == deviceCodeOf(node.NodeKey) }
		if !right(device) {
			device = app.hears("the device has the key Headscale has", right)
		}
		if device.Name != node.GivenName || device.AccountUnknown {
			t.Errorf("the app shows %+v, Headscale has %+v", device, node)
		}
		return node
	}
	// Nothing happens by itself, and the tap brings the device back.
	onlyByATap := func() headscaleNode {
		t.Helper()
		app.hears("it waits for a tap", waits)
		before := confirmed()
		time.Sleep(3 * time.Second)
		if confirmed() != before {
			t.Fatal("the device came back by itself")
		}
		app.person.networks.connect(context.Background())
		return isShown(app.hears("it runs again", runs))
	}

	app.start()
	app.hears("it waits for the sign-in", func(device deviceEvent) bool { return device.Step == stepSignIn })
	app.signIn()
	first := isShown(app.hears("it runs", runs))
	if first.User.Name != "alice" {
		t.Errorf("the device belongs to %q", first.User.Name)
	}
	t.Log("a new device registered by itself")

	app.stop()
	app.start()
	app.hears("it runs after a new start", runs)
	if confirmed() != 1 {
		t.Errorf("%d confirmations", confirmed())
	}

	change := func(arguments ...string) {
		t.Helper()
		if _, err := admin(append([]string{"nodes"}, append(arguments, "--identifier", only().ID.String())...)...); err != nil {
			t.Fatal(err)
		}
	}
	change("expire")
	if again := onlyByATap(); again.ID != first.ID || again.NodeKey == first.NodeKey {
		t.Errorf("after an expiry: %+v, before %+v", again, first)
	}
	t.Log("expired with the app open")
	app.stop()
	change("expire")
	app.start()
	onlyByATap()
	t.Log("expired with the app closed")
	change("delete", "--force")
	if again := onlyByATap(); again.ID == first.ID {
		t.Error("a removed device came back as the same one")
	}
	t.Log("removed with the app open")
	app.stop()
	change("delete", "--force")
	app.start()
	onlyByATap()
	t.Log("removed with the app closed")

	// The person has it start over: it becomes another device, which registers by itself.
	before := only()
	change("delete", "--force")
	app.hears("it waits for a tap", waits)
	app.person.networks.again("example-org", true)
	if node := isShown(app.hears("the new device runs", runs)); node.NodeKey == before.NodeKey {
		t.Error("the same device after starting over")
	}
	t.Log("started over")
	app.stop()
	for _, secret := range []string{"hskey-", "secret-", "the-persons"} {
		if strings.Contains(app.log.String(), secret) {
			t.Errorf("the log holds %q", secret)
		}
	}
}
