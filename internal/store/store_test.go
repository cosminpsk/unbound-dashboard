package store

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

func TestDeltaNormal(t *testing.T) {
	prev := map[string]float64{"total.num.queries": 100, "total.num.recursivereplies": 50, "total.recursion.time.avg": 0.1, "time.up": 1000, "mem.cache.rrset": 5}
	cur := map[string]float64{"total.num.queries": 130, "total.num.recursivereplies": 60, "total.recursion.time.avg": 0.15, "time.up": 1060, "mem.cache.rrset": 7}
	d := Delta(prev, cur)
	if d["total.num.queries"] != 30 || d["total.num.recursivereplies"] != 10 {
		t.Fatalf("counters: %v", d)
	}
	// 60*0.15 - 50*0.1 = 9 - 5 = 4 seconds over 10 replies.
	if got := d["rec.sum"]; got < 3.999 || got > 4.001 {
		t.Fatalf("rec.sum = %v", got)
	}
	if d["g.mem.cache.rrset"] != 7 {
		t.Fatalf("gauge: %v", d)
	}
	if _, ok := d["time.up"]; ok {
		t.Fatal("time.up is not a counter")
	}
}

func TestDeltaReset(t *testing.T) {
	// unbound-control reload resets counters but not time.up.
	prev := map[string]float64{"total.num.queries": 500, "time.up": 1000}
	cur := map[string]float64{"total.num.queries": 7, "time.up": 1060}
	if d := Delta(prev, cur); d["total.num.queries"] != 7 {
		t.Fatalf("after reset want 7, got %v", d)
	}
}

func TestStoreRoundTrip(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "t.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	t0 := time.Unix(1_800_000_000, 0).Truncate(time.Minute)
	for i := 0; i < 3; i++ {
		if err := s.Put(ctx, t0.Add(time.Duration(i)*time.Minute), map[string]float64{"total.num.queries": float64(i + 1)}); err != nil {
			t.Fatal(err)
		}
	}
	got, err := s.Range(ctx, t0.Add(time.Minute), t0.Add(3*time.Minute))
	if err != nil || len(got) != 2 || got[0].D["total.num.queries"] != 2 {
		t.Fatalf("range: %v %+v", err, got)
	}
	if err := s.Prune(ctx, t0.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if first, _ := s.First(ctx); !first.Equal(t0.Add(time.Minute)) {
		t.Fatalf("first after prune = %v", first)
	}
	if err := s.SaveSnapshot(ctx, t0, map[string]float64{"a": 1}); err != nil {
		t.Fatal(err)
	}
	at, m, err := s.LoadSnapshot(ctx)
	if err != nil || !at.Equal(t0) || m["a"] != 1 {
		t.Fatalf("snapshot: %v %v %v", at, m, err)
	}
}

func TestResolved(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "t.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	t0 := time.Unix(1_800_000_000, 0)
	if err := s.SeeResolved(ctx, t0, []Pair{{Domain: "a.example", IP: "192.0.2.1"}, {Domain: "b.example", IP: "192.0.2.2"}}); err != nil {
		t.Fatal(err)
	}
	if err := s.SeeResolved(ctx, t0.Add(time.Hour), []Pair{{Domain: "a.example", IP: "192.0.2.1"}}); err != nil {
		t.Fatal(err)
	}
	got, err := s.ResolvedSince(ctx, t0.Add(time.Minute))
	if err != nil || len(got) != 1 || got[0].Domain != "a.example" || !got[0].LastSeen.Equal(t0.Add(time.Hour)) {
		t.Fatalf("since: %v %+v", err, got)
	}
	if err := s.Prune(ctx, t0.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if all, _ := s.ResolvedSince(ctx, time.Unix(0, 0)); len(all) != 1 {
		t.Fatalf("after prune: %+v", all)
	}
}

func TestBlockedDue(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "t.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	at := time.Unix(1_800_000_000, 0)
	if err := s.MarkBlockedChecked(ctx, at, "a.example", true); err != nil {
		t.Fatal(err)
	}
	due, err := s.BlockedDue(ctx, []string{"a.example", "b.example"}, at.Add(-time.Hour))
	if err != nil || len(due) != 1 || due[0] != "b.example" {
		t.Fatalf("due (recently checked a) = %v, %v", due, err)
	}
	due, _ = s.BlockedDue(ctx, []string{"a.example", "b.example"}, at.Add(time.Second))
	if len(due) != 2 || due[0] != "a.example" || due[1] != "b.example" {
		t.Fatalf("due (a is stale) = %v", due)
	}
	// Pruning forgets old checks.
	if err := s.Prune(ctx, at.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if due, _ = s.BlockedDue(ctx, []string{"a.example"}, at.Add(-time.Hour)); len(due) != 1 {
		t.Fatalf("after prune = %v", due)
	}
}

func TestAddressesFor(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "t.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	at := time.Unix(1_800_000_000, 0)
	_ = s.SeeResolved(ctx, at.Add(-48*time.Hour), []Pair{{Domain: "d.example", IP: "192.0.2.1"}})
	_ = s.SeeResolved(ctx, at, []Pair{{Domain: "d.example", IP: "192.0.2.2"}, {Domain: "e.example", IP: "192.0.2.3"}})
	got, err := s.AddressesFor(ctx, []string{"d.example", "nope.example"})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || len(got["d.example"]) != 1 || got["d.example"][0] != "192.0.2.2" {
		t.Fatalf("addresses = %v", got)
	}
}
