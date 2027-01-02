//go:build lazurio_mobile

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"tailscale.com/ipn"
)

// networksTable is packages/shared/networks/phone-cases.json.
type networksTable struct {
	Lists []struct {
		Name     string                     `json:"name"`
		Answer   map[string]json.RawMessage `json:"answer"`
		Networks []listedNetwork            `json:"networks"`
		Refused  bool                       `json:"refused"`
	} `json:"lists"`
	Accounts []accountCase `json:"accounts"`
}

type accountCase struct {
	Name      string              `json:"name"`
	Lists     map[string][]string `json:"lists"`
	Today     string              `json:"today"`
	Session   string              `json:"session"`
	Account   string              `json:"account"`
	Server    string              `json:"server"`
	Steps     []string            `json:"steps"`
	During    map[string]string   `json:"during"`
	Networks  map[string]string   `json:"networks"`
	Confirmed []string            `json:"confirmed"`
	Joined    []string            `json:"joined"`
	SignedOut bool                `json:"signedOut"`
	Problem   string              `json:"problem"`
	Devices   int                 `json:"devices"`
	Starts    int                 `json:"starts"`
	Owner     string              `json:"owner"`
	Kept      *int                `json:"kept"`
}

func networksCases(t *testing.T) (table networksTable) {
	t.Helper()
	data, err := os.ReadFile("../../packages/shared/networks/phone-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &table); err != nil {
		t.Fatal(err)
	}
	if len(table.Lists) == 0 || len(table.Accounts) == 0 {
		t.Fatal("no cases")
	}
	return table
}

func TestNetworksLists(t *testing.T) {
	for _, c := range networksCases(t).Lists {
		t.Run(c.Name, func(t *testing.T) {
			answer, err := directoryOf(c.Answer)
			if (err != nil) != c.Refused {
				t.Fatalf("refused: %v", err)
			}
			if !slices.EqualFunc(answer.networks, c.Networks, listedNetwork.equal) {
				t.Errorf("%+v, not %+v", answer.networks, c.Networks)
			}
		})
	}
}

func TestNetworksAccounts(t *testing.T) {
	defer func(before bool) { missingAllowed = before }(missingAllowed)
	missingAllowed = false
	for _, c := range networksCases(t).Accounts {
		t.Run(c.Name, func(t *testing.T) { synctest.Test(t, func(t *testing.T) { runAccountCase(t, c) }) })
	}
}

func runAccountCase(t *testing.T, c accountCase) {
	w := newWorld(t)
	w.lists, w.server = c.Lists, c.Server
	if c.Today != "" {
		w.today(c.Today)
	}
	if person := c.Session + c.Account; person != "" {
		w.person = person
		kept := session{Account: accountOf(person)}
		if c.Session != "" {
			kept.RefreshToken = "secret-refresh-" + person
			w.sessions[kept.RefreshToken] = person
		}
		earlier := newSignIn(w.library(), w, slog.New(slog.DiscardHandler))
		earlier.open(appKey)
		if err := earlier.keep(kept); err != nil {
			t.Fatal(err)
		}
	}
	w.start()
	synctest.Wait()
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
	got := map[string]string{}
	for _, one := range w.last.Networks {
		at := one.Node
		if one.Node == nodeWaits {
			at = strings.TrimSpace(one.Device.Step + " " + one.Device.Problem)
		}
		got[one.Name] = at
		if !slices.Equal(one.Domains, []string{one.Name + ".lazurio.io"}) {
			t.Errorf("%s has the domains %v", one.Name, one.Domains)
		}
	}
	if len(got) != len(c.Networks) {
		t.Errorf("the networks are %v, not %v", got, c.Networks)
	}
	for name, at := range c.Networks {
		if got[name] != at {
			t.Errorf("%s is %q, not %q", name, got[name], at)
		}
	}
	// What the app hears is what runs.
	if len(w.devices) != len(c.Networks) {
		t.Errorf("%d nodes run", len(w.devices))
	}
	confirmed := []string{}
	for _, one := range w.confirmed {
		confirmed = append(confirmed, one.network)
	}
	slices.Sort(confirmed)
	if !slices.Equal(confirmed, append([]string{}, c.Confirmed...)) {
		t.Errorf("confirmed %v, not %v", w.confirmed, c.Confirmed)
	}
	if !slices.Equal(w.notices, c.Joined) {
		t.Errorf("the person was told of %v, not %v", w.notices, c.Joined)
	}
	if w.last.SignedOut != c.SignedOut || w.last.Problem != c.Problem {
		t.Errorf("signed out %v with %q", w.last.SignedOut, w.last.Problem)
	}
	if c.Devices != 0 && len(w.joined) != c.Devices {
		t.Errorf("%d devices, not %d", len(w.joined), c.Devices)
	}
	if c.Starts != 0 && len(w.starts) != c.Starts {
		t.Errorf("the nodes started %d times", len(w.starts))
	}
	w.end()
	w.ownsNodes(c)
	w.finish()
}

// today leaves the one node the app had before it knew an account's networks, which is in its network.
func (w *world) today(network string) {
	w.t.Helper()
	folder := filepath.Join(w.dir, "node")
	w.leaveDevice(folder, appKey, "today", true)
	store, err := openSealedStore(folder, appKey)
	if err != nil {
		w.t.Fatal(err)
	}
	control := controlOf(network)
	if strings.Contains(network, "://") {
		control = network
	}
	profiles, _ := json.Marshal(map[string]any{"ab12": map[string]any{"ID": "ab12", "Key": "profile-ab12", "ControlURL": control}})
	if err := store.WriteState(ipn.KnownProfilesStateKey, profiles); err != nil {
		w.t.Fatal(err)
	}
}

// ownsNodes looks whose nodes lie on the phone: one account's, each with a key that only it has.
func (w *world) ownsNodes(c accountCase) {
	w.t.Helper()
	owner := c.Owner
	if owner == "" {
		owner = "first"
	}
	store, err := openSealedStore(filepath.Join(w.library(), signInDirectory), appKey)
	if err != nil {
		w.t.Fatal(err)
	}
	var saved savedNetworks
	if data, err := store.ReadState(networksKey); err == nil {
		if err := json.Unmarshal(data, &saved); err != nil {
			w.t.Fatal(err)
		}
	} else if len(c.Steps) > 0 {
		w.t.Error("nothing is kept")
	}
	if len(saved.Keys) > 0 && saved.Owner != accountOf(owner) {
		w.t.Error("the networks belong to another account")
	}
	accounts, _ := os.ReadDir(filepath.Join(w.library(), networksDirectory))
	for _, account := range accounts {
		if account.Name() != accountOf(owner)[:16] {
			w.t.Errorf("a folder of another account stays: %s", account.Name())
			continue
		}
		folders, _ := os.ReadDir(filepath.Join(w.library(), networksDirectory, account.Name()))
		for _, folder := range folders {
			if saved.Keys[folder.Name()] == nil {
				w.t.Errorf("the node %s has no key", folder.Name())
			}
		}
		if c.Kept != nil && len(folders) != *c.Kept {
			w.t.Errorf("%d nodes are kept", len(folders))
		}
	}
	seen := [][]byte{}
	for _, key := range saved.Keys {
		if slices.ContainsFunc(seen, func(other []byte) bool { return bytes.Equal(key, other) }) {
			w.t.Error("two networks share a key")
		}
		seen = append(seen, key)
	}
	if c.Today != "" && len(c.Steps) > 0 {
		if _, err := os.Stat(filepath.Join(w.dir, "node")); !errors.Is(err, os.ErrNotExist) {
			w.t.Errorf("the earlier node is still in its old place (%v)", err)
		}
	}
}

// The app takes today's node over by what tailscale itself wrote into its state.
func TestNetworksReadTheControlServerOfAState(t *testing.T) {
	control := startSignInControl(t)
	folder := filepath.Join(t.TempDir(), "example")
	node := startSignInNode(t, control, folder)
	if !control.CompleteAuth(node.until(t, "an address", withAddress).GetNeedsLogin().GetLoginUrl()) {
		t.Fatal("the control server does not know the address")
	}
	node.until(t, "that it runs", isRunning)
	node.nodes.Close()
	if got := controlOfState(folder, validRequest().GetStateKey()); got != control.HTTPTestServer.URL {
		t.Errorf("the state is of %q", got)
	}
	if got := controlOfState(folder, bytes.Repeat([]byte{9}, stateKeySize)); got != "" {
		t.Errorf("with another key it is of %q", got)
	}
}

// A page does not wait for a node that only the person can bring in.
func TestNobodyWaitsForANodeThatWaitsForThePerson(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := newWorld(t)
		w.lists["first"] = []string{testNetwork, "second-org"}
		w.before("first", []string{testNetwork}, false, true)
		w.start()
		synctest.Wait()
		account := w.app.networks
		if !account.waitsForPerson(testNetwork) || account.waitsForPerson("second-org") || account.waitsForPerson("third-org") {
			t.Error("the wrong nodes wait for the person")
		}
		w.do("tap")
		synctest.Wait()
		if account.waitsForPerson(testNetwork) {
			t.Error("a node that is in waits for the person")
		}
		time.Sleep(time.Second)
		w.finish()
	})
}

// What the app hears decides which names the web view asks by way of the proxy. One that is missing for a
// moment would be asked past the network, and its page would not learn the new proxy's password.
func TestNetworksAreNamedWholeWhileTheyStart(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		both := []string{testNetwork, "second-org"}
		w := newWorld(t)
		w.lists["first"] = both
		w.before("first", both, true, true)
		whole := func(when string) {
			t.Helper()
			synctest.Wait()
			w.mu.Lock()
			defer w.mu.Unlock()
			if len(w.heard) == 0 {
				t.Errorf("%s the app hears nothing", when)
			}
			for _, event := range w.heard {
				var named []string
				for _, network := range event.Networks {
					named = append(named, network.Name)
				}
				if !slices.Equal(slices.Sorted(slices.Values(named)), slices.Sorted(slices.Values(both))) {
					t.Errorf("%s the app hears of %q alone", when, named)
				}
			}
			w.heard = nil
		}
		w.start()
		whole("at the start")
		w.app.networks.again("second-org", true)
		whole("when one starts anew")
		time.Sleep(time.Second)
		w.finish()
	})
}

// A person walks between pages faster than the list changes, so Lazurio Auth is not asked for each.
func TestNetworksAreReadOnceForPagesWithinMoments(t *testing.T) {
	now := time.Now()
	account := newNetworks(nil, slog.New(slog.DiscardHandler))
	account.now = func() time.Time { return now }
	account.lastRead = now.Add(-readApart / 2)
	account.readForPage()
	if wait := account.readAt.Sub(now); wait != readApart/2 {
		t.Errorf("the list is read in %s", wait)
	}
	account.lastRead = now.Add(-readApart)
	account.readForPage()
	if wait := account.readAt.Sub(now); wait != 0 {
		t.Errorf("the list is read in %s", wait)
	}
}
