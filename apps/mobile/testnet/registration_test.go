package testnet

import (
	"testing"
	"time"
)

// The phone registers its own device (docs/adr/0011, docs/adr/0010, point 5), on both phones. The rules
// are in packages/shared/registration/phone-cases.json; here the whole app goes the way.

// registrations sets the control server and Lazurio Auth up for a test and starts it with an app that
// was never on this phone.
func registrations(t *testing.T, registers string) {
	t.Helper()
	auth(t, func(a *Auth) { a.registers, a.person = registers, mine })
	// A browser still signed in would show no form.
	network.Sites.Auth.EndSessions()
	network.Registrations.browser.Store(0)
	t.Cleanup(func() {
		network.Registrations.Change(func(r *Registrations) {
			if r.held != nil {
				close(r.held)
			}
			r.held, r.loses = nil, false
		})
	})
	emptied(t)
}

// confirmations checks who confirmed the device since the test began.
func confirmations(t *testing.T, before int, want ...Confirmation) {
	t.Helper()
	confirmed(t, network.Organization, before, want...)
}

func confirmed(t *testing.T, at *Organization, before int, want ...Confirmation) {
	t.Helper()
	got := at.Registrations.Confirmed()[before:]
	if len(got) != len(want) {
		t.Fatalf("confirmed %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("confirmed %+v, want %+v", got, want)
		}
	}
}

// joins waits until the phone is in the network once more than before.
func joins(t *testing.T, before int64) {
	t.Helper()
	eventually(t, 2*time.Minute, "the phone in the network", func() bool { return network.SignIns.Load() == before+1 })
}

// showsTheChat is where the person was before the phone left the network.
func showsTheChat(t *testing.T) {
	t.Helper()
	pageOf(t, chat)
	find(t, pageShown)
}

// showsTheOverview is what a person sees right after the sign-in.
func showsTheOverview(t *testing.T) {
	t.Helper()
	pageOf(t, "https://"+overviewHost+"/")
	find(t, pageShown)
}

const (
	connectTitle = "Connect to Lazurio"
	mine         = "first"
)

func TestRegisterByItself(t *testing.T) {
	registrations(t, "true")
	before, signIns := len(network.Registrations.Confirmed()), network.SignIns.Load()
	openSignIn(t)
	joins(t, signIns)
	showsTheOverview(t)
	confirmations(t, before, Confirmation{ByApp: true, Person: mine})
	// The person saw no page of the control server, in no browser.
	if seen := network.Registrations.browser.Load(); seen != 0 {
		t.Errorf("a browser asked the control server %d times", seen)
	}

	// While no Environment answers, the person can compare the device with what the Admin sees.
	page := inChat(t)
	leave(t, page, "location.href = 'https://"+downHost+"/'")
	find(t, "Can’t connect")
	find(t, codeOf(network.phoneNode()))
	phone.Picture(t.Context(), "registered")
	tap(t, "Back to the Overview")
	showsTheOverview(t)
}

func TestRegisterWithTheSwitchOff(t *testing.T) {
	registrations(t, "false")
	before, signIns := len(network.Registrations.Confirmed()), network.SignIns.Load()
	openSignIn(t)
	// The Overview is in no network, so it needs no device in one.
	showsTheOverview(t)
	goesTo(t, chat)
	find(t, "Finish it in the browser")
	phone.Picture(t.Context(), "switched-off")
	confirmations(t, before)
	opensWindow(t, "Open in the browser")
	joins(t, signIns)
	// The window closes and the page opens, both by themselves.
	pageOf(t, chat)
	find(t, pageShown)
	confirmations(t, before, Confirmation{ByApp: false, Person: mine})
}

// held lets the person sign in and stops the app's way right before the confirmation.
func held(t *testing.T) {
	t.Helper()
	network.Registrations.Change(func(r *Registrations) { r.held = make(chan struct{}) })
	asked := network.Registrations.atCallback.Load()
	openSignIn(t)
	eventually(t, 2*time.Minute, "the app on its way", func() bool { return network.Registrations.atCallback.Load() > asked })
}

func released() {
	network.Registrations.Change(func(r *Registrations) {
		close(r.held)
		r.held = nil
	})
}

func TestRegisterAfterTheAppEndedInTheMiddle(t *testing.T) {
	registrations(t, "true")
	before, signIns := len(network.Registrations.Confirmed()), network.SignIns.Load()
	held(t)
	endApp(t)
	released()
	front(t)
	showsTheOverview(t)
	goesTo(t, chat)
	find(t, connectTitle)
	phone.Picture(t.Context(), "connect")
	time.Sleep(10 * time.Second)
	confirmations(t, before)
	tap(t, "Connect")
	joins(t, signIns)
	showsTheChat(t)
	confirmations(t, before, Confirmation{ByApp: true, Person: mine})
}

func TestRegisterOnlyInFront(t *testing.T) {
	registrations(t, "true")
	before, signIns := len(network.Registrations.Confirmed()), network.SignIns.Load()
	held(t)
	home(t)
	time.Sleep(3 * time.Second)
	released()
	time.Sleep(10 * time.Second)
	confirmations(t, before)
	front(t)
	// Without a tap: it is still the run that made this device.
	joins(t, signIns)
	showsTheOverview(t)
	confirmations(t, before, Confirmation{ByApp: true, Person: mine})
}

func TestRegisterWithALostAnswer(t *testing.T) {
	registrations(t, "true")
	before, signIns := len(network.Registrations.Confirmed()), network.SignIns.Load()
	network.Registrations.Change(func(r *Registrations) { r.loses = true })
	openSignIn(t)
	joins(t, signIns)
	showsTheOverview(t)
	confirmations(t, before, Confirmation{ByApp: true, Person: mine})

	// The app cannot tell whose account it was, says so and starts over with a new device.
	first := network.phoneNode().Key
	page := inChat(t)
	leave(t, page, "location.href = 'https://"+downHost+"/'")
	find(t, "The app cannot tell whose account")
	phone.Picture(t.Context(), "account-unknown")
	asked++
	tap(t, "Start over")
	joins(t, signIns+1)
	eventually(t, 40*time.Second, "another device", func() bool { return network.phoneNode().Key != first })
	confirmations(t, before, Confirmation{ByApp: true, Person: mine}, Confirmation{ByApp: true, Person: mine})
}

// An Admin takes the device out of the network, while the app runs and while it is closed.
func TestRegisterAgainOnlyByATap(t *testing.T) {
	registrations(t, "true")
	signIns := network.SignIns.Load()
	openSignIn(t)
	joins(t, signIns)
	inChat(t)
	before := len(network.Registrations.Confirmed())

	network.ExpirePhone()
	asked++
	find(t, connectTitle)
	endApp(t)
	front(t)
	find(t, connectTitle)
	time.Sleep(20 * time.Second)
	confirmations(t, before)
	tap(t, "Connect")
	joins(t, signIns+1)
	showsTheChat(t)

	endApp(t)
	network.RemovePhone()
	asked++
	front(t)
	find(t, connectTitle)
	time.Sleep(20 * time.Second)
	confirmations(t, before, Confirmation{ByApp: true, Person: mine})
	tap(t, "Connect")
	joins(t, signIns+2)
	showsTheChat(t)
	confirmations(t, before, Confirmation{ByApp: true, Person: mine}, Confirmation{ByApp: true, Person: mine})
	stillSignedIn(t)
}

// Another person signs in before the first one's networks are known: the device joins those of the second
// one, and under their account.
func TestRegisterWithAnotherAccount(t *testing.T) {
	registrations(t, "true")
	before, signIns := len(network.Registrations.Confirmed()), network.SignIns.Load()
	network.Sites.Auth.Change(func(a *Auth) { a.listless = true })
	openSignIn(t)
	find(t, "Try again")
	network.Sites.Auth.EndSessions()
	network.Sites.Auth.Change(func(a *Auth) { a.listless, a.person = false, "second" })
	t.Cleanup(func() {
		network.Sites.Auth.EndSessions()
		network.Sites.Auth.Change(func(a *Auth) { a.listless, a.person = false, mine })
	})
	// The app tries again by itself and finds the session ended.
	find(t, "Sign in to Lazurio")
	openSignIn(t)
	joins(t, signIns)
	showsTheOverview(t)
	confirmations(t, before, Confirmation{ByApp: true, Person: "second"})
}

// Nothing of a registration is left where others could read it.
func TestRegisterLeavesNoTrace(t *testing.T) {
	registrations(t, "true")
	signIns := network.SignIns.Load()
	openSignIn(t)
	joins(t, signIns)
	showsTheOverview(t)
	for _, secret := range []string{"hskey-authreq", "headscale_register_confirm", authCookie} {
		if found := kept(t, secret); found != "" {
			t.Errorf("the app keeps %q in %s", secret, found)
		}
	}
}
