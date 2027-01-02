//go:build lazurio_mobile

package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protodelim"
	"tailscale.com/ipn"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/logpolicy"
	"tailscale.com/net/netmon"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration/testcontrol"

	helperv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/helper/v1"
)

const oneNetwork = `{"networks":[{"name":"wlan0","index":7,"mtu":1500,` +
	`"addresses":["192.0.2.5/24","2001:db8::5/64","nonsense"]}],"defaultInterface":"wlan0"}` + "\n"

// library is one running conversation with runLibrary, as the phone app has it.
type library struct {
	toLibrary *io.PipeWriter
	phone     *io.PipeWriter
	messages  *bufio.Reader
	ended     chan error
}

func startLibrary(t *testing.T) *library {
	t.Helper()
	inRead, inWrite := io.Pipe()
	outRead, outWrite := io.Pipe()
	phoneRead, phoneWrite := io.Pipe()
	l := &library{toLibrary: inWrite, phone: phoneWrite, messages: bufio.NewReader(outRead), ended: make(chan error, 1)}
	go func() {
		err := runLibrary(inRead, outWrite, phoneRead, io.Discard, slog.New(slog.DiscardHandler))
		_ = outWrite.Close()
		l.ended <- err
	}()
	t.Cleanup(func() {
		_ = inWrite.Close()
		_ = phoneWrite.Close()
		_ = outRead.Close()
	})
	return l
}

func (l *library) next(t *testing.T) *helperv1.HelperMessage {
	t.Helper()
	message := &helperv1.HelperMessage{}
	if err := protodelim.UnmarshalFrom(l.messages, message); err != nil {
		t.Fatalf("read the library's message: %v", err)
	}
	return message
}

func (l *library) tell(t *testing.T, event string) {
	t.Helper()
	if _, err := io.WriteString(l.phone, event); err != nil {
		t.Fatal(err)
	}
}

// builtForUse skips a test of the running library in a build that refuses to run.
func builtForUse(t *testing.T) {
	t.Helper()
	if len(missingOmissions()) > 0 {
		t.Skip("needs the build tags of TAILNET_TAGS")
	}
}

func TestLibraryRefusesABuildWithoutTheTags(t *testing.T) {
	if len(missingOmissions()) == 0 {
		t.Skip("this build has the tags")
	}
	l := startLibrary(t)
	if err := <-l.ended; err == nil {
		t.Fatal("the library ran without the build tags of harden.go")
	}
	if _, err := l.messages.ReadByte(); err != io.EOF {
		t.Fatalf("the library said something before it stopped: %v", err)
	}
}

func TestLibraryNeedsThePhonesNetworksFirst(t *testing.T) {
	builtForUse(t)
	l := startLibrary(t)
	l.tell(t, `{"awayMillis":5}`+"\n")
	if err := <-l.ended; err == nil {
		t.Fatal("the library started without the phone's networks")
	}
	if _, err := l.messages.ReadByte(); err != io.EOF {
		t.Fatalf("the library said something before it stopped: %v", err)
	}
}

// Android has none of the folders a node on a computer keeps its bookkeeping in, and a node that
// finds no place for it ends the whole app.
func TestLibraryGivesTheNodeAFolderOfTheApps(t *testing.T) {
	builtForUse(t)
	t.Setenv("TS_LOGS_DIR", "")
	directory := filepath.Join(t.TempDir(), "library")
	l := startLibrary(t)
	l.tell(t, fmt.Sprintf(`{"networks":[],"directory":%q}`, directory)+"\n")
	_ = l.next(t)
	if got := logpolicy.LogsDir(t.Logf); got != directory {
		t.Fatalf("the node would use %q", got)
	}
}

func TestLibrarySpeaksTheHelperProtocol(t *testing.T) {
	builtForUse(t)
	l := startLibrary(t)
	l.tell(t, oneNetwork)
	if hello := l.next(t).GetHello(); hello.GetHelperName() != helperName || hello.GetProtocolVersion() != protocolVersion {
		t.Fatalf("hello = %v", hello)
	}
	endpoint := l.next(t).GetProxyEndpoint()
	if endpoint.GetHost() != "127.0.0.1" || endpoint.GetPassword() == "" {
		t.Fatalf("endpoint = %v", endpoint.GetHost())
	}

	interfaces, err := netmon.GetInterfaceList()
	if err != nil || len(interfaces) != 1 {
		t.Fatalf("the monitor sees %v, %v", interfaces, err)
	}
	addresses, _ := interfaces[0].Addrs()
	var seen []string
	for _, address := range addresses {
		seen = append(seen, address.String())
	}
	if !slices.Equal(seen, []string{"192.0.2.5/24", "2001:db8::5/64"}) || interfaces[0].Index != 7 || !interfaces[0].IsUp() {
		t.Fatalf("interface %v with %v", interfaces[0].Interface, seen)
	}

	if _, err := protodelim.MarshalTo(l.toLibrary, &helperv1.AppMessage{
		RequestId: 1, Kind: &helperv1.AppMessage_Shutdown{Shutdown: &helperv1.Shutdown{}},
	}); err != nil {
		t.Fatal(err)
	}
	if err := <-l.ended; err != nil {
		t.Fatalf("an orderly end gave %v", err)
	}
	if conn, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", endpoint.GetPort())); err == nil {
		_ = conn.Close()
		t.Fatal("the proxy still listens after the end")
	}
}

// An Admin takes the access away while the app runs: the node asks for a new sign-in by itself.
func TestNodeAsksForASignInAgain(t *testing.T) {
	builtForUse(t)
	t.Setenv("TS_LOGS_DIR", t.TempDir())
	netmon.RegisterInterfaceGetter(nil)
	control := &testcontrol.Server{RequireAuth: true, Logf: t.Logf}
	control.HTTPTestServer = httptest.NewUnstartedServer(control)
	control.HTTPTestServer.Start()
	defer control.HTTPTestServer.Close()
	server := &tsnet.Server{
		Dir: t.TempDir(), Store: new(mem.Store), Hostname: "phone", Ephemeral: true,
		ControlURL: control.HTTPTestServer.URL, Logf: t.Logf,
	}
	defer func() { _ = server.Close() }()
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	client, err := server.LocalClient()
	if err != nil {
		t.Fatal(err)
	}
	signInAsked := func(not string) string {
		for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
			if status, err := client.Status(t.Context()); err == nil && status.AuthURL != "" && status.AuthURL != not {
				return status.AuthURL
			}
		}
		t.Fatal("the node asks for no sign-in")
		return ""
	}
	first := signInAsked("")
	if !control.CompleteAuth(first) {
		t.Fatal("the control server does not know the sign-in")
	}
	for signedIn := false; !signedIn; time.Sleep(50 * time.Millisecond) {
		status, err := client.StatusWithoutPeers(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		signedIn = status.BackendState == ipn.Starting.String() || status.BackendState == ipn.Running.String()
	}
	go signInAgain(t.Context(), server, slog.New(slog.DiscardHandler))
	node := control.AllNodes()[0]
	node.KeyExpiry = time.Now().Add(-time.Minute)
	control.UpdateNode(node)
	signInAsked(first)
}

type noRoutes struct{}

func (noRoutes) DialerFor(string) (DialFunc, bool) { return nil, false }

func startPhoneProxy(t *testing.T) *phoneProxy {
	t.Helper()
	proxy, err := StartProxy(noRoutes{}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	p := &phoneProxy{proxy: proxy}
	t.Cleanup(p.close)
	return p
}

// answersWithPassword tells whether the proxy serves its own credentials on the port.
func answersWithPassword(t *testing.T, port uint32, username, password string) bool {
	t.Helper()
	request, err := http.NewRequest(http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/", port), nil)
	if err != nil {
		t.Fatal(err)
	}
	request.SetBasicAuth(username, password)
	request.Header.Set("Proxy-Authorization", request.Header.Get("Authorization"))
	transport := &http.Transport{DisableKeepAlives: true}
	response, err := transport.RoundTrip(request)
	if err != nil {
		return false
	}
	_ = response.Body.Close()
	return response.StatusCode == http.StatusMethodNotAllowed
}

func TestProxyKeepsItsPortAndPassword(t *testing.T) {
	p := startPhoneProxy(t)
	port, username, password := p.proxy.Port(), p.proxy.username, p.proxy.password

	listener := p.proxy.listener
	if err := p.keepListening(); err != nil || p.proxy.listener != listener {
		t.Fatalf("a listening proxy was opened again (%v)", err)
	}

	// The system takes the listening socket away from an app that sleeps.
	_ = p.proxy.listener.Close()
	if p.listening() || answersWithPassword(t, port, username, password) {
		t.Fatal("the closed proxy still listens")
	}
	if err := p.keepListening(); err != nil {
		t.Fatal(err)
	}
	if p.proxy.Port() != port || !answersWithPassword(t, port, username, password) {
		t.Fatal("the proxy did not come back on its port with its password")
	}
}

func TestAppLearnsThatTheProxysPortIsTaken(t *testing.T) {
	p := startPhoneProxy(t)
	address := p.proxy.listener.Addr().String()
	_ = p.proxy.listener.Close()
	other, err := net.Listen("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = other.Close() }()

	outRead, outWrite := io.Pipe()
	phoneRead, phoneWrite := io.Pipe()
	defer func() { _ = phoneWrite.Close() }()
	nodes := NewNodes(nil, slog.New(slog.DiscardHandler))
	go followPhone(t.Context(), json.NewDecoder(phoneRead), nodes, p, &wayBack{}, NewOutbox(outWrite), slog.New(slog.DiscardHandler))
	go func() { _, _ = io.WriteString(phoneWrite, `{"awayMillis":60000}`+"\n") }()
	message := &helperv1.HelperMessage{}
	if err := protodelim.UnmarshalFrom(bufio.NewReader(outRead), message); err != nil {
		t.Fatal(err)
	}
	if message.GetRequestId() != 0 || message.GetFailure().GetCode() != failureProxyLost {
		t.Fatalf("message = %v", message)
	}
}

// The entry the phone calls: over real pipes, with every descriptor closed after an orderly end.
func TestLibraryTakesDescriptorsAndClosesThem(t *testing.T) {
	builtForUse(t)
	pipes := make([][2]int, 4)
	for i := range pipes {
		if err := syscall.Pipe(pipes[i][:]); err != nil {
			t.Fatal(err)
		}
	}
	in, out, phone, said := pipes[0], pipes[1], pipes[2], pipes[3]
	ended := make(chan int, 1)
	go func() { ended <- runLibraryOn(in[0], out[1], phone[0], said[1]) }()
	if _, err := syscall.Write(phone[1], []byte(oneNetwork)); err != nil {
		t.Fatal(err)
	}
	answers := os.NewFile(uintptr(out[0]), "answers") //nolint:gosec // A descriptor of this test.
	defer func() { _ = answers.Close() }()
	reader := bufio.NewReader(answers)
	hello := new(helperv1.HelperMessage)
	if err := protodelim.UnmarshalFrom(reader, hello); err != nil || hello.GetHello() == nil {
		t.Fatalf("hello = %v, %v", hello, err)
	}
	// The end of the requests is the app's way to end the conversation.
	if err := syscall.Close(in[1]); err != nil {
		t.Fatal(err)
	}
	if code := <-ended; code != 0 {
		t.Fatalf("the library ended with %d", code)
	}
	if _, err := io.Copy(io.Discard, reader); err != nil {
		t.Fatalf("the answers did not end: %v", err)
	}
	if _, err := syscall.Write(phone[1], []byte("\n")); !errors.Is(err, syscall.EPIPE) {
		t.Fatalf("the pipe of the phone's events is still open: %v", err)
	}
	_ = syscall.Close(phone[1])
	if n, err := syscall.Read(said[0], make([]byte, 1)); n != 0 || err != nil {
		t.Fatalf("the pipe of the library's own words did not end: %d, %v", n, err)
	}
	_ = syscall.Close(said[0])
}

// What Go says when an error ends the app is kept in the library's folder.
func TestACrashIsKept(t *testing.T) {
	if os.Getenv("CRASH_CHILD") != "" {
		if err := useDirectory("."); err != nil {
			t.Fatal(err)
		}
		ended := make(chan struct{})
		go func() {
			var nothing *node
			_ = nothing.domains // A goroutine of the library's, which nothing recovers.
			close(ended)
		}()
		<-ended
		return
	}
	folder := t.TempDir()
	for range 2 {
		child := exec.Command(os.Args[0], "-test.run=^TestACrashIsKept$") //nolint:gosec // This very test.
		child.Env = append(os.Environ(), "CRASH_CHILD=1")
		child.Dir = folder
		if err := child.Run(); err == nil {
			t.Fatal("the process did not crash")
		}
	}
	said, err := os.ReadFile(filepath.Join(folder, crashFile)) //nolint:gosec // The test's own folder.
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(said), "nil pointer") != 2 || !strings.Contains(string(said), "TestACrashIsKept.func1") {
		t.Errorf("the crash's own report: %s", said)
	}
}
