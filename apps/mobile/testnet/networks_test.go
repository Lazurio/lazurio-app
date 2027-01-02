package testnet

import (
	"strings"
	"testing"
	"time"
)

// A person whose account has more networks than one, each with a control server of its own (docs/adr/0010,
// point 5), on both phones. What the library does in every other case is in its own tests.

const secondPage = "https://" + secondChat + "/"

// hasNetworks makes these the networks of the person's account from the next time the app asks.
func hasNetworks(person string, domains ...string) {
	network.Sites.Auth.Change(func(a *Auth) { a.networksOf[person] = domains })
}

// lists is how many times the app asked which networks the account has.
func lists() int {
	return len(network.Sites.Seen(func(r Request) bool {
		return r.Host == authHost && strings.HasSuffix(r.Path, "/lazurio-network-directory/networks")
	}))
}

// devices is where a network stood when a test began.
type devices struct {
	in        *Organization
	signIns   int64
	confirmed int
}

func devicesOf(in *Organization) devices {
	return devices{in: in, signIns: in.SignIns.Load(), confirmed: len(in.Registrations.Confirmed())}
}

// join waits until so many devices joined since then, each confirmed by the app for the person.
func (d devices) join(t *testing.T, people ...string) {
	t.Helper()
	eventually(t, 2*time.Minute, d.in.name+" has the phone", func() bool {
		return d.in.SignIns.Load() >= d.signIns+int64(len(people))
	})
	want := make([]Confirmation, 0, len(people))
	for _, person := range people {
		want = append(want, Confirmation{ByApp: true, Person: person})
	}
	confirmed(t, d.in, d.confirmed, want...)
}

// withBoth is a new person in both networks after their one sign-in.
func withBoth(t *testing.T) (first, second devices) {
	t.Helper()
	registrations(t, "true")
	hasNetworks(mine, domain, secondDomain)
	first, second = devicesOf(network.Organization), devicesOf(network.Second)
	openSignIn(t)
	first.join(t, mine)
	second.join(t, mine)
	showsTheOverview(t)
	return first, second
}

// shows opens the page and waits until the person sees it.
func shows(t *testing.T, address string) *Page {
	t.Helper()
	goesTo(t, address)
	page := pageOf(t, address)
	find(t, pageShown)
	return page
}

func TestNetworksOfANewPerson(t *testing.T) {
	windows := signsSoFar().inWindow
	first, second := withBoth(t)
	shows(t, secondPage)
	shows(t, chat)
	shows(t, secondPage)
	// All of it after one form, one window and no tap.
	if now := signsSoFar().inWindow; now != windows+1 {
		t.Errorf("the person saw %d forms", now-windows)
	}
	first.join(t, mine)
	second.join(t, mine)
	for _, in := range []*Organization{network.Organization, network.Second} {
		if seen := in.Registrations.browser.Load(); seen != 0 {
			t.Errorf("a browser asked %s %d times", in.name, seen)
		}
	}
	if folders := nodeFolders(t); len(folders) != 2 {
		t.Errorf("the app keeps the devices %v", folders)
	}
}

func TestNetworksAddedLater(t *testing.T) {
	registrations(t, "true")
	first, second := devicesOf(network.Organization), devicesOf(network.Second)
	openSignIn(t)
	first.join(t, mine)
	showsTheOverview(t)
	shows(t, chat)

	// The Overview is where a person learns of a new Organization.
	hasNetworks(mine, domain, secondDomain)
	goesTo(t, "https://"+overviewHost+"/")
	notified(t, "New connection: secondorganization")
	second.join(t, mine)
	shows(t, secondPage)
	shows(t, chat)
	first.join(t, mine)
}

func TestNetworksTakenAwayAndGivenBack(t *testing.T) {
	first, second := withBoth(t)
	shows(t, secondPage)

	hasNetworks(mine, domain)
	before := lists()
	shows(t, "https://"+overviewHost+"/")
	eventually(t, time.Minute, "the app asks for the networks", func() bool { return lists() > before })
	time.Sleep(3 * time.Second) // The node stops.
	goesTo(t, secondPage)
	find(t, "The page can’t be opened")
	phone.Picture(t.Context(), "no-such-network")
	tap(t, "Back to the Overview")
	showsTheOverview(t)
	shows(t, chat)

	// The same device, which its Admin approved already.
	hasNetworks(mine, domain, secondDomain)
	before = lists()
	shows(t, "https://"+overviewHost+"/")
	eventually(t, time.Minute, "the app asks for the networks", func() bool { return lists() > before })
	time.Sleep(3 * time.Second)
	shows(t, secondPage)
	first.join(t, mine)
	second.join(t, mine)
}

func TestNetworksOfAnotherAccount(t *testing.T) {
	first, second := withBoth(t)
	device := network.Second.phoneNode().Key
	folders := nodeFolders(t)

	hasNetworks("second", secondDomain)
	network.Sites.Auth.Change(func(a *Auth) { a.person = "second" })
	t.Cleanup(func() { network.Sites.Auth.Change(func(a *Auth) { a.person = mine }) })
	toPrivateSignedOut(t)
	signsInAgain(t)
	second.join(t, mine, "second")
	showsTheOverview(t)
	if network.Second.phoneNode().Key == device {
		t.Error("the other account has the device of the first")
	}
	shows(t, secondPage)
	goesTo(t, chat)
	find(t, "The page can’t be opened")
	first.join(t, mine)
	// Nothing of the first account's devices stays, and the one that is here is none of them.
	if now := nodeFolders(t); len(folders) != 2 || len(now) != 1 || !strings.HasPrefix(now[0], network.Second.name) {
		t.Errorf("the app kept the devices %v and keeps %v", folders, now)
	}
	tap(t, "Back to the Overview")
	showsTheOverview(t)
}

// Lazurio Auth is away while the app starts: the last list holds.
func TestNetworksWithoutLazurioAuth(t *testing.T) {
	first, second := withBoth(t)
	shows(t, chat)
	endApp(t)
	network.Sites.Auth.Change(func(a *Auth) { a.away = true })
	startsAt(t, chatHost)
	shows(t, secondPage)
	shows(t, chat)
	first.join(t, mine)
	second.join(t, mine)
}

// The second network's Admin takes the device out. The first one's page never hears of it, and the device
// comes back only by the person's tap, which then serves both networks.
func TestNetworksOneDisconnected(t *testing.T) {
	first, second := withBoth(t)
	page := shows(t, chat)
	network.Second.ExpirePhone()
	for range 5 {
		time.Sleep(2 * time.Second)
		absent(t, connectTitle)
		runIn(t, page, "return (await fetch('/still')).status")
	}
	goesTo(t, secondPage)
	find(t, connectTitle)
	phone.Picture(t.Context(), "one-disconnected")
	second.join(t, mine)

	network.ExpirePhone()
	asked++
	time.Sleep(3 * time.Second)
	first.join(t, mine)
	tap(t, "Connect")
	second.join(t, mine, mine)
	first.join(t, mine, mine)
	pageOf(t, secondPage)
	find(t, pageShown)
	shows(t, chat)
	if folders := nodeFolders(t); len(folders) != 2 {
		t.Errorf("the app keeps the devices %v", folders)
	}
}

// cameBy checks which network each of the requests for a sign-in to an Integration took.
func cameBy(t *testing.T, in *Organization, asked []IntegrationRequest) {
	t.Helper()
	for _, one := range asked {
		if one.Network != in.name {
			t.Errorf("%s came by the network %q, not by %s", one.Route, one.Network, in.name)
		}
	}
}

// A sign-in to an Integration comes back to the Environment whose page began it, each through its own
// network, whichever of them the person was in before.
func TestNetworksIntegrationComesBack(t *testing.T) {
	withBoth(t)
	service(t, "", time.Second)
	for _, at := range []*Organization{network.Second, network.Organization} {
		page := shows(t, "https://launchpad."+at.bob+"/integrations/app/clickup")
		session := connects(t, page)
		cameBy(t, at, goes(t, session, time.Minute, "start", "finish"))
		pageStays(t, page, session)
	}
}

// The build before this one knew one network, which was built into it. Its device goes on with the same
// approval, and the account's other network joins by itself.
func TestUpdateKeepsTheDevice(t *testing.T) {
	if *oldFile == "" {
		t.Skip("no earlier build: -old")
	}
	if network.SignIns.Load() > 0 {
		t.Fatal("run it alone: the earlier build has to sign in")
	}
	auth(t, func(*Auth) {})
	first, second := devicesOf(network.Organization), devicesOf(network.Second)
	update := installsEarlier(t)
	inChat(t)
	first.join(t, mine)
	device := network.phoneNode().Key

	hasNetworks(mine, domain, secondDomain)
	update()
	front(t)
	pageOf(t, chat)
	find(t, pageShown)
	second.join(t, mine)
	shows(t, secondPage)
	shows(t, chat)
	first.join(t, mine)
	if network.phoneNode().Key != device {
		t.Error("the device is another one")
	}
	if folders := nodeFolders(t); len(folders) != 2 {
		t.Errorf("the app keeps the devices %v", folders)
	}
}
