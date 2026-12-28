package testnet

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// springboard is the system's home screen, which also asks the system's own questions.
const springboard = "com.apple.springboard"

// Simulator is an iPhone or an iPad in Xcode's simulator, driven as a person would drive it: by
// Xcode's own command and by the test ios/Driver, which taps and reads for this package.
type Simulator struct {
	UDID string
	Out  string // where pictures go

	mu     sync.Mutex
	driver net.Conn
	lines  *bufio.Reader
}

// Simctl runs one command of Xcode's simulator against this one.
func (s *Simulator) Simctl(ctx context.Context, command string, args ...string) (string, error) {
	all := append([]string{"simctl", command, s.UDID}, args...)
	output, err := exec.CommandContext(ctx, "xcrun", all...).CombinedOutput()
	if err != nil {
		return string(output), fmt.Errorf("simctl %s %s: %w: %s", command, strings.Join(args, " "), err, output)
	}
	return string(output), nil
}

// WaitForDriver takes the connection of ios/Driver.
func (s *Simulator) WaitForDriver(ctx context.Context, address string) error {
	listener, err := (&net.ListenConfig{}).Listen(ctx, "tcp", address)
	if err != nil {
		return err
	}
	defer context.AfterFunc(ctx, func() { _ = listener.Close() })()
	defer func() { _ = listener.Close() }()
	if s.driver, err = listener.Accept(); err != nil {
		return fmt.Errorf("the driver did not come: %w", err)
	}
	s.lines = bufio.NewReader(s.driver)
	return nil
}

type order struct {
	Act     string  `json:"act"`
	App     string  `json:"app,omitempty"`
	Text    string  `json:"text,omitempty"`
	Seconds float64 `json:"seconds,omitempty"`
}

// Do has the driver follow an order.
func (s *Simulator) Do(ctx context.Context, o order) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	line, err := json.Marshal(o)
	if err != nil {
		return "", err
	}
	// The driver looks for a text as long as it was told; the rest is for its own slowness.
	end := time.Now().Add(time.Duration(o.Seconds*float64(time.Second)) + 2*time.Minute)
	if err := s.driver.SetDeadline(end); err != nil {
		return "", err
	}
	if _, err := s.driver.Write(append(line, '\n')); err != nil {
		return "", err
	}
	reply, err := s.lines.ReadBytes('\n')
	if err != nil {
		return "", fmt.Errorf("the driver is gone at %s: %w", line, err)
	}
	var answer struct{ Value, Error string }
	if err := json.Unmarshal(reply, &answer); err != nil {
		return "", err
	}
	if answer.Error != "" {
		return "", errors.New(answer.Error)
	}
	return answer.Value, ctx.Err()
}

func secondsLeft(ctx context.Context) float64 {
	if end, ok := ctx.Deadline(); ok {
		return max(0, time.Until(end).Seconds())
	}
	return 30
}

// Find waits until something in the app holds the text and gives all it says.
func (s *Simulator) Find(ctx context.Context, app, text string) (string, error) {
	return s.Do(ctx, order{Act: "find", App: app, Text: text, Seconds: secondsLeft(ctx)})
}

// Tap waits for the text and taps it.
func (s *Simulator) Tap(ctx context.Context, app, text string) error {
	_, err := s.Do(ctx, order{Act: "tap", App: app, Text: text, Seconds: secondsLeft(ctx)})
	return err
}

// Picture keeps the screen for a person's eyes.
func (s *Simulator) Picture(ctx context.Context, name string) {
	_, _ = s.Simctl(ctx, "io", "screenshot", filepath.Join(s.Out, name+".png"))
}

var launched = regexp.MustCompile(`: (\d+)\s*$`)

// Launch brings the app to the front, or starts it when it does not run, and gives its process.
func (s *Simulator) Launch(ctx context.Context, args ...string) (int, error) {
	output, err := s.Simctl(ctx, "launch", append([]string{appID}, args...)...)
	if err != nil {
		return 0, err
	}
	found := launched.FindStringSubmatch(output)
	if found == nil {
		return 0, fmt.Errorf("no process: %s", output)
	}
	return strconv.Atoi(found[1])
}

// proxySocket finds the port and the descriptor of the app's proxy. A simulator's app is a process
// of the Mac.
func proxySocket(ctx context.Context, pid int) (port, descriptor int, err error) {
	output, err := exec.CommandContext(ctx, "lsof", "-nP", "-a", "-p", strconv.Itoa(pid),
		"-iTCP", "-sTCP:LISTEN", "-Ffn").CombinedOutput()
	if err != nil {
		return 0, 0, fmt.Errorf("lsof: %w: %s", err, output)
	}
	found := regexp.MustCompile(`(?m)^f(\d+)\nn127\.0\.0\.1:(\d+)$`).FindAllStringSubmatch(string(output), -1)
	if len(found) != 1 {
		return 0, 0, fmt.Errorf("not one listener: %s", output)
	}
	descriptor, _ = strconv.Atoi(found[0][1])
	port, _ = strconv.Atoi(found[0][2])
	return port, descriptor, nil
}

// takeSocket puts another socket in the listener's place, as iOS takes sockets from an app that
// sleeps: the app still holds the number and nobody hears a knock on it any more.
func takeSocket(ctx context.Context, pid, descriptor int) error {
	output, err := exec.CommandContext(ctx, "sudo", "lldb", "--batch", "-p", strconv.Itoa(pid),
		"-o", fmt.Sprintf("expression (int)dup2((int)socket(2, 1, 0), %d)", descriptor)).CombinedOutput()
	if err != nil || !strings.Contains(string(output), fmt.Sprintf("= %d", descriptor)) {
		return fmt.Errorf("lldb: %w: %s", errors.Join(err, errors.New("the socket stayed")), output)
	}
	return nil
}
