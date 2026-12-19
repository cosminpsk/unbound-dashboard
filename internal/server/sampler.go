package server

import (
	"context"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/miekg/dns"

	"unbound-dashboard/internal/pihole"
	"unbound-dashboard/internal/store"
	"unbound-dashboard/internal/unbound"
)

const (
	retention = 31 * 24 * time.Hour
	// A snapshot older than this isn't used for a delta: the growth since
	// then can't be placed in one minute, so that stretch is left as a gap.
	maxGap = 3 * time.Minute

	// Blocked names are looked up (through Unbound, never Pi-hole) to place
	// them on the map: at most this many a minute, each again after a day.
	blockedPerMinute = 50
	blockedRecheck   = 24 * time.Hour
)

// Sampler stores one row of counter growth per minute.
type Sampler struct {
	UB    *unbound.Client
	Store *store.Store
	Log   *slog.Logger
	// PH and Resolver place names Pi-hole blocked on the map; either nil/""
	// turns that off.
	PH       *pihole.Reader
	Resolver string

	placing atomic.Bool

	prev   map[string]float64
	prevAt time.Time
}

func (s *Sampler) Run(ctx context.Context) {
	if at, m, err := s.Store.LoadSnapshot(ctx); err == nil && m != nil && time.Since(at) <= maxGap {
		s.prev, s.prevAt = m, at
	} else {
		s.take(ctx, time.Now())
	}
	lastPrune := time.Time{}
	for {
		next := time.Now().Truncate(time.Minute).Add(time.Minute)
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Until(next)):
		}
		s.take(ctx, next)
		if time.Since(lastPrune) > 6*time.Hour {
			if err := s.Store.Prune(ctx, time.Now().Add(-retention)); err != nil {
				s.Log.Warn("prune", "err", err)
			}
			lastPrune = time.Now()
		}
	}
}

func (s *Sampler) take(ctx context.Context, at time.Time) {
	cur, err := s.UB.Stats(ctx)
	if err != nil {
		s.Log.Warn("sample", "err", err)
		return
	}
	if s.prev != nil && at.Sub(s.prevAt) <= maxGap && at.After(s.prevAt) {
		d := store.Delta(s.prev, cur)
		if err := s.Store.Put(ctx, s.prevAt.Truncate(time.Minute), d); err != nil {
			s.Log.Warn("store sample", "err", err)
		}
	}
	s.prev, s.prevAt = cur, at
	if err := s.Store.SaveSnapshot(ctx, at, cur); err != nil {
		s.Log.Warn("save snapshot", "err", err)
	}
	s.seeResolved(ctx, at)
	// In the background, so slow lookups never delay the next sample.
	if s.PH != nil && s.Resolver != "" && s.placing.CompareAndSwap(false, true) {
		go func() {
			defer s.placing.Store(false)
			pctx, cancel := context.WithTimeout(ctx, 50*time.Second)
			defer cancel()
			s.placeBlocked(pctx, at)
		}()
	}
}

// placeBlocked looks up names Pi-hole blocked in the last day that haven't
// been looked up for a day, and records their addresses like any other
// resolved name, so the map can show where they would have gone. Only DNS
// is involved: nothing connects to those addresses.
func (s *Sampler) placeBlocked(ctx context.Context, at time.Time) {
	names, err := s.PH.BlockedNames(ctx, at.Add(-blockedRecheck), 500)
	if err != nil || len(names) == 0 {
		return
	}
	due, err := s.Store.BlockedDue(ctx, names, at.Add(-blockedRecheck))
	if err != nil {
		s.Log.Warn("blocked due", "err", err)
		return
	}
	if len(due) > blockedPerMinute {
		due = due[:blockedPerMinute]
	}
	for _, name := range due {
		if ctx.Err() != nil {
			return
		}
		var pairs []store.Pair
		for _, t := range []uint16{dns.TypeA, dns.TypeAAAA} {
			resp, _, err := exchangeDNS(ctx, s.Resolver, dns.Fqdn(name), t, false, 3*time.Second)
			if err != nil || resp == nil {
				continue
			}
			for _, rr := range resp.Answer {
				switch v := rr.(type) {
				case *dns.A:
					pairs = append(pairs, store.Pair{Domain: name, IP: v.A.String()})
				case *dns.AAAA:
					pairs = append(pairs, store.Pair{Domain: name, IP: v.AAAA.String()})
				}
			}
		}
		if len(pairs) > 0 {
			if err := s.Store.SeeResolved(ctx, at, pairs); err != nil {
				s.Log.Warn("store blocked", "err", err)
				continue
			}
		}
		if err := s.Store.MarkBlockedChecked(ctx, at, name, len(pairs) > 0); err != nil {
			s.Log.Warn("mark blocked", "err", err)
		}
	}
}

// seeResolved records which names are in Unbound's cache right now and what
// they resolved to, for the map.
func (s *Sampler) seeResolved(ctx context.Context, at time.Time) {
	list, err := s.UB.Resolved(ctx)
	if err != nil {
		s.Log.Warn("dump cache", "err", err)
		return
	}
	var pairs []store.Pair
	for _, r := range list {
		for _, a := range r.Addrs {
			pairs = append(pairs, store.Pair{Domain: r.Domain, IP: a.String()})
		}
	}
	if err := s.Store.SeeResolved(ctx, at, pairs); err != nil {
		s.Log.Warn("store resolved", "err", err)
	}
}
