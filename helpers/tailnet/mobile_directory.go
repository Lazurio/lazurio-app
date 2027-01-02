//go:build lazurio_mobile

package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

// The person's networks as Lazurio Auth lists them (Auth, docs/network-directory-read.md), with the
// rules of the computer's app (docs/adr/0008, NetworkDirectory.ts and TailnetDirectory.ts there). A list
// is taken whole or not at all. Being listed grants nothing: the control server admits only members.

const (
	directoryScope  = "lazurio-network-directory"
	directorySchema = "lazurio.network-directory.v1"
	// appRegistrationField is Lazurio Auth's switch beside `networks`.
	appRegistrationField = "appRegistration"
	// networksAtMost is Lazurio Auth's own bound: 32 networks of Organizations and a personal one.
	networksAtMost = 33
)

// listedNetwork is a network the app joins.
type listedNetwork struct {
	Tailnet    string   `json:"tailnet"`
	ControlURL string   `json:"controlUrl"`
	Domains    []string `json:"domains"`
	// Lazurio's operator approves its devices, not an Organization's Admin.
	Personal bool `json:"personal,omitempty"`
}

func (l listedNetwork) equal(other listedNetwork) bool {
	return l.Tailnet == other.Tailnet && l.ControlURL == other.ControlURL && l.Personal == other.Personal &&
		slices.Equal(l.Domains, other.Domains)
}

// directory is one complete answer of Lazurio Auth.
type directory struct {
	// Sorted by name, each with the domains the app leads through it.
	networks []listedNetwork
	// Nil when the answer does not hold the switch.
	appRegistration json.RawMessage
}

// errNoDirectory is an answer that is no list; errListRefused one whose list the app does not take. No
// error names a network, because the log is not for the names of customers.
var (
	errNoDirectory = errors.New("no list of networks from Lazurio Auth")
	errListRefused = errors.New("the list of networks is refused")
)

// readDirectory reads the person's networks: one GET with the token only.
func (s *signIn) readDirectory(ctx context.Context) (directory, error) {
	session, _ := s.current(ctx)
	access, err := s.access(ctx, directoryScope)
	if errors.Is(err, errNoScope) && slices.Contains(s.offered(ctx), directoryScope) {
		// A sign-in from before the app asked for the list: only a new one has it.
		s.endsWithoutScope(session)
		return directory{}, errSignInAgain
	}
	if err != nil {
		return directory{}, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, s.issuer+"/lazurio-network-directory/networks", nil)
	if err != nil {
		return directory{}, err
	}
	request.Header.Set("Authorization", "Bearer "+access)
	// By hand, because Go's own reading of a struct takes a name in any case.
	var fields map[string]json.RawMessage
	status, _, err := s.ask(request, &fields)
	switch {
	case err != nil:
		return directory{}, err
	case status == http.StatusUnauthorized:
		return directory{}, errUnauthorized
	case status != http.StatusOK:
		return directory{}, errNoDirectory
	}
	return directoryOf(fields)
}

// directoryOf takes the answer's list, whole or not at all.
func directoryOf(fields map[string]json.RawMessage) (directory, error) {
	var schema string
	if json.Unmarshal(fields["schema"], &schema) != nil || schema != directorySchema {
		return directory{}, errNoDirectory
	}
	listed, err := networksOf(fields["networks"], false)
	if err != nil {
		return directory{}, err
	}
	if field, found := fields["personalNetworks"]; found {
		personal, err := networksOf(field, true)
		if err != nil {
			return directory{}, err
		}
		listed = append(listed, personal...)
	}
	if !acceptable(listed) {
		return directory{}, errListRefused
	}
	used := make([]listedNetwork, 0, len(listed))
	for _, network := range listed {
		if len(network.Domains) == 0 {
			// An Organization's network without zones has the one suffix of its control server. Any other
			// is left out, and keeps no network of the list out.
			suffix := controlServerSuffix(network.ControlURL)
			if network.Personal || suffix == "" {
				continue
			}
			network.Domains = []string{suffix}
		}
		used = append(used, network)
	}
	if overlapping(used) {
		return directory{}, errListRefused
	}
	slices.SortFunc(used, func(a, b listedNetwork) int { return strings.Compare(a.Tailnet, b.Tailnet) })
	return directory{networks: used, appRegistration: fields[appRegistrationField]}, nil
}

// networksOf reads one of the answer's two lists.
func networksOf(field json.RawMessage, personal bool) ([]listedNetwork, error) {
	var entries []map[string]json.RawMessage
	if json.Unmarshal(field, &entries) != nil || entries == nil {
		return nil, errNoDirectory
	}
	networks := make([]listedNetwork, 0, len(entries))
	for _, entry := range entries {
		network := listedNetwork{Personal: personal}
		if !textOf(entry["tailnet"], &network.Tailnet) || !textOf(entry["controlUrl"], &network.ControlURL) {
			return nil, errNoDirectory
		}
		if field, found := entry["domains"]; found {
			var domains []*string
			if json.Unmarshal(field, &domains) != nil || domains == nil || slices.Contains(domains, nil) {
				return nil, errNoDirectory
			}
			for _, domain := range domains {
				if name := normalizeDomain(*domain); !slices.Contains(network.Domains, name) {
					network.Domains = append(network.Domains, name)
				}
			}
			slices.Sort(network.Domains)
		}
		networks = append(networks, network)
	}
	return networks, nil
}

func textOf(field json.RawMessage, into *string) bool {
	return len(field) > 0 && field[0] == '"' && json.Unmarshal(field, into) == nil
}

var (
	// tailnetName is one plain component of a path, because it names the node's folder.
	tailnetName = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	// reservedName is a name of a device on Windows, which the computer's app refuses.
	reservedName = regexp.MustCompile(`^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$`)
	dnsLabel     = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	// controlServer is the only form from which a suffix is derived.
	controlServer = regexp.MustCompile(`^https://headscale\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.lazurio\.io$`)
)

// lazurioDomains are Lazurio's own. A network's names lie below one of them, never at the domain itself.
var lazurioDomains = []string{"lazurio.io", "lazurio.ai"}

// lazurioPages are Lazurio's own pages on the internet, which no network may take.
var lazurioPages = []string{"auth.lazurio.ai", "dashboard.lazurio.ai"}

func belowLazurio(name string) bool {
	if len(name) > 253 {
		return false
	}
	for label := range strings.SplitSeq(name, ".") {
		if !dnsLabel.MatchString(label) {
			return false
		}
	}
	return slices.ContainsFunc(lazurioDomains, func(domain string) bool { return strings.HasSuffix(name, "."+domain) })
}

// acceptable tells whether each network has a name and addresses the app may use, each network once.
func acceptable(networks []listedNetwork) bool {
	if len(networks) > networksAtMost {
		return false
	}
	names, servers := map[string]bool{}, map[string]bool{}
	for i := range networks {
		network := &networks[i]
		origin := originOf(network.ControlURL)
		control, err := url.Parse(origin)
		if origin == "" || err != nil || control.Port() != "" || !belowLazurio(control.Hostname()) ||
			!tailnetName.MatchString(network.Tailnet) || reservedName.MatchString(network.Tailnet) ||
			names[network.Tailnet] || servers[origin] {
			return false
		}
		names[network.Tailnet], servers[origin] = true, true
		network.ControlURL = origin
		for _, domain := range network.Domains {
			if !belowLazurio(domain) || slices.ContainsFunc(lazurioPages, func(page string) bool { return within(page, domain) }) {
				return false
			}
		}
	}
	return true
}

// controlServerSuffix is `<label>.lazurio.io` for the control server `https://headscale.<label>.lazurio.io`,
// or "" for any other form, so nothing is led anywhere by a guess.
func controlServerSuffix(controlURL string) string {
	if found := controlServer.FindStringSubmatch(originOf(controlURL)); found != nil {
		return found[1] + ".lazurio.io"
	}
	return ""
}

// within tells whether the name is the domain or lies below it.
func within(name, domain string) bool { return name == domain || strings.HasSuffix(name, "."+domain) }

// overlapping tells whether a name could belong to two of the networks. The app never picks one.
func overlapping(networks []listedNetwork) bool {
	for i, one := range networks {
		for _, other := range networks[:i] {
			for _, domain := range one.Domains {
				for _, taken := range other.Domains {
					if within(domain, taken) || within(taken, domain) {
						return true
					}
				}
			}
		}
	}
	return false
}
