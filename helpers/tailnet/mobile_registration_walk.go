//go:build lazurio_mobile

package main

import (
	"context"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// One registration of the phone's own node, followed by hand (docs/adr/0011, points 1, 4 and 5): the
// control server's page of the node, Lazurio Auth, back to the control server, and its confirmation.
// Every address is checked before anything goes there, and no redirect is followed by itself.

const (
	registerPath = "/register/"
	confirmPath  = "/register/confirm/"
	callbackPath = "/oidc/callback"
	// confirmCookie is Headscale's cookie and form field that tie the confirmation to the client that
	// signed in.
	confirmCookie = "headscale_register_confirm"

	stepWithin = 20 * time.Second
)

// registrationID is Headscale's form of a registration's id. `/auth/<id>` on the same host approves an
// SSH check and is no registration.
var registrationID = regexp.MustCompile(`^hskey-authreq-[A-Za-z0-9_-]{24}$`)

// originOf gives the origin of a control server, or "" for an address that is not a bare HTTPS origin.
func originOf(controlURL string) string {
	control, err := url.Parse(controlURL)
	if err != nil || control.Scheme != "https" || control.Host == "" || !plain(control) ||
		(control.Path != "" && control.Path != "/") || control.RawQuery != "" || control.ForceQuery {
		return ""
	}
	return "https://" + hostOf(control)
}

// hostOf gives the host as a browser compares it: in lower case and without the usual port.
func hostOf(address *url.URL) string {
	return strings.TrimSuffix(strings.ToLower(address.Host), ":443")
}

func plain(address *url.URL) bool { return address.User == nil && address.Fragment == "" }

// registrationOf gives the id of the node's registration when the address is one of its own control
// server and of that form alone: nothing before it or after it. No other address is followed, opened or
// given to anybody.
func registrationOf(address, controlURL string) string {
	origin := originOf(controlURL)
	parsed, err := url.Parse(address)
	if origin == "" || err != nil || parsed.Scheme != "https" || "https://"+hostOf(parsed) != origin ||
		strings.ContainsAny(address, "@?#") {
		return ""
	}
	id, ours := strings.CutPrefix(parsed.EscapedPath(), registerPath)
	if !ours || !registrationID.MatchString(id) {
		return ""
	}
	return id
}

// registrationStore holds the cookies of one registration in one network, in memory only. It is never
// used twice: no server of one network can set a cookie that another one gets, and what an earlier
// registration left could not answer for this one.
type registrationStore struct {
	client *http.Client
	// The confirmation's cookies as they came, with their host: the jar does not tell for whom it keeps one.
	confirms []*http.Cookie
}

func newRegistrationStore(transport http.RoundTripper) *registrationStore {
	jar, _ := cookiejar.New(nil) // It never fails.
	return &registrationStore{client: &http.Client{
		Jar: jar, Transport: transport, Timeout: stepWithin,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

// clear empties the store, which then takes no request any more.
func (s *registrationStore) clear() {
	s.client.CloseIdleConnections()
	s.client, s.confirms = nil, nil
}

// send gives the answer's status and where it leads, as a whole address, or a status of 0 without an
// answer.
func (s *registrationStore) send(request *http.Request) (int, *url.URL) {
	response, err := s.client.Do(request)
	if err != nil {
		return 0, nil
	}
	defer func() { _ = response.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 1<<20))
	for _, cookie := range response.Cookies() {
		if cookie.Name == confirmCookie {
			s.confirms = append(s.confirms, cookie)
		}
	}
	location, err := response.Location()
	if err != nil {
		return response.StatusCode, nil
	}
	return response.StatusCode, location
}

// walkEnd says how a registration ended. Only walkConfirmed, a 200 to the app's own confirmation, is a
// success, and only once the node runs too (mobile_registration.go).
type walkEnd string

const (
	walkConfirmed walkEnd = "confirmed"
	// walkRefused is never worth another try by itself: a wrong address, account or answer.
	walkRefused walkEnd = "refused"
	// walkFailed met nothing but the network: worth another try.
	walkFailed walkEnd = "failed"
	// walkUnanswered sent the confirmation and got no answer.
	walkUnanswered walkEnd = "unanswered"
	// walkStopped found right before the confirmation that it is not to go out.
	walkStopped walkEnd = "stopped"
)

type walkResult struct {
	end          walkEnd
	step, reason string // For the log: words of this file, never an address.
	status       int
	// Lazurio Auth no longer takes the session.
	signIn bool
	// The confirmation went out, so the control server may have taken it.
	sent bool
}

// registrationWalk is what one registration needs.
type registrationWalk struct {
	controlURL string
	address    string
	// Lazurio Auth's authorization endpoint.
	authorization string
	store         *registrationStore
	// handOver has Lazurio Auth set the session's cookies in the store.
	handOver func(context.Context) walkResult
	// beforeConfirmation is asked at the last moment: why the confirmation must not go out, or "", after
	// which the permission is spent.
	beforeConfirmation func() string
}

func (w registrationWalk) run(ctx context.Context) walkResult {
	id := registrationOf(w.address, w.controlURL)
	if id == "" {
		return walkResult{end: walkRefused, step: "register", reason: "another-address"}
	}
	origin := originOf(w.controlURL)
	confirmation := origin + confirmPath + id

	if handed := w.handOver(ctx); handed.end != "" {
		return handed
	}
	authorization, ended := w.redirect(ctx, "register", origin+registerPath+id)
	if ended.end != "" {
		return ended
	}
	state, why := authorizationRefusal(authorization, w.authorization, origin)
	if why != "" {
		return walkResult{end: walkRefused, step: "register", reason: why}
	}
	callback, ended := w.redirect(ctx, "authorization", authorization.String())
	if ended.end != "" {
		return ended
	}
	if why := callbackRefusal(callback, origin, state); why != "" {
		return walkResult{end: walkRefused, step: "authorization", reason: why}
	}
	confirm, ended := w.redirect(ctx, "callback", callback.String())
	if ended.end != "" {
		return ended
	}
	if confirm.String() != confirmation {
		return walkResult{end: walkRefused, step: "callback", reason: "another-address"}
	}
	value, why := w.store.confirmation(confirmPath + id)
	if why != "" {
		return walkResult{end: walkRefused, step: "cookie", reason: why}
	}

	// From here on the app may leave the front without breaking the request off.
	if ctx.Err() != nil {
		return walkResult{end: walkFailed, step: "confirmation"}
	}
	request, err := http.NewRequestWithContext(context.WithoutCancel(ctx), http.MethodPost, confirmation,
		strings.NewReader(url.Values{confirmCookie: {value}}.Encode()))
	if err != nil {
		return walkResult{end: walkRefused, step: "confirmation", reason: "another-address"}
	}
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if why := w.beforeConfirmation(); why != "" {
		return walkResult{end: walkStopped, step: "confirmation", reason: why}
	}
	status, _ := w.store.send(request)
	switch {
	case status == http.StatusOK:
		return walkResult{end: walkConfirmed, status: status, sent: true}
	case status == 0 || status >= http.StatusInternalServerError:
		return walkResult{end: walkUnanswered, step: "confirmation", status: status, sent: true}
	default:
		return walkResult{end: walkRefused, step: "confirmation", reason: "answer", status: status, sent: true}
	}
}

// redirect asks for an address that has to answer with a redirect and gives where it leads.
func (w registrationWalk) redirect(ctx context.Context, step, address string) (*url.URL, walkResult) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, walkResult{end: walkRefused, step: step, reason: "another-address"}
	}
	status, location := w.store.send(request)
	switch {
	case status == 0 || status >= http.StatusInternalServerError:
		return nil, walkResult{end: walkFailed, step: step, status: status}
	case (status != http.StatusFound && status != http.StatusSeeOther) || location == nil:
		// Lazurio Auth answers its sign-in page where the session it was handed does not count.
		return nil, walkResult{end: walkRefused, step: step, reason: "answer", status: status, signIn: step == "authorization"}
	}
	return location, walkResult{}
}

// confirmation gives the value of the one cookie for the path, or why there is none: it has to be the
// only one of its name, set by exactly this host for exactly this path.
func (s *registrationStore) confirmation(path string) (value, why string) {
	if len(s.confirms) != 1 {
		return "", "not-one"
	}
	cookie := s.confirms[0]
	if cookie.Domain != "" || cookie.Path != path || !cookie.Secure || cookie.Value == "" {
		return "", "another"
	}
	return cookie.Value, ""
}

// sameEndpoint tells whether the address is the endpoint, whatever its query.
func sameEndpoint(address *url.URL, endpoint string) bool {
	wanted, err := url.Parse(endpoint)
	return err == nil && address.Scheme == "https" && plain(address) &&
		hostOf(address) == hostOf(wanted) && address.EscapedPath() == wanted.EscapedPath()
}

// single reads a query in which no parameter comes twice.
func single(address *url.URL) (url.Values, bool) {
	query, err := url.ParseQuery(address.RawQuery)
	if err != nil {
		return nil, false
	}
	for _, values := range query {
		if len(values) != 1 {
			return nil, false
		}
	}
	return query, true
}

// authorizationRefusal says why the control server's redirect to Lazurio Auth is refused, or gives its
// state: anywhere but its authorization endpoint, any parameter twice, or a return anywhere but to this
// control server.
func authorizationRefusal(address *url.URL, endpoint, origin string) (state, why string) {
	if !sameEndpoint(address, endpoint) {
		return "", "another-address"
	}
	query, once := single(address)
	mode := query.Get("response_mode")
	switch {
	case !once:
		return "", "parameter-twice"
	case query.Get("redirect_uri") != origin+callbackPath:
		return "", "another-return"
	case query.Get("client_id") == "" || query.Get("state") == "":
		return "", "parameter-missing"
	case query.Get("response_type") != "code":
		return "", "response-type"
	// They would replace the parameters checked above, or the way the answer comes back.
	case query.Has("request") || query.Has("request_uri"):
		return "", "request-object"
	case query.Has("response_mode") && mode != "query":
		return "", "response-mode"
	}
	return query.Get("state"), ""
}

// callbackRefusal says why Lazurio Auth's answer is not followed.
func callbackRefusal(address *url.URL, origin, state string) string {
	if !sameEndpoint(address, origin+callbackPath) {
		return "another-address"
	}
	query, once := single(address)
	switch {
	case !once:
		return "parameter-twice"
	case query.Has("error"):
		return "auth-error"
	case query.Get("code") == "" || query.Get("state") != state:
		return "another-answer"
	}
	return ""
}
