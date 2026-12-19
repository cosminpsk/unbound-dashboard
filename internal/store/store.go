// Package store keeps one row per minute of Unbound counter growth in SQLite,
// so the dashboard can show any time range after Unbound restarts.
package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

type Store struct{ db *sql.DB }

func Open(path string) (*Store, error) {
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`
CREATE TABLE IF NOT EXISTS samples (
  ts INTEGER PRIMARY KEY, -- unix seconds, start of the minute
  d  TEXT NOT NULL         -- JSON: counter deltas over the minute + gauges
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS resolved (
  domain     TEXT NOT NULL,
  ip         TEXT NOT NULL,
  first_seen INTEGER NOT NULL, -- unix seconds
  last_seen  INTEGER NOT NULL,
  PRIMARY KEY (domain, ip)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS resolved_last_seen ON resolved (last_seen);
CREATE TABLE IF NOT EXISTS blocked_checks (
  domain     TEXT PRIMARY KEY, -- a name Pi-hole blocked, looked up to place it on the map
  checked_at INTEGER NOT NULL,
  found      INTEGER NOT NULL  -- 1 if it had addresses
) WITHOUT ROWID;`)
	if err != nil {
		db.Close()
		return nil, fmt.Errorf("store: migrate: %w", err)
	}
	return &Store{db: db}, nil
}

func (s *Store) Close() error { return s.db.Close() }

// IsCounter says whether a stats key only ever grows (until Unbound resets its
// counters); everything else is a gauge: a current level such as memory used.
func IsCounter(k string) bool {
	switch {
	case strings.HasPrefix(k, "total.num."),
		strings.HasPrefix(k, "num."),
		strings.HasPrefix(k, "unwanted."),
		strings.HasPrefix(k, "histogram."),
		k == "total.requestlist.exceeded",
		k == "total.requestlist.overwritten":
		return true
	}
	return false
}

// Gauges kept with each sample, for "now" values and their history.
var gaugeKeys = []string{
	"mem.cache.rrset", "mem.cache.message", "mem.mod.iterator", "mem.mod.validator",
	"msg.cache.count", "rrset.cache.count", "infra.cache.count", "key.cache.count",
	"total.requestlist.current.all",
}

// Delta turns two stats snapshots a minute apart into one sample row:
// counter growth (only non-zero keys), the summed recursion time under
// "rec.sum" so averages can be combined across rows, and gauges under "g.".
// If any counter went down, Unbound reset them (restart or reload), so the
// current values are the growth since then.
func Delta(prev, cur map[string]float64) map[string]float64 {
	reset := cur["total.num.queries"] < prev["total.num.queries"] ||
		cur["time.up"] < prev["time.up"]
	if !reset {
		for k, v := range cur {
			if IsCounter(k) && v < prev[k] {
				reset = true
				break
			}
		}
	}
	base := prev
	if reset {
		base = map[string]float64{}
	}
	out := map[string]float64{}
	for k, v := range cur {
		if !IsCounter(k) {
			continue
		}
		if d := v - base[k]; d > 0 {
			out[k] = d
		}
	}
	// total.recursion.time.avg is a running average over recursivereplies.
	sum := func(m map[string]float64) float64 {
		return m["total.recursion.time.avg"] * m["total.num.recursivereplies"]
	}
	if d := sum(cur) - sum(base); d > 0 && out["total.num.recursivereplies"] > 0 {
		out["rec.sum"] = d
	}
	for _, k := range gaugeKeys {
		if v, ok := cur[k]; ok {
			out["g."+k] = v
		}
	}
	return out
}

func (s *Store) Put(ctx context.Context, ts time.Time, d map[string]float64) error {
	b, err := json.Marshal(d)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO samples (ts, d) VALUES (?, ?) ON CONFLICT(ts) DO UPDATE SET d = excluded.d`,
		ts.Unix(), string(b))
	return err
}

type Sample struct {
	TS time.Time
	D  map[string]float64
}

// Range returns samples with from <= ts < to, oldest first.
func (s *Store) Range(ctx context.Context, from, to time.Time) ([]Sample, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT ts, d FROM samples WHERE ts >= ? AND ts < ? ORDER BY ts`, from.Unix(), to.Unix())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []Sample
	for rows.Next() {
		var ts int64
		var d string
		if err := rows.Scan(&ts, &d); err != nil {
			return nil, err
		}
		m := map[string]float64{}
		if err := json.Unmarshal([]byte(d), &m); err != nil {
			continue
		}
		list = append(list, Sample{TS: time.Unix(ts, 0), D: m})
	}
	return list, rows.Err()
}

// First returns the time of the oldest sample (zero if none).
func (s *Store) First(ctx context.Context) (time.Time, error) {
	var ts sql.NullInt64
	err := s.db.QueryRowContext(ctx, `SELECT MIN(ts) FROM samples`).Scan(&ts)
	if err != nil || !ts.Valid {
		return time.Time{}, err
	}
	return time.Unix(ts.Int64, 0), nil
}

func (s *Store) Prune(ctx context.Context, before time.Time) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM samples WHERE ts < ?`, before.Unix()); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM resolved WHERE last_seen < ?`, before.Unix()); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM blocked_checks WHERE checked_at < ?`, before.Unix())
	return err
}

// chunks splits names into slices small enough for one SQL IN list.
func chunks(names []string) [][]string {
	var out [][]string
	for len(names) > 500 {
		out, names = append(out, names[:500]), names[500:]
	}
	return append(out, names)
}

func placeholders(n int) string { return strings.TrimSuffix(strings.Repeat("?,", n), ",") }

func anys(xs []string) []any {
	out := make([]any, len(xs))
	for i, x := range xs {
		out[i] = x
	}
	return out
}

// BlockedDue returns, in their given order, the names that were never
// looked up or were last looked up before olderThan.
func (s *Store) BlockedDue(ctx context.Context, names []string, olderThan time.Time) ([]string, error) {
	recent := map[string]bool{}
	for _, c := range chunks(names) {
		if len(c) == 0 {
			continue
		}
		rows, err := s.db.QueryContext(ctx, `SELECT domain FROM blocked_checks WHERE checked_at >= ? AND domain IN (`+placeholders(len(c))+`)`,
			append([]any{olderThan.Unix()}, anys(c)...)...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var d string
			if err := rows.Scan(&d); err != nil {
				rows.Close()
				return nil, err
			}
			recent[d] = true
		}
		rows.Close()
	}
	var due []string
	for _, n := range names {
		if !recent[n] {
			due = append(due, n)
		}
	}
	return due, nil
}

// MarkBlockedChecked records that a blocked name was looked up.
func (s *Store) MarkBlockedChecked(ctx context.Context, at time.Time, name string, found bool) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO blocked_checks (domain, checked_at, found) VALUES (?, ?, ?)
ON CONFLICT(domain) DO UPDATE SET checked_at = excluded.checked_at, found = excluded.found`, name, at.Unix(), found)
	return err
}

// AddressesFor returns each name's current addresses: those seen within a
// day of the newest sighting of that name.
func (s *Store) AddressesFor(ctx context.Context, domains []string) (map[string][]string, error) {
	out := map[string][]string{}
	for _, c := range chunks(domains) {
		if len(c) == 0 {
			continue
		}
		rows, err := s.db.QueryContext(ctx, `SELECT r.domain, r.ip FROM resolved r
JOIN (SELECT domain, max(last_seen) AS m FROM resolved WHERE domain IN (`+placeholders(len(c))+`) GROUP BY domain) n ON n.domain = r.domain
WHERE r.last_seen >= n.m - 86400 ORDER BY r.domain, r.last_seen DESC, r.ip`, anys(c)...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var d, ip string
			if err := rows.Scan(&d, &ip); err != nil {
				rows.Close()
				return nil, err
			}
			out[d] = append(out[d], ip)
		}
		rows.Close()
	}
	return out, nil
}

// Pair is a domain and one address it resolved to.
type Pair struct {
	Domain   string
	IP       string
	LastSeen time.Time
}

// SeeResolved records that each domain resolved to each of its addresses at
// time at, in one transaction.
func (s *Store) SeeResolved(ctx context.Context, at time.Time, pairs []Pair) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	st, err := tx.PrepareContext(ctx, `INSERT INTO resolved (domain, ip, first_seen, last_seen) VALUES (?, ?, ?, ?)
ON CONFLICT(domain, ip) DO UPDATE SET last_seen = MAX(last_seen, excluded.last_seen)`)
	if err != nil {
		return err
	}
	defer st.Close()
	for _, p := range pairs {
		if _, err := st.ExecContext(ctx, p.Domain, p.IP, at.Unix(), at.Unix()); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// ResolvedSince returns the domain/address pairs seen at or after from,
// most recently seen first.
func (s *Store) ResolvedSince(ctx context.Context, from time.Time) ([]Pair, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT domain, ip, last_seen FROM resolved WHERE last_seen >= ? ORDER BY last_seen DESC, domain`, from.Unix())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []Pair
	for rows.Next() {
		var p Pair
		var ts int64
		if err := rows.Scan(&p.Domain, &p.IP, &ts); err != nil {
			return nil, err
		}
		p.LastSeen = time.Unix(ts, 0)
		list = append(list, p)
	}
	return list, rows.Err()
}

// SaveSnapshot / LoadSnapshot keep the last raw stats snapshot, so a restart
// of this program can carry on from it instead of losing a minute.
func (s *Store) SaveSnapshot(ctx context.Context, at time.Time, m map[string]float64) error {
	b, err := json.Marshal(struct {
		At int64              `json:"at"`
		M  map[string]float64 `json:"m"`
	}{at.Unix(), m})
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO state (k, v) VALUES ('snapshot', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, string(b))
	return err
}

func (s *Store) LoadSnapshot(ctx context.Context) (time.Time, map[string]float64, error) {
	var v string
	err := s.db.QueryRowContext(ctx, `SELECT v FROM state WHERE k = 'snapshot'`).Scan(&v)
	if err == sql.ErrNoRows {
		return time.Time{}, nil, nil
	}
	if err != nil {
		return time.Time{}, nil, err
	}
	var snap struct {
		At int64              `json:"at"`
		M  map[string]float64 `json:"m"`
	}
	if err := json.Unmarshal([]byte(v), &snap); err != nil {
		return time.Time{}, nil, nil
	}
	return time.Unix(snap.At, 0), snap.M, nil
}
