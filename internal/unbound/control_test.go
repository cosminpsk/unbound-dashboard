package unbound

import "testing"

func TestParseStatus(t *testing.T) {
	s := ParseStatus(`version: 1.26.3
verbosity: 0
threads: 1
modules: 2 [ validator iterator ]
uptime: 1939 seconds
options: reuseport control(namedpipe)
unbound (pid 813614) is running...
`)
	if s.Version != "1.26.3" || s.Threads != 1 || s.UptimeSec != 1939 || s.PID != 813614 || !s.Running {
		t.Fatalf("got %+v", s)
	}
	if len(s.Modules) != 2 || s.Modules[0] != "validator" || s.Modules[1] != "iterator" {
		t.Fatalf("modules %v", s.Modules)
	}
}

func TestParseInfra(t *testing.T) {
	list := ParseInfra(`192.5.6.30 com. ttl 467 ping 2 var 76 rtt 306 rto 306 tA 0 tAAAA 0 tother 0 ednsknown 1 edns 0 delay 0 lame dnssec 0 rec 0 A 0 other 0
10.0.0.1 bad.example. ttl 10 ping 900 var 10 rtt 1200 rto 1200 tA 2 tAAAA 1 tother 0 ednsknown 1 edns 0 delay 0 lame dnssec 1 rec 0 A 0 other 0
1.2.3.4 gone. expired rto 120000
`)
	if len(list) != 2 {
		t.Fatalf("want 2 servers, got %d: %+v", len(list), list)
	}
	a, b := list[0], list[1]
	if a.IP != "192.5.6.30" || a.Zone != "com." || a.PingMs != 2 || a.TimeoutMs != 306 || a.Lame || !a.EDNS {
		t.Fatalf("a = %+v", a)
	}
	if !b.Lame || !b.DNSSECLame || b.Timeouts != 3 || b.PingMs != 900 {
		t.Fatalf("b = %+v", b)
	}
}

func TestParseStats(t *testing.T) {
	m := ParseStats("total.num.queries=366\ntime.up=1788.283075\njunk\n")
	if m["total.num.queries"] != 366 || m["time.up"] != 1788.283075 || len(m) != 2 {
		t.Fatalf("got %v", m)
	}
}

func TestParseResolved(t *testing.T) {
	out := `START_RRSET_CACHE
;rrset 120 1 0 1 0
worker.clerkprod-cloudflare.net.	120	IN	A	104.18.1.1
worker.clerkprod-cloudflare.net.	120	IN	A	104.18.1.2
;rrset 600 1 0 1 0
ns.unlisted.example.	600	IN	A	192.0.2.53
;rrset 300 1 0 1 0
clerk.t3.codes.	300	IN	CNAME	frontend-api.clerk.services.
;rrset 80000 1 0 1 0
ns-1447.awsdns-52.org.	80000	IN	A	205.251.197.167
;rrset 80000 1 0 1 0
example.org.	80000	IN	NS	ns-1447.awsdns-52.org.
;rrset 60 1 0 1 0
v6.example.	60	IN	AAAA	2001:db8::1
END_RRSET_CACHE
START_MSG_CACHE
msg clerk.t3.codes. IN A 32896 1 120 3 3 0 0 -1 
clerk.t3.codes. IN CNAME 0
frontend-api.clerk.services. IN CNAME 0
worker.clerkprod-cloudflare.net. IN A 0
msg ns-1447.awsdns-52.org. IN A 32896 1 84381 0 1 0 0 -1 
ns-1447.awsdns-52.org. IN A 0
msg nope.example. IN A 32899 1 300 3 0 1 0 -1 
example. IN SOA 0
msg v6.example. IN AAAA 32896 1 60 5 1 0 0 -1 
v6.example. IN AAAA 0
msg ns.unlisted.example. IN A 32896 1 600 0 1 0 0 -1 
ns.unlisted.example. IN A 0
msg codes. IN DNSKEY 32896 1 788 0 1 0 0 -1 
codes. IN DNSKEY 0
END_MSG_CACHE
`
	got := ParseResolved(out)
	if len(got) != 2 {
		t.Fatalf("want 2 domains (no NS hosts, no NXDOMAIN, no DNSKEY), got %+v", got)
	}
	if got[0].Domain != "clerk.t3.codes" || len(got[0].Addrs) != 2 {
		t.Fatalf("CNAME chain not followed: %+v", got[0])
	}
	if got[1].Domain != "v6.example" || got[1].Addrs[0].String() != "2001:db8::1" {
		t.Fatalf("AAAA: %+v", got[1])
	}
}
