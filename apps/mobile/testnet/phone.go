package testnet

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	appID    = "io.lazurio.app.trial"
	appStart = appID + "/io.lazurio.app.shell.MainActivity"
)

// Phone is the emulator, driven as a person or a script would drive a phone. It refuses to touch
// anything that is not an emulator.
type Phone struct {
	Serial string
	Out    string // where pictures of failures go
}

// ADB runs one adb command against the emulator.
func (p Phone) ADB(ctx context.Context, args ...string) (string, error) {
	if !strings.HasPrefix(p.Serial, "emulator-") {
		return "", errors.New("the tests run only against an emulator")
	}
	command := exec.CommandContext(ctx, "adb", append([]string{"-s", p.Serial}, args...)...)
	output, err := command.CombinedOutput()
	if err != nil {
		return string(output), fmt.Errorf("adb %s: %w: %s", strings.Join(args, " "), err, output)
	}
	return string(output), nil
}

// Shell runs a command on the emulator.
func (p Phone) Shell(ctx context.Context, command string) (string, error) {
	return p.ADB(ctx, "shell", command)
}

type screenNode struct {
	Text        string       `xml:"text,attr"`
	Description string       `xml:"content-desc,attr"`
	Bounds      string       `xml:"bounds,attr"`
	Package     string       `xml:"package,attr"`
	Class       string       `xml:"class,attr"`
	Nodes       []screenNode `xml:"node"`
}

func (n screenNode) find(match func(screenNode) bool) *screenNode {
	if match(n) {
		return &n
	}
	for _, child := range n.Nodes {
		if found := child.find(match); found != nil {
			return found
		}
	}
	return nil
}

var bounds = regexp.MustCompile(`^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$`)

func (n screenNode) center() (int, int, error) {
	edges := bounds.FindStringSubmatch(n.Bounds)
	if edges == nil {
		return 0, 0, fmt.Errorf("no place on the screen: %q", n.Bounds)
	}
	var at [4]int
	for i := range at {
		at[i], _ = strconv.Atoi(edges[i+1])
	}
	return (at[0] + at[2]) / 2, (at[1] + at[3]) / 2, nil
}

func (p Phone) screen(ctx context.Context) (screenNode, error) {
	output, err := p.ADB(ctx, "exec-out", "uiautomator", "dump", "/dev/tty")
	if err != nil {
		return screenNode{}, err
	}
	begin, end := strings.Index(output, "<?xml"), strings.LastIndex(output, "</hierarchy>")
	if begin == -1 || end == -1 {
		return screenNode{}, fmt.Errorf("no picture of the screen: %s", output)
	}
	var root screenNode
	err = xml.Unmarshal([]byte(output[begin:end+len("</hierarchy>")]), &root)
	return root, err
}

// Find waits until something on the screen holds the text, as its text or its description. What says
// exactly the text comes first: the picker's preview button names the file in its description, and a
// tap on it does not choose the file.
func (p Phone) Find(ctx context.Context, text string) (*screenNode, error) {
	last := errors.New("never looked")
	for {
		root, err := p.screen(ctx)
		if err == nil {
			found := root.find(func(n screenNode) bool {
				return n.Text == text || n.Description == text
			})
			if found == nil {
				found = root.find(func(n screenNode) bool {
					return strings.Contains(n.Text, text) || strings.Contains(n.Description, text)
				})
			}
			if found != nil {
				return found, nil
			}
			last = fmt.Errorf("on the screen: %s", strings.Join(root.texts(), " | "))
		} else if ctx.Err() == nil {
			last = err
		}
		select {
		case <-ctx.Done():
			return nil, fmt.Errorf("no %q (%w)", text, last)
		case <-time.After(300 * time.Millisecond):
		}
	}
}

func (n screenNode) texts() []string {
	var texts []string
	for _, text := range []string{n.Text, n.Description} {
		if text != "" {
			texts = append(texts, text)
		}
	}
	for _, child := range n.Nodes {
		texts = append(texts, child.texts()...)
	}
	return texts
}

// Tap waits for the text and taps it.
func (p Phone) Tap(ctx context.Context, text string) error {
	found, err := p.Find(ctx, text)
	if err != nil {
		return err
	}
	x, y, err := found.center()
	if err != nil {
		return err
	}
	_, err = p.Shell(ctx, fmt.Sprintf("input tap %d %d", x, y))
	return err
}

// Picture keeps the screen for a person who looks at a failure.
func (p Phone) Picture(ctx context.Context, name string) {
	picture, err := exec.CommandContext(ctx, "adb", "-s", p.Serial, "exec-out", "screencap", "-p").Output()
	if err == nil {
		_ = os.WriteFile(filepath.Join(p.Out, name+".png"), picture, 0o600)
	}
}

// Trust makes the test network's authority one the person of the phone added.
func (p Phone) Trust(ctx context.Context, caFile string) error {
	hash, err := exec.CommandContext(ctx, "openssl", "x509", "-noout", "-subject_hash_old", "-in", caFile).Output()
	if err != nil {
		return err
	}
	const place = "/data/misc/user/0/cacerts-added"
	target := place + "/" + strings.TrimSpace(string(hash)) + ".0"
	if err := p.root(ctx, "root", "0"); err != nil {
		return err
	}
	if _, err := p.Shell(ctx, "mkdir -p "+place); err != nil {
		return err
	}
	if _, err := p.ADB(ctx, "push", caFile, target); err != nil {
		return err
	}
	if _, err := p.Shell(ctx, "chown -R system:system "+place+" && chmod 755 "+place+
		" && chmod 644 "+target+" && restorecon -R "+place); err != nil {
		return err
	}
	// From here on everything runs with the rights adb has on any phone.
	return p.root(ctx, "unroot", "2000")
}

// root asks until it is so: the phone's end of adb starts anew each time and may be away for a while.
func (p Phone) root(ctx context.Context, how, user string) error {
	for {
		_, asked := p.ADB(ctx, how)
		if id, err := p.Shell(ctx, "id -u"); err == nil && strings.TrimSpace(id) == user {
			return nil
		}
		select {
		case <-ctx.Done():
			return errors.Join(ctx.Err(), asked)
		case <-time.After(time.Second):
		}
	}
}

// HoldAtTheTop rests a finger at the app's top edge, which opens the trial's result
// (android/app/src/trial, HiddenResult.kt).
func (p Phone) HoldAtTheTop(ctx context.Context) error {
	size, err := p.Shell(ctx, "wm size; wm density")
	if err != nil {
		return err
	}
	// What a test has set comes after the phone's own.
	var width, height, density int
	for _, line := range strings.Split(size, "\n") {
		_, value, _ := strings.Cut(line, ": ")
		if _, err := fmt.Sscanf(value, "%dx%d", &width, &height); err != nil {
			_, _ = fmt.Sscanf(value, "%d", &density)
		}
	}
	if width == 0 || density == 0 {
		return fmt.Errorf("no size of the screen: %q", size)
	}
	// Below the system's bar, which takes the touch itself.
	x, y := min(width, height)/2, 60*density/160
	_, err = p.Shell(ctx, fmt.Sprintf("input swipe %d %d %d %d 3500", x, y, x, y))
	return err
}
