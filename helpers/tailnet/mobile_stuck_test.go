//go:build lazurio_mobile

package main

import (
	"bufio"
	"context"
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protodelim"
	"tailscale.com/net/netns"

	helperv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/helper/v1"
	tailnetv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/tailnet/v1"
)

// The measurement of a node that got stuck after a long sleep (apps/mobile/ios/library/stuck-node.sh
// builds what it needs and runs it). The library is a process of its own, so that it can be stopped
// as a phone stops an app; it may be built with the packet buffers iOS would have.

// TestLibraryProcess is the library's process, not a test.
func TestLibraryProcess(t *testing.T) {
	if os.Getenv("STUCK_CHILD") == "" {
		t.Skip("a process of TestReturnOfAStuckNode")
	}
	netns.SetEnabled(false) // The test tailnet is on this computer's own address.
	err := runLibrary(os.NewFile(3, "requests"), os.NewFile(4, "answers"), os.NewFile(5, "phone"), io.Discard,
		slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelDebug})))
	if err != nil {
		t.Fatal(err)
	}
}

func numberFrom(t *testing.T, name string) int {
	t.Helper()
	number, err := strconv.Atoi(os.Getenv(name))
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return number
}

func TestReturnOfAStuckNode(t *testing.T) {
	binary := os.Getenv("STUCK_LIBRARY")
	if binary == "" {
		t.Skip("a measurement of its own: apps/mobile/ios/library/stuck-node.sh")
	}
	asleep := time.Duration(numberFrom(t, "STUCK_ASLEEP_SECONDS")) * time.Second
	watched := time.Duration(numberFrom(t, "STUCK_WATCHED_SECONDS")) * time.Second
	burst := numberFrom(t, "STUCK_BURST")
	host := ""
	if os.Getenv("STUCK_NET") == "1" {
		host = returnHost
	}

	control := startTailnet(t)
	secure := httptest.NewTLSServer(control)
	defer secure.Close()
	authority := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(authority, pem.EncodeToMemory(&pem.Block{
		Type: "CERTIFICATE", Bytes: secure.Certificate().Raw,
	}), 0o600); err != nil {
		t.Fatal(err)
	}

	var ends [3][2]*os.File
	for i := range ends {
		read, write, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		ends[i] = [2]*os.File{read, write}
	}
	// A pipe nobody holds any more is closed, which ends the conversation.
	defer func() {
		for _, end := range ends {
			_, _ = end[0].Close(), end[1].Close()
		}
	}()
	requests, answers, phone := ends[0], ends[1], ends[2]
	process := exec.Command(binary, "-test.run=^TestLibraryProcess$") //nolint:gosec // The binary the script built.
	process.Env = append(os.Environ(), "STUCK_CHILD=1", "SSL_CERT_FILE="+authority)
	process.ExtraFiles = []*os.File{requests[0], answers[1], phone[0]}
	process.Stdout, process.Stderr = os.Stderr, os.Stderr
	if err := process.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = process.Process.Kill(); _ = process.Wait() }()

	type heard struct {
		at      time.Time
		message *helperv1.HelperMessage
	}
	messages := make(chan heard, 1000)
	go func() {
		defer close(messages)
		reader := bufio.NewReader(answers[0])
		for {
			message := &helperv1.HelperMessage{}
			if err := protodelim.UnmarshalFrom(reader, message); err != nil {
				return
			}
			messages <- heard{time.Now(), message}
		}
	}()
	tell := func(event string) {
		if _, err := io.WriteString(phone[1], event+"\n"); err != nil {
			t.Fatal(err)
		}
	}
	tell(fmt.Sprintf(`{"networks":[%s],"defaultInterface":"network","directory":%q}`, ownNetwork(t), t.TempDir()))
	<-messages // Hello
	endpoint := (<-messages).message.GetProxyEndpoint()
	if _, err := protodelim.MarshalTo(requests[1], &helperv1.AppMessage{RequestId: 1, Kind: &helperv1.AppMessage_StartNode{
		StartNode: &tailnetv1.StartNode{
			Tailnet: "example", ControlUrl: secure.URL, Hostname: "phone", StateDirectory: t.TempDir(),
			Domains: []string{returnDomain}, StateKey: make([]byte, stateKeySize),
		},
	}}); err != nil {
		t.Fatal(err)
	}
	open := func(patience time.Duration) (net.Conn, error) {
		ctx, cancel := context.WithTimeout(t.Context(), patience)
		defer cancel()
		return openTunnel(ctx, endpoint.GetPort(), endpoint.GetUsername(), endpoint.GetPassword(), returnHost)
	}
	// opened waits for a tunnel as a page does: a new attempt every now and then.
	opened := func(from time.Time, patience time.Duration) (time.Duration, bool) {
		for time.Since(from) < patience {
			conn, err := open(5 * time.Second)
			if err != nil {
				t.Logf("%.1f s: %v", time.Since(from).Seconds(), err)
			} else {
				defer func() { _ = conn.Close() }()
				_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
				if _, err := conn.Write([]byte("?")); err == nil {
					if _, err := io.ReadFull(conn, make([]byte, 1)); err == nil {
						return time.Since(from), true
					}
				}
			}
			time.Sleep(200 * time.Millisecond)
		}
		return 0, false
	}
	if _, ok := opened(time.Now(), 40*time.Second); !ok {
		t.Fatal("no way to the Environment before the sleep")
	}

	if err := process.Process.Signal(syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	time.Sleep(asleep)
	for len(messages) > 0 {
		<-messages
	}
	awake := time.Now()
	if err := process.Process.Signal(syscall.SIGCONT); err != nil {
		t.Fatal(err)
	}
	for range burst {
		go func() {
			if conn, err := open(watched); err == nil {
				_ = conn.Close()
			}
		}()
	}
	time.Sleep(100 * time.Millisecond)
	tell(fmt.Sprintf(`{"awayMillis":%d,"host":%q}`, asleep.Milliseconds(), host))
	after, back := opened(awake, watched)
	time.Sleep(500 * time.Millisecond) // The library reports what it found a moment later.

	result := fmt.Sprintf("RESULT burst=%d net=%t back=%t after=%.1f", burst, host != "", back, after.Seconds())
	for len(messages) > 0 {
		message := <-messages
		state := message.message.GetNodeState()
		name := "other"
		switch {
		case state.GetStarting() != nil:
			name = "starting"
		case state.GetRunning() != nil:
			name = "running"
		case state.GetStopped() != nil:
			name = "stopped"
		case state.GetNeedsLogin() != nil:
			name = "needs_login"
		}
		result += fmt.Sprintf(" %s=%.1f", name, message.at.Sub(awake).Seconds())
	}
	fmt.Println(result)
}

// ownNetwork describes this computer's network the way a phone describes its own.
func ownNetwork(t *testing.T) string {
	t.Helper()
	// Nothing is sent: the address is the one the system would send from.
	conn, err := net.Dial("udp", "192.0.2.1:9")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	return fmt.Sprintf(`{"name":"network","index":2,"mtu":1500,"addresses":["%s/24"]}`,
		conn.LocalAddr().(*net.UDPAddr).IP)
}
