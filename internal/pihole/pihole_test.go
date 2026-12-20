package pihole

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

// fixture builds small stand-ins for Pi-hole's two databases. The FTL file
// has a plain `queries` table with the columns of Pi-hole's `queries` view.
type fixture struct {
	ftl, gravity string
	now          time.Time
}

type row struct {
	ago    time.Duration
	typ    int
	status int
	domain string
	client string
	listID any
}

func newFixture(t *testing.T, rows []row) fixture {
	t.Helper()
	dir := t.TempDir()
	f := fixture{ftl: filepath.Join(dir, "pihole-FTL.db"), gravity: filepath.Join(dir, "gravity.db"), now: time.Unix(1_800_000_000, 0)}
	exec(t, f.ftl, `
CREATE TABLE queries (id INTEGER PRIMARY KEY, timestamp REAL, type INTEGER, status INTEGER, domain TEXT, client TEXT, forward TEXT, reply_time REAL, list_id INTEGER);
CREATE TABLE client_by_id (id INTEGER PRIMARY KEY, ip TEXT NOT NULL, name TEXT);
CREATE TABLE network_addresses (network_id INTEGER, ip TEXT UNIQUE, lastSeen INTEGER, name TEXT);
INSERT INTO network_addresses VALUES (1, '100.1.1.1', 0, 'phone.example-net.ts.net');
INSERT INTO client_by_id (ip, name) VALUES ('100.2.2.2', 'tv.example-net.ts.net'), ('100.3.3.3', '');`)
	db := openRW(t, f.ftl)
	for i, r := range rows {
		_, err := db.Exec(`INSERT INTO queries (id, timestamp, type, status, domain, client, reply_time, list_id) VALUES (?,?,?,?,?,?,?,?)`,
			i+1, float64(f.now.Add(-r.ago).Unix())+0.25, r.typ, r.status, r.domain, r.client, 0.012, r.listID)
		if err != nil {
			t.Fatal(err)
		}
	}
	db.Close()
	exec(t, f.gravity, `
CREATE TABLE info (property TEXT PRIMARY KEY, value TEXT);
INSERT INTO info VALUES ('gravity_count', '327859');
CREATE TABLE adlist (id INTEGER PRIMARY KEY, address TEXT, comment TEXT, enabled BOOLEAN);
INSERT INTO adlist VALUES (1, 'https://example.org/hosts', 'Steven Black', 1);
INSERT INTO adlist VALUES (2, 'https://lists.example/pro.txt', 'Migrated from /etc/pihole/adlists.list', 1);
CREATE TABLE gravity (domain TEXT, adlist_id INTEGER);
INSERT INTO gravity VALUES ('||tracker.com^', 1), ('ads.example', 1), ('migrated.example', 2);
CREATE TABLE domainlist (id INTEGER PRIMARY KEY, type INTEGER, domain TEXT, enabled BOOLEAN, comment TEXT);
INSERT INTO domainlist VALUES (1, 1, 'denied.example', 1, 'mine'), (2, 1, 'off.example', 0, ''), (3, 3, '(^|\.)doubleclick\.net$', 1, '');`)
	return f
}

func openRW(t *testing.T, p string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+p)
	if err != nil {
		t.Fatal(err)
	}
	return db
}

func exec(t *testing.T, p, q string) {
	t.Helper()
	db := openRW(t, p)
	defer db.Close()
	if _, err := db.Exec(q); err != nil {
		t.Fatal(err)
	}
}

func sampleRows() []row {
	return []row{
		{50 * time.Minute, 1, 1, "ads.example", "100.1.1.1", -3},   // blocked by list 1
		{40 * time.Minute, 2, 1, "ads.example", "100.2.2.2", -3},   // blocked
		{30 * time.Minute, 1, 3, "news.example", "100.1.1.1", nil}, // cache
		{20 * time.Minute, 1, 3, "news.example", "100.1.1.1", nil}, // cache
		{10 * time.Minute, 16, 17, "mail.example", "100.3.3.3", nil},
		{5 * time.Minute, 1, 2, "new.example", "100.1.1.1", nil}, // forwarded
	}
}

func TestOutcome(t *testing.T) {
	for status, want := range map[int]string{1: "blocked", 3: "cache", 17: "stale", 2: "forwarded", 14: "forwarded", 16: "blocked", 0: "unknown"} {
		if got := Outcome(status); got != want {
			t.Errorf("Outcome(%d) = %q, want %q", status, got, want)
		}
	}
}

func TestSummary(t *testing.T) {
	f := newFixture(t, sampleRows())
	r := &Reader{FTLPath: f.ftl, GravityPath: f.gravity}
	s, err := r.Summary(context.Background(), f.now.Add(-time.Hour), f.now, 15*time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if s.Total != 6 || s.Blocked != 2 || s.Cache != 2 || s.Stale != 1 || s.Forwarded != 1 {
		t.Fatalf("counts = %+v", s)
	}
	if len(s.Series) != 4 {
		t.Fatalf("buckets = %d, want 4", len(s.Series))
	}
	var b, c, fw int
	for _, x := range s.Series {
		b, c, fw = b+x.Blocked, c+x.Cache, fw+x.Forwarded
	}
	if b != 2 || c != 3 || fw != 1 {
		t.Errorf("series sums blocked %d cache %d forwarded %d", b, c, fw)
	}
	if s.Devices[0].IP != "100.1.1.1" || s.Devices[0].Name != "phone" || s.Devices[0].Total != 4 || s.Devices[0].Blocked != 1 {
		t.Errorf("top device = %+v", s.Devices[0])
	}
	names := map[string]string{}
	for _, d := range s.Devices {
		names[d.IP] = d.Name
	}
	if names["100.2.2.2"] != "tv" || names["100.3.3.3"] != "" {
		t.Errorf("device names = %v", names)
	}
	if s.TopBlocked[0].Domain != "ads.example" || s.TopBlocked[0].N != 2 {
		t.Errorf("top blocked = %+v", s.TopBlocked)
	}
	if s.TopAllowed[0].Domain != "news.example" || s.TopAllowed[0].N != 2 {
		t.Errorf("top allowed = %+v", s.TopAllowed)
	}
	if s.Types["A"] != 4 || s.Types["HTTPS"] != 1 || s.Types["AAAA"] != 1 {
		t.Errorf("types = %v", s.Types)
	}
	if s.ListDomains != 327859 {
		t.Errorf("list domains = %d", s.ListDomains)
	}
	if s.Newest != f.now.Add(-5*time.Minute).Unix() {
		t.Errorf("newest = %d", s.Newest)
	}
}

func TestLogFiltersAndPaging(t *testing.T) {
	f := newFixture(t, sampleRows())
	r := &Reader{FTLPath: f.ftl, GravityPath: f.gravity}
	ctx := context.Background()
	from := f.now.Add(-time.Hour)
	p, err := r.Log(ctx, LogQuery{From: from, Limit: 2})
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Rows) != 2 || p.Rows[0].Domain != "new.example" || p.Next != p.Rows[1].ID {
		t.Fatalf("first page = %+v", p)
	}
	if p.Rows[0].ClientName != "phone" || p.Rows[0].Outcome != "forwarded" || p.Rows[0].Type != "A" || p.Rows[0].ReplyMs == nil {
		t.Errorf("row = %+v", p.Rows[0])
	}
	p2, err := r.Log(ctx, LogQuery{From: from, Limit: 2, Before: p.Next})
	if err != nil || len(p2.Rows) != 2 || p2.Rows[0].ID >= p.Next {
		t.Fatalf("second page = %+v, %v", p2, err)
	}
	bl, err := r.Log(ctx, LogQuery{From: from, Limit: 50, Outcome: "blocked"})
	if err != nil || len(bl.Rows) != 2 {
		t.Fatalf("blocked = %+v, %v", bl, err)
	}
	for _, x := range bl.Rows {
		if x.Outcome != "blocked" || x.By != "Steven Black" {
			t.Errorf("blocked row = %+v", x)
		}
	}
	if al, _ := r.Log(ctx, LogQuery{From: from, Limit: 50, Outcome: "allowed"}); len(al.Rows) != 4 {
		t.Errorf("allowed rows = %d, want 4", len(al.Rows))
	}
	if odd, err := r.Log(ctx, LogQuery{From: from, Limit: 50, Search: "a%b'_"}); err != nil || len(odd.Rows) != 0 {
		t.Errorf("odd search = %+v, %v", odd, err)
	}
	if s, _ := r.Log(ctx, LogQuery{From: from, Limit: 50, Search: "ads"}); len(s.Rows) != 2 {
		t.Errorf("search ads = %d rows", len(s.Rows))
	}
	if c, _ := r.Log(ctx, LogQuery{From: from, Limit: 50, Client: "100.2.2.2"}); len(c.Rows) != 1 {
		t.Errorf("client filter = %d rows", len(c.Rows))
	}
	// Following new rows: only those after an id, newest first.
	if n, _ := r.Log(ctx, LogQuery{From: from, Limit: 50, After: p.Rows[1].ID}); len(n.Rows) != 1 || n.Rows[0].ID != p.Rows[0].ID {
		t.Errorf("after = %+v", n.Rows)
	}
}

func TestDomainsByClient(t *testing.T) {
	f := newFixture(t, sampleRows())
	r := &Reader{FTLPath: f.ftl, GravityPath: f.gravity}
	all, err := r.Domains(context.Background(), f.now.Add(-time.Hour), "")
	if err != nil {
		t.Fatal(err)
	}
	if all["ads.example"].Blocked != 2 || all["news.example"].Allowed != 2 || len(all) != 4 {
		t.Errorf("all = %+v", all)
	}
	// Each device's share of a name.
	ads := all["ads.example"].Clients
	if len(ads) != 2 || ads["100.1.1.1"].Blocked != 1 || ads["100.2.2.2"].Blocked != 1 {
		t.Errorf("ads clients = %+v", ads)
	}
	if news := all["news.example"].Clients; len(news) != 1 || news["100.1.1.1"].Allowed != 2 {
		t.Errorf("news clients = %+v", news)
	}
	tv, _ := r.Domains(context.Background(), f.now.Add(-time.Hour), "100.2.2.2")
	if len(tv) != 1 || tv["ads.example"].Blocked != 1 {
		t.Errorf("tv = %+v", tv)
	}
}

func TestBlockedNames(t *testing.T) {
	f := newFixture(t, append(sampleRows(), row{1 * time.Minute, 1, 5, "denied.example", "100.1.1.1", nil}))
	r := &Reader{FTLPath: f.ftl, GravityPath: f.gravity}
	got, err := r.BlockedNames(context.Background(), f.now.Add(-time.Hour), 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0] != "denied.example" || got[1] != "ads.example" {
		t.Errorf("blocked names = %v", got)
	}
}

func TestCheck(t *testing.T) {
	f := newFixture(t, nil)
	r := &Reader{FTLPath: f.ftl, GravityPath: f.gravity}
	ctx := context.Background()
	for _, tc := range []struct {
		domain  string
		blocked bool
		kind    string
	}{
		{"x.tracker.com", true, "list"},
		{"ads.example", true, "list"},
		{"denied.example", true, "deny"},
		{"off.example", false, ""},
		{"ad.doubleclick.net", true, "regex-deny"},
		{"fine.example", false, ""},
		{"migrated.example", true, "list"},
	} {
		c, err := r.Check(ctx, tc.domain)
		if err != nil {
			t.Fatal(err)
		}
		if c.Blocked != tc.blocked || (tc.kind != "" && (len(c.Matches) == 0 || c.Matches[0].Kind != tc.kind)) {
			t.Errorf("Check(%s) = %+v", tc.domain, c)
		}
		// A "Migrated from …" comment says nothing about the list: show its address.
		if tc.domain == "migrated.example" && c.Matches[0].Source != "https://lists.example/pro.txt" {
			t.Errorf("migrated list source = %q", c.Matches[0].Source)
		}
	}
}

func TestUnavailable(t *testing.T) {
	r := &Reader{FTLPath: "/nonexistent/pihole-FTL.db", GravityPath: "/nonexistent/gravity.db"}
	_, err := r.Summary(context.Background(), time.Now().Add(-time.Hour), time.Now(), time.Minute)
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("err = %v, want ErrUnavailable", err)
	}
}
