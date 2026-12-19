package server

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/miekg/dns"
)

// Letters, digits, hyphens and underscores in dot-separated labels.
var hostRe = regexp.MustCompile(`^([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)*[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.?$`)

var lookupTypes = map[string]uint16{
	"A": dns.TypeA, "AAAA": dns.TypeAAAA, "HTTPS": dns.TypeHTTPS, "CNAME": dns.TypeCNAME,
	"MX": dns.TypeMX, "TXT": dns.TypeTXT, "NS": dns.TypeNS, "SOA": dns.TypeSOA,
	"CAA": dns.TypeCAA, "PTR": dns.TypePTR, "DS": dns.TypeDS, "DNSKEY": dns.TypeDNSKEY,
}

type record struct {
	Name string `json:"name"`
	Type string `json:"type"`
	TTL  uint32 `json:"ttl"`
	Data string `json:"data"`
}

type lookupResult struct {
	Name    string   `json:"name"`
	Type    string   `json:"type"`
	RCode   string   `json:"rcode"`
	Secure  bool     `json:"secure"` // AD: Unbound validated it with DNSSEC
	Bogus   bool     `json:"bogus"`  // SERVFAIL that resolves with checking disabled
	Cached  bool     `json:"cached"` // answered in under 2ms: from Unbound's cache
	TimeMs  float64  `json:"timeMs"`
	Answers []record `json:"answers"`
}

// lookup resolves one name through Unbound (not Pi-hole), so blocking
// doesn't apply and the result shows what Unbound itself returns.
func (s *Server) lookup(w http.ResponseWriter, r *http.Request) {
	var req struct{ Name, Type string }
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	name := strings.TrimSpace(strings.ToLower(req.Name))
	name = strings.TrimPrefix(strings.TrimPrefix(name, "https://"), "http://")
	if i := strings.IndexAny(name, "/?#"); i >= 0 {
		name = name[:i]
	}
	qtype := strings.ToUpper(strings.TrimSpace(req.Type))
	if qtype == "" {
		qtype = "A"
	}
	t, ok := lookupTypes[qtype]
	if !ok {
		writeErr(w, 400, "unsupported record type")
		return
	}
	// An IP address means a reverse lookup.
	if ip := net.ParseIP(name); ip != nil {
		rev, err := dns.ReverseAddr(name)
		if err == nil {
			name, t, qtype = rev, dns.TypePTR, "PTR"
		}
	}
	if !hostRe.MatchString(name) || len(name) > 253 {
		writeErr(w, 400, "that doesn't look like a domain name")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()

	resp, rtt, err := s.exchange(ctx, dns.Fqdn(name), t, false)
	if err != nil {
		s.Log.Warn("lookup", "name", name, "err", err)
		writeErr(w, 504, "Unbound didn't answer in time")
		return
	}
	res := lookupResult{
		Name: dns.Fqdn(name), Type: qtype,
		RCode:  dns.RcodeToString[resp.Rcode],
		Secure: resp.AuthenticatedData,
		TimeMs: float64(rtt.Microseconds()) / 1000,
	}
	res.Cached = res.TimeMs < 2
	for _, rr := range resp.Answer {
		if rr.Header().Rrtype == dns.TypeRRSIG {
			continue
		}
		h := rr.Header()
		res.Answers = append(res.Answers, record{
			Name: h.Name, Type: dns.TypeToString[h.Rrtype], TTL: h.Ttl,
			Data: strings.TrimSpace(strings.TrimPrefix(rr.String(), h.String())),
		})
	}
	// A SERVFAIL that resolves once validation is switched off means the
	// answer failed DNSSEC validation.
	if resp.Rcode == dns.RcodeServerFailure {
		if cd, _, err := s.exchange(ctx, dns.Fqdn(name), t, true); err == nil && cd.Rcode != dns.RcodeServerFailure {
			res.Bogus = true
		}
	}
	writeJSON(w, 200, res)
}

func (s *Server) exchange(ctx context.Context, name string, t uint16, checkingDisabled bool) (*dns.Msg, time.Duration, error) {
	return exchangeDNS(ctx, s.Resolver, name, t, checkingDisabled, 10*time.Second)
}

// exchangeDNS asks one DNS server one question over UDP, retrying over TCP
// if the answer was truncated.
func exchangeDNS(ctx context.Context, addr, name string, t uint16, checkingDisabled bool, timeout time.Duration) (*dns.Msg, time.Duration, error) {
	m := new(dns.Msg)
	m.SetQuestion(name, t)
	m.SetEdns0(1232, true)
	m.CheckingDisabled = checkingDisabled
	c := &dns.Client{Net: "udp", Timeout: timeout}
	resp, rtt, err := c.ExchangeContext(ctx, m, addr)
	if err == nil && resp.Truncated {
		c.Net = "tcp"
		resp, rtt, err = c.ExchangeContext(ctx, m, addr)
	}
	return resp, rtt, err
}
