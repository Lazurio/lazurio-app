//go:build lazurio_mobile

package main

import (
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"runtime/debug"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
)

const (
	testControl = "headscale.example-org.lazurio.io"
	testAuth    = "auth.lazurio.ai"
)

// registrationCase is one of packages/shared/registration/phone-cases.json.
type registrationCase struct {
	Name           string            `json:"name"`
	Node           string            `json:"node"`
	Session        bool              `json:"session"`
	Switch         *string           `json:"switch"`
	Server         string            `json:"server"`
	Steps          []string          `json:"steps"`
	During         map[string]string `json:"during"`
	Confirmed      int               `json:"confirmed"`
	Runs           bool              `json:"runs"`
	Step           string            `json:"step"`
	Problem        string            `json:"problem"`
	Personal       bool              `json:"personal"`
	AccountUnknown bool              `json:"accountUnknown"`
	Account        string            `json:"account"`
	Opened         int               `json:"opened"`
}

func registrationCases(t *testing.T) []registrationCase {
	t.Helper()
	data, err := os.ReadFile("../../packages/shared/registration/phone-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Registrations []registrationCase `json:"registrations"`
	}
	if err := json.Unmarshal(data, &table); err != nil {
		t.Fatal(err)
	}
	if len(table.Registrations) == 0 {
		t.Fatal("no cases")
	}
	return table.Registrations
}

func TestRegistrationCases(t *testing.T) {
	defer func(before bool) { missingAllowed = before }(missingAllowed)
	missingAllowed = false
	for _, c := range registrationCases(t) {
		t.Run(c.Name, func(t *testing.T) { synctest.Test(t, func(t *testing.T) { runRegistrationCase(t, c) }) })
	}
}

func runRegistrationCase(t *testing.T, c registrationCase) {
	w := newWorld(t)
	w.server = c.Server
	w.lists["first"], w.lists["second"] = []string{testNetwork}, []string{testNetwork}
	if c.Switch != nil {
		w.allow = *c.Switch
	}
	// What an earlier run of the app left: the account, its list and the device.
	if c.Node != "new" {
		w.before("first", []string{testNetwork}, c.Node == "ran", c.Node == "ran" || c.Session)
	}
	w.start()
	synctest.Wait()
	w.fromApp = nil
	for step, event := range c.During {
		w.during[step] = event
	}
	for _, step := range c.Steps {
		w.do(step)
		w.settle()
	}

	if len(w.during) > 0 {
		t.Errorf("never came: %v", w.during)
	}
	if len(w.confirmed) != c.Confirmed {
		t.Errorf("%d confirmations, not %d", len(w.confirmed), c.Confirmed)
	}
	want := deviceEvent{Step: c.Step, Problem: c.Problem, Personal: c.Personal && !c.Runs}
	if c.Runs {
		want = deviceEvent{
			Name: "lazurio-app-phone", Address: "100.64.0.7", Code: deviceCodeOf(w.keyOf(testNetwork)), Personal: c.Personal, AccountUnknown: c.AccountUnknown,
		}
	}
	if seen := w.device(testNetwork); seen != want {
		t.Errorf("the app hears %+v, not %+v", seen, want)
	}
	if c.Account != "" && w.confirmed[len(w.confirmed)-1].person != c.Account {
		t.Errorf("confirmed %+v", w.confirmed)
	}
	if addresses := w.addressesOut(); addresses != c.Opened {
		t.Errorf("the device's address left the app %d times, not %d", addresses, c.Opened)
	}
	w.finish()
}

func TestRegistrationAddresses(t *testing.T) {
	const control = "https://" + testControl
	id := "hskey-authreq-" + strings.Repeat("aB_-", 6)
	for _, address := range []string{control + "/register/" + id, control + ":443/register/" + id} {
		if registrationOf(address, control) != id || registrationOf(address, control+"/") != id {
			t.Errorf("%s is refused", address)
		}
	}
	for _, address := range []string{
		"", control, control + "/register/", control + "/auth/" + id, control + "/register/" + id + "/", control + "/register/" + id + "?",
		control + "/register/" + id + "#", control + "/register/" + id + "x", control + "/register/" + id[:len(id)-1],
		control + "/register/confirm/" + id, control + "//register/" + id, control + "/x/../register/" + id,
		control + "/register/%68" + id[1:], control + ":8443/register/" + id, "http://" + testControl + "/register/" + id,
		"https://person@" + testControl + "/register/" + id, control + ".example.com/register/" + id,
		"https://other.example.com/register/" + id,
	} {
		if registrationOf(address, control) != "" {
			t.Errorf("%s is taken", address)
		}
	}
	for _, server := range []string{"", "http://" + testControl, control + "/x", control + "?x", "https://person@" + testControl} {
		if registrationOf(control+"/register/"+id, server) != "" {
			t.Errorf("the control server %q is taken", server)
		}
	}
}

// Only the trial's own file takes a missing switch as allowed: the real app is built without its tag.
func TestRegistrationExceptionIsTheTrialsAlone(t *testing.T) {
	tags := builtWith(t)
	if missingAllowed != slices.Contains(tags, "lazurio_trial") {
		t.Errorf("a missing switch allows a registration: %v, built with %v", missingAllowed, tags)
	}
}

// builtWith are the build tags of this very test.
func builtWith(t *testing.T) []string {
	t.Helper()
	info, ok := debug.ReadBuildInfo()
	if !ok {
		t.Fatal("no information of the build")
	}
	for _, setting := range info.Settings {
		if setting.Key == "-tags" {
			return strings.Split(setting.Value, ",")
		}
	}
	return nil
}

func TestRegistrationSwitch(t *testing.T) {
	for value, allowed := range map[string]bool{"true": true, "false": false, `"true"`: false, "1": false, "null": false, "{}": false, "TRUE": false} {
		for _, missing := range []bool{true, false} {
			if registrationAllowed(json.RawMessage(value), missing) != allowed {
				t.Errorf("%s with missing %v", value, missing)
			}
		}
	}
	if registrationAllowed(nil, false) || !registrationAllowed(nil, true) {
		t.Error("a missing switch")
	}
}

// The code is the one the desktop app and the Admin's page show (docs/adr/0011, point 7).
func TestDeviceCode(t *testing.T) {
	// The shared example of every side: a key of 32 bytes 0x01.
	if code := deviceCodeOf("nodekey:" + strings.Repeat("01", 32)); code != "59BH-A1AX" {
		t.Errorf("code %q", code)
	}
	for _, key := range []string{
		"", "nodekey:", "nodekey:" + strings.Repeat("01", 31), "nodekey:" + strings.Repeat("01", 33), "NODEKEY:" + strings.Repeat("01", 32),
		"mkey:" + strings.Repeat("01", 32), "nodekey:" + strings.Repeat("0A", 32), "nodekey:" + strings.Repeat("01", 32) + "\n",
	} {
		if deviceCodeOf(key) != "" {
			t.Errorf("%q has a code", key)
		}
	}
}

func TestRegistrationStoreIsEmptyAfterUse(t *testing.T) {
	store := newRegistrationStore(http.DefaultTransport)
	auth, _ := url.Parse(lazurioAuthIssuer + "/")
	store.client.Jar.SetCookies(auth, []*http.Cookie{{Name: "KEYCLOAK_IDENTITY", Value: "secret"}}) //nolint:gosec // Never sent.
	jar := store.client.Jar
	if len(jar.Cookies(auth)) != 1 {
		t.Fatal("the store keeps nothing")
	}
	other := newRegistrationStore(http.DefaultTransport)
	if len(other.client.Jar.Cookies(auth)) != 0 {
		t.Error("two registrations share their cookies")
	}
	store.clear()
	if store.client != nil || store.confirms != nil {
		t.Error("the store keeps its cookies")
	}
}
