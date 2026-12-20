package server

import (
	"context"
	"fmt"
	"net/http"
	"net/netip"
	"sort"
	"time"

	"unbound-dashboard/internal/pihole"
)

type mapLocation struct {
	Lat      float64  `json:"lat"`
	Lon      float64  `json:"lon"`
	City     string   `json:"city"`
	Region   string   `json:"region"`
	Country  string   `json:"country"`
	CC       string   `json:"cc"`
	Kind     string   `json:"kind"` // "allowed" or "blocked" (would have gone here)
	Domains  int      `json:"domains"`
	Requests int      `json:"requests"` // Pi-hole requests for those names; 0 without Pi-hole
	IPs      int      `json:"ips"`
	Examples []string `json:"examples"` // busiest (or most recently seen) first
	// Which devices asked for the names here, busiest first (capped);
	// empty without Pi-hole.
	Devices []mapLocDevice `json:"devices"`
}

// mapLocDevice is one device's requests for a location's names.
type mapLocDevice struct {
	IP string `json:"ip"`
	N  int    `json:"n"`
}

type mapCountry struct {
	CC      string `json:"cc"`
	Name    string `json:"name"`
	Domains int    `json:"domains"`
}

// mapName places one name, so the request log can open it on the map.
type mapName struct {
	Domain string  `json:"domain"`
	Lat    float64 `json:"lat"`
	Lon    float64 `json:"lon"`
	Kind   string  `json:"kind"`
}

type mapDevice struct {
	IP   string `json:"ip"`
	Name string `json:"name"`
}

type mapResponse struct {
	Range     string        `json:"range"`
	GeoReady  bool          `json:"geoReady"`
	Pihole    bool          `json:"pihole"`    // names and kinds come from Pi-hole's log
	Filter    string        `json:"filter"`    // all, allowed or blocked
	Client    string        `json:"client"`    // one device's address, or ""
	Domains   int           `json:"domains"`   // distinct names in range (after filters)
	Located   int           `json:"located"`   // names with at least one located address
	IPs       int           `json:"ips"`       // distinct addresses
	Locations []mapLocation `json:"locations"` // most names first
	Countries []mapCountry  `json:"countries"` // most names first
	Names     []mapName     `json:"names"`     // located names, busiest first (capped)
	Devices   []mapDevice   `json:"devices"`   // for the device filter; empty without Pi-hole
	Home      *Home         `json:"home"`      // where the arcs start; null if unknown
}

const (
	maxExamples  = 8
	maxLocDevs   = 6
	maxLocations = 500
	maxNames     = 2000
)

// use is one name to place: its addresses, its kind and how often it was asked for.
type use struct {
	domain   string
	kind     string
	requests int
	clients  map[string]int // requests of that kind per device; nil without Pi-hole
	ips      []string
}

// worldMap groups names by where their addresses are. With Pi-hole, the
// names are the ones its clients asked for (optionally one device's), and
// blocked names are placed where they would have gone; without it, every
// name Unbound resolved. A name with addresses in several places counts in
// each.
func (s *Server) worldMap(w http.ResponseWriter, r *http.Request) {
	name, spec := rangeOf(r)
	from := time.Now().Add(-spec.span)
	ctx := r.Context()
	out := mapResponse{Range: name, GeoReady: s.Geo != nil && s.Geo.Ready(), Filter: "all",
		Locations: []mapLocation{}, Countries: []mapCountry{}, Names: []mapName{}, Devices: []mapDevice{}}
	switch f := r.URL.Query().Get("filter"); f {
	case "allowed", "blocked":
		out.Filter = f
	}
	if c := r.URL.Query().Get("client"); len(c) <= 64 {
		out.Client = c
	}

	uses, ok := s.piholeUses(r, name, from, out.Filter, out.Client)
	if ok {
		out.Pihole = true
		v, err := s.phCache.get("devices:"+name, s.clock, phTTL(name), func() (any, error) {
			ctx, cancel := phContext(r, 90*time.Second)
			defer cancel()
			return s.PH.Devices(ctx, from)
		})
		if err == nil {
			for _, d := range v.([]pihole.Device) {
				out.Devices = append(out.Devices, mapDevice{IP: d.IP, Name: d.Name})
			}
		}
	} else {
		var err error
		if uses, err = s.unboundUses(ctx, from); err != nil {
			s.Log.Error("resolved", "err", err)
			writeErr(w, 500, "could not read stored names")
			return
		}
	}
	if out.GeoReady {
		out.Home = s.home(ctx)
	}

	type locAcc struct {
		loc      mapLocation
		domains  map[string]bool
		ips      map[string]bool
		examples []string
		clients  map[string]int
	}
	locs := map[string]*locAcc{}
	countries := map[string]*struct {
		name    string
		domains map[string]bool
	}{}
	located, ips := map[string]bool{}, map[string]bool{}
	out.Domains = len(uses)

	for _, u := range uses { // busiest first
		for _, ip := range u.ips {
			ips[ip] = true
			if !out.GeoReady {
				continue
			}
			a, err := netip.ParseAddr(ip)
			if err != nil {
				continue
			}
			g := s.Geo.Lookup(a)
			if g == nil {
				continue
			}
			if !located[u.domain] && len(out.Names) < maxNames {
				out.Names = append(out.Names, mapName{Domain: u.domain, Lat: g.Lat, Lon: g.Lon, Kind: u.kind})
			}
			located[u.domain] = true
			key := fmt.Sprintf("%s:%.1f,%.1f", u.kind, g.Lat, g.Lon)
			la := locs[key]
			if la == nil {
				la = &locAcc{
					loc:     mapLocation{Lat: g.Lat, Lon: g.Lon, City: g.City, Region: g.Region, Country: g.Country, CC: g.CC, Kind: u.kind},
					domains: map[string]bool{}, ips: map[string]bool{}, clients: map[string]int{},
				}
				locs[key] = la
			}
			la.ips[ip] = true
			if !la.domains[u.domain] {
				la.domains[u.domain] = true
				la.loc.Requests += u.requests
				for c, n := range u.clients {
					la.clients[c] += n
				}
				if len(la.examples) < maxExamples {
					la.examples = append(la.examples, u.domain)
				}
			}
			if g.CC != "" {
				c := countries[g.CC]
				if c == nil {
					c = &struct {
						name    string
						domains map[string]bool
					}{g.Country, map[string]bool{}}
					countries[g.CC] = c
				}
				c.domains[u.domain] = true
			}
		}
	}
	out.Located, out.IPs = len(located), len(ips)
	for _, la := range locs {
		l := la.loc
		l.Domains, l.IPs, l.Examples = len(la.domains), len(la.ips), la.examples
		l.Devices = make([]mapLocDevice, 0, len(la.clients))
		for ip, n := range la.clients {
			if n > 0 {
				l.Devices = append(l.Devices, mapLocDevice{IP: ip, N: n})
			}
		}
		sort.Slice(l.Devices, func(i, j int) bool {
			if l.Devices[i].N != l.Devices[j].N {
				return l.Devices[i].N > l.Devices[j].N
			}
			return l.Devices[i].IP < l.Devices[j].IP
		})
		if len(l.Devices) > maxLocDevs {
			l.Devices = l.Devices[:maxLocDevs]
		}
		out.Locations = append(out.Locations, l)
	}
	sort.Slice(out.Locations, func(i, j int) bool {
		a, b := out.Locations[i], out.Locations[j]
		if a.Domains != b.Domains {
			return a.Domains > b.Domains
		}
		if a.Kind != b.Kind {
			return a.Kind < b.Kind
		}
		return a.City < b.City
	})
	if len(out.Locations) > maxLocations {
		out.Locations = out.Locations[:maxLocations]
	}
	for cc, c := range countries {
		out.Countries = append(out.Countries, mapCountry{CC: cc, Name: c.name, Domains: len(c.domains)})
	}
	sort.Slice(out.Countries, func(i, j int) bool {
		if out.Countries[i].Domains != out.Countries[j].Domains {
			return out.Countries[i].Domains > out.Countries[j].Domains
		}
		return out.Countries[i].Name < out.Countries[j].Name
	})
	writeJSON(w, 200, out)
}

// piholeUses lists the names Pi-hole's clients asked for since from, with
// their latest known addresses, busiest first. A name with any allowed
// request is "allowed"; one that was only ever blocked is "blocked" (its
// addresses come from the sampler looking it up). false: no Pi-hole data.
func (s *Server) piholeUses(r *http.Request, rangeName string, from time.Time, filter, client string) ([]use, bool) {
	if s.PH == nil {
		return nil, false
	}
	v, err := s.phCache.get("domains:"+rangeName+":"+client, s.clock, phTTL(rangeName), func() (any, error) {
		ctx, cancel := phContext(r, 90*time.Second)
		defer cancel()
		return s.PH.Domains(ctx, from, client)
	})
	if err != nil {
		return nil, false
	}
	byName := v.(map[string]pihole.DomainUse)
	ctx := r.Context()
	var uses []use
	names := make([]string, 0, len(byName))
	for d, u := range byName {
		k := pickKind(u)
		if k == "" || (filter != "all" && filter != k) {
			continue
		}
		n := u.Allowed
		if k == "blocked" {
			n = u.Blocked
		}
		clients := make(map[string]int, len(u.Clients))
		for c, cu := range u.Clients {
			cn := cu.Allowed
			if k == "blocked" {
				cn = cu.Blocked
			}
			if cn > 0 {
				clients[c] = cn
			}
		}
		uses = append(uses, use{domain: d, kind: k, requests: n, clients: clients})
		names = append(names, d)
	}
	addrs, err := s.Store.AddressesFor(ctx, names)
	if err != nil {
		return nil, false
	}
	for i := range uses {
		uses[i].ips = addrs[uses[i].domain]
	}
	sort.Slice(uses, func(i, j int) bool {
		if uses[i].requests != uses[j].requests {
			return uses[i].requests > uses[j].requests
		}
		return uses[i].domain < uses[j].domain
	})
	return uses, true
}

func pickKind(u pihole.DomainUse) string {
	switch {
	case u.Allowed > 0:
		return "allowed"
	case u.Blocked > 0:
		return "blocked"
	}
	return ""
}

// unboundUses is the map without Pi-hole: every name Unbound resolved,
// most recently seen first.
func (s *Server) unboundUses(ctx context.Context, from time.Time) ([]use, error) {
	pairs, err := s.Store.ResolvedSince(ctx, from)
	if err != nil {
		return nil, err
	}
	idx := map[string]int{}
	var uses []use
	for _, p := range pairs {
		i, ok := idx[p.Domain]
		if !ok {
			i = len(uses)
			idx[p.Domain] = i
			uses = append(uses, use{domain: p.Domain, kind: "allowed"})
		}
		uses[i].ips = append(uses[i].ips, p.IP)
	}
	return uses, nil
}
