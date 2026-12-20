// Package pihole reads Pi-hole v6's own SQLite files, read-only: the query
// log (pihole-FTL.db) and the blocklists (gravity.db). It never writes to
// them; the dashboard's service account only has read access anyway.
package pihole

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

// ErrUnavailable wraps every failure to open or read Pi-hole's files, so
// callers can show "Pi-hole data unavailable" and carry on.
var ErrUnavailable = errors.New("pihole data unavailable")

// Status codes from Pi-hole's documented list (docs: query database).
var (
	blockedStatus = []int{1, 4, 5, 6, 7, 8, 9, 10, 11, 15, 16, 18}
	allowedStatus = []int{2, 3, 12, 13, 14, 17}
)

// Outcome sorts a Pi-hole status code into what the dashboard shows.
func Outcome(status int) string {
	switch status {
	case 1, 4, 5, 6, 7, 8, 9, 10, 11, 15, 16, 18:
		return "blocked"
	case 3:
		return "cache"
	case 17:
		return "stale"
	case 2, 12, 13, 14:
		return "forwarded"
	}
	return "unknown"
}

var typeNames = map[int]string{1: "A", 2: "AAAA", 3: "ANY", 4: "SRV", 5: "SOA", 6: "PTR", 7: "TXT", 8: "NAPTR",
	9: "MX", 10: "DS", 11: "RRSIG", 12: "DNSKEY", 13: "NS", 14: "OTHER", 15: "SVCB", 16: "HTTPS"}

// TypeName turns Pi-hole's query type number into its record type.
func TypeName(t int) string {
	if n, ok := typeNames[t]; ok {
		return n
	}
	return "TYPE" + strconv.Itoa(t)
}

func inList(xs []int) string {
	s := make([]string, len(xs))
	for i, x := range xs {
		s[i] = strconv.Itoa(x)
	}
	return "(" + strings.Join(s, ",") + ")"
}

var (
	blockedIn = inList(blockedStatus)
	allowedIn = inList(allowedStatus)
)

// Reader opens Pi-hole's files on first use and reopens them after a
// failure (Pi-hole restarting, say).
type Reader struct {
	FTLPath, GravityPath string

	mu           sync.Mutex
	ftl, gravity *sql.DB
}

func openRO(path string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", "file:"+path+"?mode=ro&_pragma=busy_timeout(2000)&_pragma=query_only(1)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(2)
	db.SetConnMaxIdleTime(5 * time.Minute)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, err
	}
	// A missing file can still "open" read-only; reading the schema proves it's there.
	if _, err := db.ExecContext(ctx, "SELECT count(*) FROM sqlite_master"); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

func (r *Reader) db(which string) (*sql.DB, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	h, path := &r.ftl, r.FTLPath
	if which == "gravity" {
		h, path = &r.gravity, r.GravityPath
	}
	if *h == nil {
		db, err := openRO(path)
		if err != nil {
			return nil, fmt.Errorf("%w: %s: %v", ErrUnavailable, path, err)
		}
		*h = db
	}
	return *h, nil
}

// fail wraps a read error and drops the handle so the next call reopens.
func (r *Reader) fail(which string, err error) error {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	r.mu.Lock()
	h := &r.ftl
	if which == "gravity" {
		h = &r.gravity
	}
	if *h != nil {
		(*h).Close()
		*h = nil
	}
	r.mu.Unlock()
	return fmt.Errorf("%w: %v", ErrUnavailable, err)
}

// ---------------------------------------------------------------- devices

// deviceNames maps client addresses to names Pi-hole learned (reverse
// lookups), with the tailnet suffix trimmed: "phone.example-net.ts.net" → "phone".
func (r *Reader) deviceNames(ctx context.Context, db *sql.DB) map[string]string {
	names := map[string]string{}
	if rows, err := db.QueryContext(ctx, `SELECT ip, name FROM client_by_id WHERE name IS NOT NULL AND name != '' ORDER BY id`); err == nil {
		for rows.Next() {
			var ip, name string
			if rows.Scan(&ip, &name) == nil {
				names[ip] = shortName(name)
			}
		}
		rows.Close()
	}
	if rows, err := db.QueryContext(ctx, `SELECT ip, name FROM network_addresses WHERE name IS NOT NULL AND name != ''`); err == nil {
		for rows.Next() {
			var ip, name string
			if rows.Scan(&ip, &name) == nil {
				names[ip] = shortName(name)
			}
		}
		rows.Close()
	}
	return names
}

func shortName(n string) string {
	if strings.HasSuffix(n, ".ts.net") {
		if i := strings.IndexByte(n, '.'); i > 0 {
			return n[:i]
		}
	}
	return n
}

// Device is one client of Pi-hole.
type Device struct {
	IP      string `json:"ip"`
	Name    string `json:"name"`
	Total   int    `json:"total"`
	Blocked int    `json:"blocked"`
	Series  []int  `json:"series,omitempty"` // queries per bucket
}

// Devices lists clients seen since from, busiest first, for filter menus.
func (r *Reader) Devices(ctx context.Context, from time.Time) ([]Device, error) {
	db, err := r.db("ftl")
	if err != nil {
		return nil, err
	}
	rows, err := db.QueryContext(ctx, `SELECT client, count(*), sum(status IN `+blockedIn+`) FROM queries WHERE timestamp >= ? GROUP BY client ORDER BY 2 DESC`, from.Unix())
	if err != nil {
		return nil, r.fail("ftl", err)
	}
	defer rows.Close()
	names := r.deviceNames(ctx, db)
	var out []Device
	for rows.Next() {
		var d Device
		if err := rows.Scan(&d.IP, &d.Total, &d.Blocked); err != nil {
			return nil, r.fail("ftl", err)
		}
		d.Name = names[d.IP]
		out = append(out, d)
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------- summary

type Bucket struct {
	T         int64 `json:"t"`
	Blocked   int   `json:"blocked"`
	Cache     int   `json:"cache"` // includes stale-cache answers
	Forwarded int   `json:"forwarded"`
}

type Count struct {
	Domain string `json:"domain"`
	N      int    `json:"n"`
}

// Summary is what Pi-hole's own home page shows, for one time range.
type Summary struct {
	Total       int            `json:"total"`
	Blocked     int            `json:"blocked"`
	Cache       int            `json:"cache"`
	Stale       int            `json:"stale"`
	Forwarded   int            `json:"forwarded"`
	Series      []Bucket       `json:"series"`
	Types       map[string]int `json:"types"`
	Devices     []Device       `json:"devices"`
	TopAllowed  []Count        `json:"topAllowed"`
	TopBlocked  []Count        `json:"topBlocked"`
	ListDomains int            `json:"listDomains"`
	Newest      int64          `json:"newest"`
}

const maxDevices = 8

func (r *Reader) Summary(ctx context.Context, from, to time.Time, bucket time.Duration) (Summary, error) {
	out := Summary{Types: map[string]int{}, Devices: []Device{}, TopAllowed: []Count{}, TopBlocked: []Count{}}
	db, err := r.db("ftl")
	if err != nil {
		return out, err
	}
	bs := int64(bucket / time.Second)
	n := int((to.Sub(from) + bucket - 1) / bucket)
	out.Series = make([]Bucket, n)
	for i := range out.Series {
		out.Series[i].T = from.Unix() + int64(i)*bs
	}
	// One pass over the range, grouped finely enough for every breakdown.
	rows, err := db.QueryContext(ctx, `SELECT CAST((timestamp - ?) / ? AS INTEGER), status, type, client, count(*), CAST(max(timestamp) AS INTEGER)
FROM queries WHERE timestamp >= ? AND timestamp < ? GROUP BY 1, 2, 3, 4`, from.Unix(), bs, from.Unix(), to.Unix())
	if err != nil {
		return out, r.fail("ftl", err)
	}
	devs := map[string]*Device{}
	devSeries := map[string][]int{}
	for rows.Next() {
		var b, status, typ, cnt int
		var client string
		var newest int64
		if err := rows.Scan(&b, &status, &typ, &client, &cnt, &newest); err != nil {
			rows.Close()
			return out, r.fail("ftl", err)
		}
		if newest > out.Newest {
			out.Newest = newest
		}
		out.Total += cnt
		out.Types[TypeName(typ)] += cnt
		d := devs[client]
		if d == nil {
			d = &Device{IP: client}
			devs[client] = d
			devSeries[client] = make([]int, n)
		}
		d.Total += cnt
		if b >= 0 && b < n {
			devSeries[client][b] += cnt
		}
		var bk *Bucket
		if b >= 0 && b < n {
			bk = &out.Series[b]
		} else {
			bk = &Bucket{}
		}
		switch Outcome(status) {
		case "blocked":
			out.Blocked += cnt
			d.Blocked += cnt
			bk.Blocked += cnt
		case "cache":
			out.Cache += cnt
			bk.Cache += cnt
		case "stale":
			out.Stale += cnt
			bk.Cache += cnt
		case "forwarded":
			out.Forwarded += cnt
			bk.Forwarded += cnt
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return out, r.fail("ftl", err)
	}
	names := r.deviceNames(ctx, db)
	for ip, d := range devs {
		d.Name = names[ip]
		d.Series = devSeries[ip]
		out.Devices = append(out.Devices, *d)
	}
	sort.Slice(out.Devices, func(i, j int) bool {
		if out.Devices[i].Total != out.Devices[j].Total {
			return out.Devices[i].Total > out.Devices[j].Total
		}
		return out.Devices[i].IP < out.Devices[j].IP
	})
	if len(out.Devices) > maxDevices {
		out.Devices = out.Devices[:maxDevices]
	}
	if out.TopAllowed, err = r.top(ctx, db, from, to, allowedIn); err != nil {
		return out, err
	}
	if out.TopBlocked, err = r.top(ctx, db, from, to, blockedIn); err != nil {
		return out, err
	}
	if g, err := r.db("gravity"); err == nil {
		var v string
		if err := g.QueryRowContext(ctx, `SELECT value FROM info WHERE property = 'gravity_count'`).Scan(&v); err == nil {
			out.ListDomains, _ = strconv.Atoi(v)
		}
	}
	return out, nil
}

func (r *Reader) top(ctx context.Context, db *sql.DB, from, to time.Time, statusIn string) ([]Count, error) {
	rows, err := db.QueryContext(ctx, `SELECT domain, count(*) FROM queries WHERE timestamp >= ? AND timestamp < ? AND status IN `+statusIn+`
GROUP BY domain ORDER BY 2 DESC, 1 LIMIT 10`, from.Unix(), to.Unix())
	if err != nil {
		return nil, r.fail("ftl", err)
	}
	defer rows.Close()
	out := []Count{}
	for rows.Next() {
		var c Count
		if err := rows.Scan(&c.Domain, &c.N); err != nil {
			return nil, r.fail("ftl", err)
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------- log

type LogQuery struct {
	From    time.Time
	Outcome string // "", "allowed" or "blocked"
	Client  string // exact client address
	Search  string // substring of the domain
	Before  int64  // only rows with a smaller id (paging)
	After   int64  // only rows with a larger id (following new rows)
	Limit   int
}

type LogRow struct {
	ID         int64    `json:"id"`
	Time       int64    `json:"time"`
	Type       string   `json:"type"`
	Domain     string   `json:"domain"`
	Client     string   `json:"client"`
	ClientName string   `json:"clientName"`
	Outcome    string   `json:"outcome"`
	By         string   `json:"by,omitempty"` // what blocked it
	ReplyMs    *float64 `json:"replyMs"`
}

type LogPage struct {
	Rows []LogRow `json:"rows"`
	Next int64    `json:"next"` // pass as Before for the next page; 0 at the end
}

func likeEscape(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return "%" + r.Replace(s) + "%"
}

func (r *Reader) Log(ctx context.Context, q LogQuery) (LogPage, error) {
	page := LogPage{Rows: []LogRow{}}
	db, err := r.db("ftl")
	if err != nil {
		return page, err
	}
	if q.Limit <= 0 || q.Limit > 500 {
		q.Limit = 50
	}
	where := []string{"timestamp >= ?"}
	args := []any{q.From.Unix()}
	if q.Before > 0 {
		where, args = append(where, "id < ?"), append(args, q.Before)
	}
	if q.After > 0 {
		where, args = append(where, "id > ?"), append(args, q.After)
	}
	switch q.Outcome {
	case "blocked":
		where = append(where, "status IN "+blockedIn)
	case "allowed":
		where = append(where, "status IN "+allowedIn)
	}
	if q.Client != "" {
		where, args = append(where, "client = ?"), append(args, q.Client)
	}
	if q.Search != "" {
		where, args = append(where, `domain LIKE ? ESCAPE '\'`), append(args, likeEscape(strings.ToLower(q.Search)))
	}
	args = append(args, q.Limit)
	rows, err := db.QueryContext(ctx, `SELECT id, CAST(timestamp AS INTEGER), type, status, domain, client, reply_time, list_id FROM queries
WHERE `+strings.Join(where, " AND ")+` ORDER BY id DESC LIMIT ?`, args...)
	if err != nil {
		return page, r.fail("ftl", err)
	}
	type raw struct {
		status int
		listID sql.NullInt64
	}
	var raws []raw
	for rows.Next() {
		var lr LogRow
		var typ, status int
		var reply sql.NullFloat64
		var listID sql.NullInt64
		if err := rows.Scan(&lr.ID, &lr.Time, &typ, &status, &lr.Domain, &lr.Client, &reply, &listID); err != nil {
			rows.Close()
			return page, r.fail("ftl", err)
		}
		lr.Type, lr.Outcome = TypeName(typ), Outcome(status)
		if reply.Valid {
			v := reply.Float64 * 1000
			lr.ReplyMs = &v
		}
		page.Rows = append(page.Rows, lr)
		raws = append(raws, raw{status, listID})
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return page, r.fail("ftl", err)
	}
	names := r.deviceNames(ctx, db)
	lists := r.listNames(ctx)
	for i := range page.Rows {
		page.Rows[i].ClientName = names[page.Rows[i].Client]
		page.Rows[i].By = blockedBy(raws[i].status, raws[i].listID, lists)
	}
	if len(page.Rows) == q.Limit {
		page.Next = page.Rows[len(page.Rows)-1].ID
	}
	return page, nil
}

// listNames maps adlist ids to their comment, or address if uncommented.
func (r *Reader) listNames(ctx context.Context) map[int64]string {
	out := map[int64]string{}
	g, err := r.db("gravity")
	if err != nil {
		return out
	}
	rows, err := g.QueryContext(ctx, `SELECT id, address, coalesce(comment, '') FROM adlist`)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var addr, comment string
		if rows.Scan(&id, &addr, &comment) == nil {
			out[id] = listLabel(addr, comment)
		}
	}
	return out
}

// listLabel names a blocklist by its comment, unless the comment is Pi-hole's
// "Migrated from …" note, which says nothing about the list.
func listLabel(address, comment string) string {
	if comment != "" && !strings.HasPrefix(comment, "Migrated from") {
		return comment
	}
	return address
}

func blockedBy(status int, listID sql.NullInt64, lists map[int64]string) string {
	switch status {
	case 1, 9:
		// Gravity blocks store -2 - adlist.id (docs: query database).
		if listID.Valid && listID.Int64 <= -2 {
			if n, ok := lists[-2-listID.Int64]; ok {
				return n
			}
		}
		return "blocklist"
	case 4, 10:
		return "regex"
	case 5, 11:
		return "deny list"
	case 6, 7, 8, 18:
		return "upstream"
	case 15:
		return "database busy"
	case 16:
		return "special domain"
	}
	return ""
}

// ---------------------------------------------------------------- domains

type DomainUse struct {
	Allowed int `json:"allowed"`
	Blocked int `json:"blocked"`
	// Per device (client address): its allowed and blocked requests.
	Clients map[string]ClientUse `json:"clients,omitempty"`
}

type ClientUse struct {
	Allowed int `json:"allowed"`
	Blocked int `json:"blocked"`
}

// Domains counts allowed and blocked requests per name since from,
// optionally for one client, with each device's share.
func (r *Reader) Domains(ctx context.Context, from time.Time, client string) (map[string]DomainUse, error) {
	db, err := r.db("ftl")
	if err != nil {
		return nil, err
	}
	q := `SELECT domain, client, sum(status IN ` + allowedIn + `), sum(status IN ` + blockedIn + `) FROM queries WHERE timestamp >= ?`
	args := []any{from.Unix()}
	if client != "" {
		q, args = q+" AND client = ?", append(args, client)
	}
	rows, err := db.QueryContext(ctx, q+" GROUP BY domain, client", args...)
	if err != nil {
		return nil, r.fail("ftl", err)
	}
	defer rows.Close()
	out := map[string]DomainUse{}
	for rows.Next() {
		var d, c string
		var cu ClientUse
		if err := rows.Scan(&d, &c, &cu.Allowed, &cu.Blocked); err != nil {
			return nil, r.fail("ftl", err)
		}
		u := out[d]
		u.Allowed += cu.Allowed
		u.Blocked += cu.Blocked
		if cu.Allowed > 0 || cu.Blocked > 0 {
			if u.Clients == nil {
				u.Clients = map[string]ClientUse{}
			}
			u.Clients[c] = cu
		}
		out[d] = u
	}
	return out, rows.Err()
}

// BlockedNames lists distinct blocked names since from, most recent first.
func (r *Reader) BlockedNames(ctx context.Context, from time.Time, limit int) ([]string, error) {
	db, err := r.db("ftl")
	if err != nil {
		return nil, err
	}
	rows, err := db.QueryContext(ctx, `SELECT domain, CAST(max(timestamp) AS INTEGER) FROM queries WHERE timestamp >= ? AND status IN `+blockedIn+`
GROUP BY domain ORDER BY 2 DESC LIMIT ?`, from.Unix(), limit)
	if err != nil {
		return nil, r.fail("ftl", err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var d string
		var ts int64
		if err := rows.Scan(&d, &ts); err != nil {
			return nil, r.fail("ftl", err)
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------- check

type Match struct {
	Kind   string `json:"kind"` // list, deny, regex-deny, allow, regex-allow
	Source string `json:"source"`
}

type CheckResult struct {
	Blocked bool    `json:"blocked"`
	Matches []Match `json:"matches"`
}

// Check says whether Pi-hole's lists would block a name, and why. It
// mirrors Pi-hole's order: allow entries win over deny entries and lists.
func (r *Reader) Check(ctx context.Context, domain string) (CheckResult, error) {
	out := CheckResult{Matches: []Match{}}
	g, err := r.db("gravity")
	if err != nil {
		return out, err
	}
	domain = strings.ToLower(strings.TrimSuffix(domain, "."))
	cands := []any{domain}
	for d := domain; d != ""; {
		cands = append(cands, "||"+d+"^")
		i := strings.IndexByte(d, '.')
		if i < 0 {
			break
		}
		d = d[i+1:]
	}
	ph := strings.TrimSuffix(strings.Repeat("?,", len(cands)), ",")
	rows, err := g.QueryContext(ctx, `SELECT DISTINCT coalesce(a.address, 'blocklist'), coalesce(a.comment, '') FROM gravity g
LEFT JOIN adlist a ON a.id = g.adlist_id WHERE g.domain IN (`+ph+`) AND coalesce(a.enabled, 1)`, cands...)
	if err != nil {
		return out, r.fail("gravity", err)
	}
	var lists []Match
	for rows.Next() {
		var addr, comment string
		if rows.Scan(&addr, &comment) == nil {
			lists = append(lists, Match{"list", listLabel(addr, comment)})
		}
	}
	rows.Close()

	rows, err = g.QueryContext(ctx, `SELECT type, domain, coalesce(comment, '') FROM domainlist WHERE enabled`)
	if err != nil {
		return out, r.fail("gravity", err)
	}
	var deny, regexDeny, allow, regexAllow []Match
	for rows.Next() {
		var typ int
		var entry, comment string
		if rows.Scan(&typ, &entry, &comment) != nil {
			continue
		}
		src := entry
		if comment != "" {
			src = entry + " (" + comment + ")"
		}
		switch typ {
		case 0:
			if strings.EqualFold(entry, domain) {
				allow = append(allow, Match{"allow", src})
			}
		case 1:
			if strings.EqualFold(entry, domain) {
				deny = append(deny, Match{"deny", src})
			}
		case 2, 3:
			// Pi-hole regexes are POSIX ERE, optionally followed by ;options.
			pat, _, _ := strings.Cut(entry, ";")
			re, err := regexp.Compile(pat)
			if err != nil || !re.MatchString(domain) {
				continue
			}
			if typ == 2 {
				regexAllow = append(regexAllow, Match{"regex-allow", src})
			} else {
				regexDeny = append(regexDeny, Match{"regex-deny", src})
			}
		}
	}
	rows.Close()
	out.Matches = append(append(append(append(append(out.Matches, lists...), deny...), regexDeny...), allow...), regexAllow...)
	out.Blocked = len(allow)+len(regexAllow) == 0 && len(lists)+len(deny)+len(regexDeny) > 0
	return out, nil
}
