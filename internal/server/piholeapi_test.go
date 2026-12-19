package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"

	"github.com/miekg/dns"

	"unbound-dashboard/internal/pihole"
	"unbound-dashboard/internal/store"
)

// piholeFixture writes a minimal stand-in for Pi-hole's query log: a
// `queries` table with the columns of Pi-hole's view, timestamps relative
// to now (fractional, as Pi-hole stores them).
func piholeFixture(t *testing.T, rows [][2]any) *pihole.Reader {
	t.Helper()
	dir := t.TempDir()
	ftl, grav := filepath.Join(dir, "ftl.db"), filepath.Join(dir, "gravity.db")
	db, err := sql.Open("sqlite", "file:"+ftl)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE queries (id INTEGER PRIMARY KEY, timestamp REAL, type INTEGER, status INTEGER, domain TEXT, client TEXT, forward TEXT, reply_time REAL, list_id INTEGER);
CREATE TABLE client_by_id (id INTEGER PRIMARY KEY, ip TEXT, name TEXT);
CREATE TABLE network_addresses (network_id INTEGER, ip TEXT, lastSeen INTEGER, name TEXT);`); err != nil {
		t.Fatal(err)
	}
	now := float64(time.Now().Unix()) + 0.5
	for i, r := range rows {
		if _, err := db.Exec(`INSERT INTO queries (timestamp, type, status, domain, client) VALUES (?, 1, ?, ?, '100.1.1.1')`,
			now-float64(60*(i+1)), r[1], r[0]); err != nil {
			t.Fatal(err)
		}
	}
	g, _ := sql.Open("sqlite", "file:"+grav)
	defer g.Close()
	if _, err := g.Exec(`CREATE TABLE info (property TEXT, value TEXT); CREATE TABLE adlist (id INTEGER, address TEXT, comment TEXT, enabled BOOLEAN);
CREATE TABLE gravity (domain TEXT, adlist_id INTEGER); CREATE TABLE domainlist (id INTEGER, type INTEGER, domain TEXT, enabled BOOLEAN, comment TEXT);`); err != nil {
		t.Fatal(err)
	}
	return &pihole.Reader{FTLPath: ftl, GravityPath: grav}
}

func testStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "d.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	return st
}

func getJSON(t *testing.T, s *Server, path string) (int, map[string]any) {
	t.Helper()
	if s.Static == nil {
		s.Static = fstest.MapFS{}
	}
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
	var m map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &m)
	return rec.Code, m
}

func quietLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func TestPiholeUnavailable(t *testing.T) {
	s := &Server{Store: testStore(t), Log: quietLog(), PH: &pihole.Reader{FTLPath: "/nonexistent/ftl.db", GravityPath: "/nonexistent/g.db"}}
	for _, p := range []string{"/api/pihole?range=1h", "/api/log?range=1h", "/api/check?domain=example.com"} {
		code, m := getJSON(t, s, p)
		if code != 200 || m["available"] != false || m["error"] == "" {
			t.Errorf("%s: %d %v", p, code, m)
		}
	}
}

func TestPiholeSummaryEndpoint(t *testing.T) {
	s := &Server{Store: testStore(t), Log: quietLog(), PH: piholeFixture(t, [][2]any{{"a.example", 2}, {"ads.example", 1}, {"a.example", 3}})}
	code, m := getJSON(t, s, "/api/pihole?range=1h")
	if code != 200 || m["available"] != true || m["total"] != 3.0 || m["blocked"] != 1.0 || m["cache"] != 1.0 {
		t.Fatalf("summary: %d %v", code, m)
	}
	if _, ok := m["unbound"].(map[string]any); !ok {
		t.Errorf("no unbound split: %v", m["unbound"])
	}
	code, m = getJSON(t, s, "/api/log?range=1h&outcome=blocked")
	rows, _ := m["rows"].([]any)
	if code != 200 || len(rows) != 1 {
		t.Fatalf("log: %d %v", code, m)
	}
}

func TestCheckRejectsBadName(t *testing.T) {
	s := &Server{Store: testStore(t), Log: quietLog(), PH: piholeFixture(t, nil)}
	if code, _ := getJSON(t, s, "/api/check?domain=a%20b"); code != 400 {
		t.Errorf("bad name: %d, want 400", code)
	}
}

func TestMapKinds(t *testing.T) {
	st := testStore(t)
	now := time.Now()
	// blocked.example is in Unbound's cache too (our own lookup put it
	// there), but Pi-hole blocked every request for it.
	_ = st.SeeResolved(context.Background(), now, []store.Pair{{Domain: "allowed.example", IP: "192.0.2.1"}, {Domain: "blocked.example", IP: "192.0.2.2"}, {Domain: "unbound-only.example", IP: "192.0.2.3"}})
	s := &Server{Store: st, Log: quietLog(), PH: piholeFixture(t, [][2]any{{"allowed.example", 2}, {"blocked.example", 1}})}
	for filter, want := range map[string]float64{"all": 2, "allowed": 1, "blocked": 1} {
		code, m := getJSON(t, s, "/api/map?range=1h&filter="+filter)
		if code != 200 || m["domains"] != want || m["pihole"] != true {
			t.Errorf("filter %s: %d domains=%v pihole=%v", filter, code, m["domains"], m["pihole"])
		}
	}
	// Without Pi-hole the map shows everything Unbound resolved, as before.
	s = &Server{Store: st, Log: quietLog(), PH: &pihole.Reader{FTLPath: "/nonexistent/ftl.db", GravityPath: "/nonexistent/g.db"}}
	if _, m := getJSON(t, s, "/api/map?range=1h"); m["domains"] != 3.0 || m["pihole"] != false {
		t.Errorf("no pihole: domains=%v pihole=%v", m["domains"], m["pihole"])
	}
}

func TestPlaceBlocked(t *testing.T) {
	// A one-name DNS server standing in for Unbound.
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &dns.Server{PacketConn: pc, Handler: dns.HandlerFunc(func(w dns.ResponseWriter, q *dns.Msg) {
		m := new(dns.Msg)
		m.SetReply(q)
		if q.Question[0].Name == "ads.example." && q.Question[0].Qtype == dns.TypeA {
			rr, _ := dns.NewRR("ads.example. 60 IN A 192.0.2.9")
			m.Answer = append(m.Answer, rr)
		}
		_ = w.WriteMsg(m)
	})}
	go srv.ActivateAndServe()
	defer srv.Shutdown()

	st := testStore(t)
	sm := &Sampler{Store: st, Log: quietLog(), PH: piholeFixture(t, [][2]any{{"ads.example", 1}, {"gone.example", 1}, {"ok.example", 2}}), Resolver: pc.LocalAddr().String()}
	now := time.Now()
	sm.placeBlocked(context.Background(), now)
	got, err := st.AddressesFor(context.Background(), []string{"ads.example", "gone.example", "ok.example"})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got["ads.example"][0] != "192.0.2.9" {
		t.Fatalf("placed = %v", got)
	}
	due, _ := st.BlockedDue(context.Background(), []string{"ads.example", "gone.example"}, now.Add(-time.Hour))
	if len(due) != 0 {
		t.Errorf("not marked checked: %v", due)
	}
}

// addQuery appends one request to a piholeFixture's log, 30 s ago.
func addQuery(t *testing.T, r *pihole.Reader, domain string, status int) {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+r.FTLPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`INSERT INTO queries (timestamp, type, status, domain, client) VALUES (?, 1, ?, ?, '100.1.1.1')`,
		float64(time.Now().Unix())-30, status, domain); err != nil {
		t.Fatal(err)
	}
}

// Long ranges are costly on a full 91-day log (seconds per query on a Pi),
// so they're kept for minutes; short ranges for 30 s, as before.
func TestLongRangesCachedLonger(t *testing.T) {
	ph := piholeFixture(t, [][2]any{{"a.example", 2}})
	clock := time.Now()
	s := &Server{Store: testStore(t), Log: quietLog(), PH: ph, now: func() time.Time { return clock }}
	total := func(rg string) float64 {
		_, m := getJSON(t, s, "/api/pihole?range="+rg)
		v, _ := m["total"].(float64)
		return v
	}
	domains := func(rg string) float64 {
		_, m := getJSON(t, s, "/api/map?range="+rg)
		v, _ := m["domains"].(float64)
		return v
	}
	if total("24h") != 1 || total("30d") != 1 || domains("24h") != 1 || domains("30d") != 1 {
		t.Fatal("fixture: want 1 query and 1 name to start with")
	}
	addQuery(t, ph, "b.example", 2)
	clock = clock.Add(2 * time.Minute)
	if got := total("24h"); got != 2 {
		t.Errorf("24h after 2 min: total %v, want 2 (30 s cache)", got)
	}
	if got := domains("24h"); got != 2 {
		t.Errorf("24h map after 2 min: %v names, want 2", got)
	}
	if got := total("30d"); got != 1 {
		t.Errorf("30d after 2 min: total %v, want the cached 1", got)
	}
	if got := domains("30d"); got != 1 {
		t.Errorf("30d map after 2 min: %v names, want the cached 1", got)
	}
	clock = clock.Add(15 * time.Minute)
	if got := total("30d"); got != 2 {
		t.Errorf("30d after 17 min: total %v, want 2", got)
	}
	if got := domains("30d"); got != 2 {
		t.Errorf("30d map after 17 min: %v names, want 2", got)
	}
}

func TestMapDevicesCachedLonger(t *testing.T) {
	ph := piholeFixture(t, [][2]any{{"a.example", 2}})
	clock := time.Now()
	s := &Server{Store: testStore(t), Log: quietLog(), PH: ph, now: func() time.Time { return clock }}
	devices := func(rg string) int {
		_, m := getJSON(t, s, "/api/map?range="+rg)
		d, _ := m["devices"].([]any)
		return len(d)
	}
	if devices("24h") != 1 || devices("30d") != 1 {
		t.Fatal("fixture: want 1 device to start with")
	}
	db, err := sql.Open("sqlite", "file:"+ph.FTLPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO queries (timestamp, type, status, domain, client) VALUES (?, 1, 2, 'c.example', '100.2.2.2')`, float64(time.Now().Unix())-30); err != nil {
		t.Fatal(err)
	}
	db.Close()
	clock = clock.Add(2 * time.Minute)
	if got := devices("24h"); got != 2 {
		t.Errorf("24h after 2 min: %d devices, want 2", got)
	}
	if got := devices("30d"); got != 1 {
		t.Errorf("30d after 2 min: %d devices, want the cached 1", got)
	}
}
