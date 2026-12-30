//go:build !darwin

package testnet

import (
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

var (
	marked   = regexp.MustCompile("(?s)<!-- emulator: ([a-z-]+) -->\\s*```sh\\n(.*?)```")
	longWait = regexp.MustCompile(`(?m)^sleep (\d+)$`)
)

// The commands of the guide for a real phone (android/QA.md) run here as they stand there, only
// with shorter waits.
func TestTheGuideForARealPhone(t *testing.T) {
	root, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	guide, err := os.ReadFile(filepath.Join(root, "apps/mobile/android/QA.md"))
	if err != nil {
		t.Fatal(err)
	}
	page := inChat(t)
	afterwards(t, "dumpsys deviceidle unforce; dumpsys battery reset; cmd connectivity airplane-mode disable; svc wifi enable; input keyevent WAKEUP; wm dismiss-keyguard")
	blocks := marked.FindAllStringSubmatch(string(guide), -1)
	if want := strings.Count(string(guide), "<!-- emulator:"); len(blocks) != want || want < 10 {
		t.Fatalf("%d blocks of %d", len(blocks), want)
	}
	outputs := map[string]string{}
	for _, block := range blocks {
		name, commands := block[1], block[2]
		commands = longWait.ReplaceAllStringFunc(commands, func(wait string) string {
			seconds, _ := strconv.Atoi(strings.TrimPrefix(wait, "sleep "))
			return "sleep " + strconv.Itoa(min(seconds, 20))
		})
		command := exec.CommandContext(within(t, 3*time.Minute), "bash", "-euo", "pipefail", "-c", commands)
		command.Dir = root
		command.Env = append(os.Environ(), "ANDROID_SERIAL="+phone.Serial)
		output, err := command.CombinedOutput()
		t.Logf("%s:\n%s", name, output)
		if err != nil {
			t.Errorf("%s: %v", name, err)
		}
		outputs[name] = string(output)
		switch name {
		case "open", "sleep-minute", "sleep-doze", "network", "airplane":
			answers(t, page)
		case "kill":
			page = pageOf(t, chat)
			answers(t, page)
		case "force-stop":
			// Where the app starts is TestStartAfterForceStop's: here the page of the process before may
			// still look alive.
			page = inChat(t)
		}
	}
	stillSignedIn(t)
	for name, want := range map[string]string{
		"sleep-doze": "IDLE", "kill": "ended", "result": "Výsledek zkoušky Lazurio App",
		"memory": "TOTAL PSS",
	} {
		if !strings.Contains(outputs[name], want) {
			t.Errorf("%s did not print %q", name, want)
		}
	}
	report := result(t)
	for _, section := range []string{"Návraty do App", "Spuštění App", "Změny sítě", "Ukončení App systémem nebo člověkem"} {
		if lastLine(report, section) == "" {
			t.Errorf("nothing under %s", section)
		}
	}
	t.Log(report)
}
