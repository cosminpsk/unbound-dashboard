package unbound

import (
	"bufio"
	"context"
	"net/netip"
	"strconv"
	"strings"
)

// Resolved is one name a client asked for (an A or AAAA query in Unbound's
// message cache) and the addresses it resolved to, CNAMEs followed.
type Resolved struct {
	Domain string       // without the trailing dot
	Addrs  []netip.Addr // final A/AAAA addresses
}

// Resolved reads the cache with `dump_cache` and returns the names that were
// looked up and what they resolved to.
func (c *Client) Resolved(ctx context.Context) ([]Resolved, error) {
	out, err := c.run(ctx, "dump_cache")
	if err != nil {
		return nil, err
	}
	return ParseResolved(out), nil
}

type rrKey struct{ name, typ string }

// ParseResolved parses dump_cache output. The RRset section holds records:
//
//	name<TAB>ttl<TAB>IN<TAB>A<TAB>192.0.2.1
//
// and the message section holds cached answers, one header per query, then
// one line per RRset in the answer, authority and additional sections:
//
//	msg clerk.t3.codes. IN A 32896 1 120 3 3 0 0 -1
//	clerk.t3.codes. IN CNAME 0
//	frontend-api.clerk.services. IN CNAME 0
//	worker.clerkprod-cloudflare.net. IN A 0
//
// (fields: qname class type flags qdcount ttl security an ns ar …; see
// daemon/cachedump.c). Unbound's own lookups of name-server addresses are
// left out: they're cached with security 0 (never validated), and as a
// backstop, any name that is the target of an NS record in the cache.
func ParseResolved(out string) []Resolved {
	addrs := map[rrKey][]netip.Addr{}
	nsTargets := map[string]bool{}

	type msg struct {
		qname, qtype string
		answer       []rrKey // answer section, in order
	}
	var msgs []msg
	cur := -1 // index into msgs of the message being read, -1 if skipped
	remaining, inAnswer := 0, 0

	sc := bufio.NewScanner(strings.NewReader(out))
	sc.Buffer(make([]byte, 0, 64<<10), 4<<20)
	section := ""
	for sc.Scan() {
		line := sc.Text()
		switch line {
		case "START_RRSET_CACHE", "START_MSG_CACHE":
			section = line
			continue
		case "END_RRSET_CACHE", "END_MSG_CACHE":
			section = ""
			continue
		}
		if line == "" || line[0] == ';' {
			continue
		}
		switch section {
		case "START_RRSET_CACHE":
			f := strings.Fields(line)
			if len(f) < 5 || f[2] != "IN" {
				continue
			}
			name := strings.ToLower(f[0])
			switch f[3] {
			case "A", "AAAA":
				if a, err := netip.ParseAddr(f[4]); err == nil {
					k := rrKey{name, f[3]}
					addrs[k] = append(addrs[k], a)
				}
			case "NS":
				nsTargets[strings.ToLower(f[4])] = true
			}
		case "START_MSG_CACHE":
			f := strings.Fields(line)
			if len(f) >= 11 && f[0] == "msg" {
				an, _ := strconv.Atoi(f[8])
				ns, _ := strconv.Atoi(f[9])
				ar, _ := strconv.Atoi(f[10])
				flags, _ := strconv.Atoi(f[4])
				remaining, inAnswer, cur = an+ns+ar, an, -1
				// Only successful (rcode NOERROR) A/AAAA answers that went
				// through the validator: security 0 ("unchecked") marks
				// Unbound's own lookups of name-server addresses, which skip it.
				security, _ := strconv.Atoi(f[7])
				if (f[3] == "A" || f[3] == "AAAA") && flags&0xF == 0 && an > 0 && security != 0 {
					msgs = append(msgs, msg{qname: strings.ToLower(f[1]), qtype: f[3]})
					cur = len(msgs) - 1
				}
				continue
			}
			if remaining > 0 {
				remaining--
				if cur >= 0 && inAnswer > 0 && len(f) >= 3 {
					msgs[cur].answer = append(msgs[cur].answer, rrKey{strings.ToLower(f[0]), f[2]})
				}
				if inAnswer > 0 {
					inAnswer--
				}
			}
		}
	}

	byDomain := map[string]map[netip.Addr]bool{}
	var order []string
	for _, m := range msgs {
		if nsTargets[m.qname] || strings.HasSuffix(m.qname, ".arpa.") {
			continue
		}
		dom := strings.TrimSuffix(m.qname, ".")
		if dom == "" {
			continue
		}
		for _, k := range m.answer {
			if k.typ != m.qtype {
				continue // CNAMEs along the way
			}
			for _, a := range addrs[k] {
				if byDomain[dom] == nil {
					byDomain[dom] = map[netip.Addr]bool{}
					order = append(order, dom)
				}
				byDomain[dom][a] = true
			}
		}
	}
	list := make([]Resolved, 0, len(order))
	for _, d := range order {
		r := Resolved{Domain: d}
		for a := range byDomain[d] {
			r.Addrs = append(r.Addrs, a)
		}
		list = append(list, r)
	}
	return list
}
