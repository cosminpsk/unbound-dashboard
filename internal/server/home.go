package server

import (
	"context"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/miekg/dns"
)

// Home is where the map's arcs start: this network's location.
type Home struct {
	Lat    float64 `json:"lat"`
	Lon    float64 `json:"lon"`
	City   string  `json:"city"`
	CC     string  `json:"cc"`
	Source string  `json:"source"` // "config" or "public-ip"
}

// HomeFinder works out where home is. A fixed position (HOME_LAT/HOME_LON)
// wins; otherwise it asks Google's authoritative DNS servers, through
// Unbound, for o-o.myaddr.l.google.com, whose TXT answer is the address the
// query came from: this network's public IP. That's then placed with the
// local location database. Nothing goes to an IP-lookup service.
type HomeFinder struct {
	Fixed *Home

	mu      sync.Mutex
	cached  *Home
	checked time.Time
}

const homeRefresh = time.Hour

func (s *Server) home(ctx context.Context) *Home {
	hf := s.HomeFinder
	if hf == nil {
		return nil
	}
	if hf.Fixed != nil {
		return hf.Fixed
	}
	hf.mu.Lock()
	defer hf.mu.Unlock()
	if time.Since(hf.checked) < homeRefresh && hf.cached != nil {
		return hf.cached
	}
	if time.Since(hf.checked) < 2*time.Minute { // don't retry a failure on every request
		return hf.cached
	}
	hf.checked = time.Now()
	ip, ok := s.publicIP(ctx)
	if !ok || s.Geo == nil {
		return hf.cached
	}
	if loc := s.Geo.Lookup(ip); loc != nil {
		hf.cached = &Home{Lat: loc.Lat, Lon: loc.Lon, City: loc.City, CC: loc.CC, Source: "public-ip"}
	}
	return hf.cached
}

func (s *Server) publicIP(ctx context.Context) (netip.Addr, bool) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	resp, _, err := s.exchange(ctx, "o-o.myaddr.l.google.com.", dns.TypeTXT, false)
	if err != nil || resp.Rcode != dns.RcodeSuccess {
		return netip.Addr{}, false
	}
	for _, rr := range resp.Answer {
		txt, ok := rr.(*dns.TXT)
		if !ok {
			continue
		}
		for _, t := range txt.Txt {
			// Usually just the address; with EDNS client subnet there's an
			// extra "edns0-client-subnet …" string, which won't parse.
			if a, err := netip.ParseAddr(strings.TrimSpace(t)); err == nil {
				return a, true
			}
		}
	}
	return netip.Addr{}, false
}
