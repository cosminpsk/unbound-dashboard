package server

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"unbound-dashboard/internal/pihole"
)

// Every Pi-hole endpoint answers 200 with "available": false and the
// reason when Pi-hole's files can't be read, so the page can say so and
// keep showing Unbound.
type phStatus struct {
	Available bool   `json:"available"`
	Error     string `json:"error,omitempty"`
}

func (s *Server) phUnavailable(w http.ResponseWriter, err error) {
	if err == nil {
		err = errors.New("Pi-hole isn't configured for this dashboard")
	}
	if !errors.Is(err, pihole.ErrUnavailable) && s.Log != nil {
		s.Log.Warn("pihole", "err", err)
	}
	writeJSON(w, 200, phStatus{Error: err.Error()})
}

// phCache keeps Pi-hole results per range. Short ranges are kept 30 s (the
// page refreshes every 30 s and Pi-hole writes its file once a minute).
// Long ranges cost seconds per query on a full 91-day log, so they're kept
// for minutes; their charts are hours per point anyway.
type phCache struct {
	mu sync.Mutex
	m  map[string]*phEntry
}

type phEntry struct {
	mu sync.Mutex // held while computing: concurrent requests share one computation
	at time.Time
	v  any
}

func phTTL(rangeName string) time.Duration {
	switch rangeName {
	case "7d":
		return 5 * time.Minute
	case "30d":
		return 15 * time.Minute
	}
	return 30 * time.Second
}

// get returns key's value if it's younger than ttl, otherwise computes and
// keeps it. Errors aren't kept.
func (c *phCache) get(key string, now func() time.Time, ttl time.Duration, compute func() (any, error)) (any, error) {
	c.mu.Lock()
	if c.m == nil {
		c.m = map[string]*phEntry{}
	}
	e := c.m[key]
	if e == nil {
		// Keys include a device address from the URL: drop stale ones so
		// the map can't grow without bound.
		if len(c.m) >= 64 {
			for k, old := range c.m {
				if now().Sub(old.at) > 15*time.Minute {
					delete(c.m, k)
				}
			}
		}
		e = &phEntry{}
		c.m[key] = e
	}
	c.mu.Unlock()

	e.mu.Lock()
	defer e.mu.Unlock()
	if e.v != nil && now().Sub(e.at) < ttl {
		return e.v, nil
	}
	v, err := compute()
	if err != nil {
		return nil, err
	}
	e.at, e.v = now(), v
	return v, nil
}

// phContext detaches Pi-hole work from the request, so a closed tab doesn't
// throw away a long range's computation that the next refresh will need.
func phContext(r *http.Request, d time.Duration) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(r.Context()), d)
}

type piholeResponse struct {
	phStatus
	Range     string `json:"range"`
	BucketSec int64  `json:"bucketSec"`
	From      int64  `json:"from"`
	To        int64  `json:"to"`
	pihole.Summary
	// Unbound's own counts over the same range, to split what Pi-hole
	// forwarded into "Unbound cache" and "full lookup".
	Unbound struct {
		Queries   float64 `json:"queries"`
		CacheHits float64 `json:"cacheHits"`
	} `json:"unbound"`
}

func rangeOf(r *http.Request) (string, rangeSpec) {
	name := r.URL.Query().Get("range")
	spec, ok := ranges[name]
	if !ok {
		name, spec = "24h", ranges["24h"]
	}
	return name, spec
}

func (s *Server) piholeSummary(w http.ResponseWriter, r *http.Request) {
	if s.PH == nil {
		s.phUnavailable(w, nil)
		return
	}
	name, spec := rangeOf(r)
	v, err := s.phCache.get("summary:"+name, s.clock, phTTL(name), func() (any, error) {
		ctx, cancel := phContext(r, 90*time.Second)
		defer cancel()
		to := time.Now().Truncate(spec.bucket).Add(spec.bucket)
		from := to.Add(-spec.span)
		sum, err := s.PH.Summary(ctx, from, to, spec.bucket)
		if err != nil {
			return nil, err
		}
		out := piholeResponse{phStatus: phStatus{Available: true}, Range: name, BucketSec: int64(spec.bucket / time.Second),
			From: from.Unix(), To: to.Unix(), Summary: sum}
		if s.Store != nil {
			if samples, err := s.Store.Range(ctx, from, to); err == nil {
				for _, sm := range samples {
					out.Unbound.Queries += sm.D["total.num.queries"]
					out.Unbound.CacheHits += sm.D["total.num.cachehits"]
				}
			}
		}
		return out, nil
	})
	if err != nil {
		s.phUnavailable(w, err)
		return
	}
	writeJSON(w, 200, v)
}

type logResponse struct {
	phStatus
	pihole.LogPage
}

func (s *Server) piholeLog(w http.ResponseWriter, r *http.Request) {
	if s.PH == nil {
		s.phUnavailable(w, nil)
		return
	}
	_, spec := rangeOf(r)
	qv := r.URL.Query()
	q := pihole.LogQuery{From: time.Now().Add(-spec.span), Limit: 50}
	switch o := qv.Get("outcome"); o {
	case "allowed", "blocked":
		q.Outcome = o
	}
	if c := qv.Get("client"); len(c) <= 64 {
		q.Client = c
	}
	if search := strings.TrimSpace(qv.Get("q")); len(search) <= 100 {
		q.Search = search
	}
	if b, err := strconv.ParseInt(qv.Get("before"), 10, 64); err == nil && b > 0 {
		q.Before = b
	}
	if a, err := strconv.ParseInt(qv.Get("after"), 10, 64); err == nil && a > 0 {
		q.After = a // the globe follows new rows with this
	}
	if n, err := strconv.Atoi(qv.Get("limit")); err == nil && n > 0 && n <= 500 {
		q.Limit = n
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	page, err := s.PH.Log(ctx, q)
	if err != nil {
		s.phUnavailable(w, err)
		return
	}
	writeJSON(w, 200, logResponse{phStatus{Available: true}, page})
}

type checkResponse struct {
	phStatus
	pihole.CheckResult
}

func (s *Server) piholeCheck(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimSuffix(strings.TrimSpace(strings.ToLower(r.URL.Query().Get("domain"))), ".")
	if name == "" || len(name) > 253 || !hostRe.MatchString(name) {
		writeErr(w, 400, "not a domain name")
		return
	}
	if s.PH == nil {
		s.phUnavailable(w, nil)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	res, err := s.PH.Check(ctx, name)
	if err != nil {
		s.phUnavailable(w, err)
		return
	}
	writeJSON(w, 200, checkResponse{phStatus{Available: true}, res})
}
