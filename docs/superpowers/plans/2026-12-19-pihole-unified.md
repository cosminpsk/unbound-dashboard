# One DNS dashboard (Pi-hole + Unbound) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show Pi-hole's dashboard data, its request log and blocked/allowed
requests on the map inside the existing Unbound dashboard, read-only.

**Architecture:**
- A new `internal/pihole` package reads Pi-hole's two SQLite files
  read-only. The service joins group `pihole` for this.
- The server gains three JSON endpoints and extends `/api/map` with Pi-hole
  filters.
- The sampler places blocked names by resolving them through Unbound.
- The single-page front end gains new sections above the existing Unbound
  ones.

**Tech Stack:** Go 1.26, modernc.org/sqlite, miekg/dns, plain HTML/CSS/JS
(strict CSP).

**Spec:** `docs/superpowers/specs/2026-12-19-pihole-unified-design.md`

## Global Constraints

- **Never write to Pi-hole's files.**
  - Open with `file:<path>?mode=ro&_pragma=busy_timeout(2000)` and
    `query_only(1)`. Never `immutable=1`.
  - Paths come from env `PIHOLE_DB` (default `/etc/pihole/pihole-FTL.db`)
    and `PIHOLE_GRAVITY` (default `/etc/pihole/gravity.db`).
- **Status codes.**
  - blocked = 1, 4, 5, 6, 7, 8, 9, 10, 11, 15, 16, 18;
  - cache = 3; stale = 17; forwarded = 2, 14; retried = 12, 13 (count as
    forwarded); unknown = 0.
- **Query types.** 1 A, 2 AAAA, 3 ANY, 4 SRV, 5 SOA, 6 PTR, 7 TXT, 8 NAPTR,
  9 MX, 10 DS, 11 RRSIG, 12 DNSKEY, 13 NS, 14 OTHER, 15 SVCB, 16 HTTPS.
- **Ranges.** Use the existing `ranges` map (1h/1m, 24h/15m, 7d/1h,
  30d/6h). This replaces the spec's "10 min" wording; it is the dashboard's
  existing bucketing.
- **Colours.** Validated on #19191b:
  - cached `--series` #5b9df5;
  - blocked `--blocked` #e76624;
  - looked up `--lookedup` #00a888.
  - Blocked is always shown with the word "Blocked" or an icon, never
    colour alone. Status colours are not reused.
- **Untrusted text.** All Pi-hole strings (domains, device names) go into
  the DOM with textContent.
- **Failure handling.** If Pi-hole's files are unavailable, Pi-hole
  sections show "Pi-hole data unavailable: <reason>" and Unbound sections
  still render. API returns 200 with `"available": false, "error": "…"`.
- **Commits.** None: the owner hasn't asked for commits in this repo.
  "Commit" steps are replaced by `make check test`.

## Review Focus

1. **Pi-hole stopped or its file missing or locked:** endpoints answer
   `available:false` within about 2 s. The page doesn't hang, and the
   map falls back to all resolved names.
2. **Domain search with `%`, `_` or quotes:** LIKE patterns are escaped
   (`ESCAPE '\'`), parameters are bound, and the query never errors.
3. **A blocked name that also resolves in Unbound's cache** (from our own
   lookups): it shows as blocked, not allowed, on the map.
4. **A device with no name:** it shows its IP, and filters still work.
5. **A huge log** (the 91-day DB): paging stays fast via `id < before`
   with `timestamp >=` on the indexed column. There is no OFFSET.

---

### Task 1: `internal/pihole` reader: summary, log, domains, blocked names, check

**Files:**
- Create: `internal/pihole/pihole.go`, `internal/pihole/pihole_test.go`

**Interfaces:**
- Produces:
  - `type Reader struct{ FTLPath, GravityPath string }`, opened lazily.
    Its methods return `ErrUnavailable` wrapped with the reason when a file
    can't be opened or read.
  - `func Outcome(status int) string`: "blocked" | "cache" | "stale" |
    "forwarded" | "unknown".
  - `func TypeName(t int) string`.
  - `func (r *Reader) Summary(ctx, from, to time.Time, bucket time.Duration) (Summary, error)`.
    `Summary` has these fields:
    - `Total, Blocked, Cache, Stale, Forwarded int`;
    - `Series []Bucket{T int64; Blocked, Cache, Forwarded int}` (Cache
      includes stale);
    - `Types map[string]int`;
    - `Devices []Device{IP, Name string; Total, Blocked int; Series []int}`,
      sorted by Total desc, top 8;
    - `TopAllowed, TopBlocked []Count{Domain string; N int}` (10 each);
    - `ListDomains int` (gravity `info.gravity_count`);
    - `Newest int64` (max timestamp).
  - `func (r *Reader) Log(ctx, q LogQuery) (LogPage, error)`.
    - `LogQuery{From time.Time; Outcome string /*"", "allowed", "blocked"*/; Client, Search string; Before int64; Limit int}`.
    - `LogPage{Rows []LogRow; Next int64}`.
    - `LogRow{ID, Time int64; Type, Domain, Client, ClientName, Outcome, By string; ReplyMs *float64}`.
      `By` is a list address or comment for gravity blocks, "deny list",
      "regex", "upstream", "special domain", or "".
  - `func (r *Reader) Domains(ctx, from time.Time, client string) (map[string]DomainUse, error)`.
    `DomainUse{Allowed, Blocked int}`.
  - `func (r *Reader) BlockedNames(ctx, from time.Time, limit int) ([]string, error)`:
    distinct, most recent first.
  - `func (r *Reader) Check(ctx, domain string) (CheckResult, error)`.
    `CheckResult{Blocked bool; Matches []Match{Kind /*"list","deny","allow","regex-deny","regex-allow"*/, Source string}}`.
    It checks gravity exact matches on the domain and on `||<parent>^`
    for each parent (ABP style), plus enabled domainlist entries.
  - `func (r *Reader) Devices(ctx, from time.Time) ([]Device, error)` for
    filter options (IP + name, by total).

- [ ] **Step 1: Write failing tests.** The fixture is built in
  `t.TempDir()`:
  - a FTL-like DB with a plain table `queries(id, timestamp, type, status, domain, client, forward, reply_time, list_id)`,
    plus `client_by_id(id, ip, name)` and `network_addresses(network_id, ip, lastSeen, name)`;
  - a gravity-like DB with `info`, `gravity(domain, adlist_id)`,
    `adlist(id, address, comment, enabled)` and
    `domainlist(id, type, domain, enabled, comment)`.

  Tests:
  - `TestOutcome`: 1→blocked, 3→cache, 17→stale, 2→forwarded,
    14→forwarded, 16→blocked, 0→unknown.
  - `TestSummary`: 6 rows (2 blocked, 2 cache, 1 stale, 1 forwarded) give
    Total 6, Blocked 2, Cache 2, Stale 1, Forwarded 1. The bucket count
    equals span/bucket. Device names come from network_addresses.
    TopBlocked[0] is the most-blocked domain. ListDomains equals info's
    gravity_count.
  - `TestLogFiltersAndPaging`:
    - Limit 2 returns the newest 2 and Next is the last ID.
    - `Before: Next` returns the following rows.
    - Outcome "blocked" returns only blocked rows.
    - Search "a%b" matches nothing and doesn't error.
    - Search "ads" matches "ads.example".
  - `TestDomainsByClient`: the client filter limits the domains;
    allowed/blocked counts are correct.
  - `TestCheck`: gravity `||tracker.com^` blocks `x.tracker.com`; an exact
    domainlist deny gives Kind "deny"; an unknown domain gives
    Blocked false.
  - `TestUnavailable`: a missing file gives `errors.Is(err, ErrUnavailable)`.

- [ ] **Step 2:** `go test ./internal/pihole/` fails (package missing).
- [ ] **Step 3: Implement it.**
  - Two `*sql.DB` handles, opened on first use, each with
    `SetMaxOpenConns(2)`.
  - Queries read the `queries` view. Use
    `timestamp >= ? AND timestamp < ?`.
  - LIKE uses `ESCAPE '\'` on an escaped search string.
  - Device names: prefer `network_addresses.name`, then the newest
    non-empty `client_by_id.name`. Strip `.example-net.ts.net`: strip the
    longest common `.ts.net` suffix only when the name ends with
    `.ts.net`, keeping the first label.
  - `By` for gravity blocks: `list_id` ≤ -2 maps to adlist `-2 - list_id`,
    shown by comment or else address. Status 4/10 is "regex", 5/11 is
    "deny list", 6/7/8/18 is "upstream", 16 is "special domain".
- [ ] **Step 4:** `go test ./internal/pihole/` passes.

### Task 2: Store: blocked-lookup bookkeeping and latest addresses per domain

**Files:**
- Modify: `internal/store/store.go`, `internal/store/store_test.go`

**Interfaces:**
- Produces:
  - `func (s *Store) BlockedDue(ctx, names []string, olderThan time.Time) ([]string, error)`:
    the names never checked, or checked before olderThan.
  - `func (s *Store) MarkBlockedChecked(ctx, at time.Time, name string, found bool) error`.
  - `func (s *Store) AddressesFor(ctx, domains []string) (map[string][]string, error)`:
    for each domain, the addresses whose `last_seen` is within 24 h of
    that domain's newest `last_seen`.
  - New table `blocked_checks(domain TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, found INTEGER NOT NULL) WITHOUT ROWID`,
    pruned with `checked_at < before`.

- [ ] **Step 1:** Add the failing tests:
  - `TestBlockedDue`: names a and b; mark a as checked at t; due with
    olderThan t-1h gives [b]; with olderThan t+1s gives [a b].
  - `TestAddressesFor`: d has rows at t-48h (ip1) and t (ip2), and gets
    [ip2].
- [ ] **Step 2:** They fail.
- [ ] **Step 3:** Implement. Batch IN-lists in chunks of 500.
- [ ] **Step 4:** `go test ./internal/store/` passes.

### Task 3: Server: Pi-hole endpoints, map filters, blocked placement, wiring, unit file

**Files:**
- Create: `internal/server/piholeapi.go`, `internal/server/piholeapi_test.go`
- Modify:
  - `internal/server/server.go` (routes, `Server.PH *pihole.Reader`);
  - `internal/server/mapapi.go`;
  - `internal/server/sampler.go` (`Sampler.PH`, `Sampler.Resolver`, `placeBlocked`);
  - `internal/server/lookup.go` (make `exchange` a package func
    `exchangeDNS(ctx, addr, name, t, cd)` used by both);
  - `cmd/server/main.go`;
  - `deploy/unbound-dashboard.service` (`SupplementaryGroups=unbound pihole`,
    `Environment=PIHOLE_DB=…`, `Environment=PIHOLE_GRAVITY=…`).

**Interfaces:**
- Consumes: Task 1 Reader, Task 2 store functions.
- Produces (JSON):
  - `GET /api/pihole?range=`:
    - Shape: `{available, error?, range, bucketSec, from, to, total, blocked, cache, stale, forwarded, series:[{t,blocked,cache,forwarded}], types:{}, devices:[{ip,name,total,blocked,series:[]}], topAllowed:[{domain,n}], topBlocked:[{domain,n}], listDomains, newest, unbound:{queries, cacheHits}}`.
    - `unbound` comes from the stored samples for the same range, for the
      funnel split.
    - Responses are cached per range for 30 s.
  - `GET /api/log?range=&outcome=&client=&q=&before=`:
    `{available, error?, rows:[…LogRow json camelCase], next}`. 50 rows.
    `q` is at most 100 chars and `client` at most 64.
  - `GET /api/check?domain=`: `{available, error?, blocked, matches:[{kind,source}]}`.
    The domain is validated with the existing hostname regex from
    lookup.go; otherwise 400.
  - `GET /api/map` gains:
    - `filter=all|allowed|blocked` and `client=<ip>`.
    - Response adds `pihole:bool`, `devices:[{ip,name}]`, and per location
      `kind:"allowed"|"blocked"`. A place with both kinds yields two
      locations.
    - With Pi-hole available, names come from `PH.Domains(from, client)`,
      and addresses from `Store.AddressesFor`. A name with Blocked>0 and
      Allowed==0 is "blocked"; Allowed>0 is "allowed".
    - Without Pi-hole, behaviour is as today and every location is
      "allowed".
  - `placeBlocked` runs each minute after `seeResolved`:
    - `PH.BlockedNames(now-24h, 500)`, then
      `Store.BlockedDue(names, now-24h)`, first 50.
    - Each one is resolved via `exchangeDNS` with A and AAAA against
      `Sampler.Resolver`, with a 3 s timeout each.
    - Then `Store.SeeResolved(at, pairs)` and
      `MarkBlockedChecked(found = len(pairs)>0)`.

- [ ] **Step 1:** Failing tests in `piholeapi_test.go`. They build fixture
  files (reusing Task 1's fixture builder via an exported test helper is
  not possible across packages, so copy a minimal builder):
  - `TestPiholeUnavailable`: PH points at a missing path.
    `/api/pihole` gives 200 with `available:false`; `/api/log` the same.
  - `TestCheckRejectsBadName`: `/api/check?domain=a b` gives 400.
  - `TestMapKinds`:
    - The store has resolved rows for allowed.example → 1.1.1.1 and
      blocked.example → 8.8.8.8, and the fixture has allowed.example
      status 2 and blocked.example status 1.
    - Without Geo, `/api/map?filter=blocked` gives `domains==1`.
    - With `filter=allowed`, `domains==1`.
    - (Geo is nil in tests, so locations stay empty; the domain counts
      prove the filter.)
- [ ] **Step 2:** They fail.
- [ ] **Step 3:** Implement and wire `main.go` flags `-pihole-db` and
  `-pihole-gravity` from env.
- [ ] **Step 4:** `make check test` passes.

### Task 4: Front end: Pi-hole sections, log, map filters and blocked dots, check

**Files:**
- Modify: `web/static/index.html`, `web/static/app.js`, `web/static/app.css`

**Interfaces:**
- Consumes: Task 3 JSON.
- Produces (UI), top to bottom:
  1. **Header.** "DNS", subtitle "Pi-hole filters, Unbound resolves ·
     read-only", the status pill (both services), and "Manage in Pi-hole →"
     linking to `https://pihole.example-net.ts.net/admin/`.
  2. **Hero card "Queries".**
     - The total, plus a stacked column chart per bucket: blocked
       (bottom, orange), answered from cache (blue), looked up (aqua).
     - A legend with three entries, a 2px surface gap between segments,
       a tooltip per column listing all three, and a Table toggle.
  3. **Funnel card.**
     - Horizontal bars, one hue, each with count and share of total:
       Queries; Blocked; Answered by Pi-hole's cache (cache + stale);
       Sent to Unbound (forwarded); then that split into "Unbound cache
       (est.)" and "Full lookup (est.)" using `unbound.cacheHits/queries`.
     - Under it: "Answered without a full lookup: N%" =
       (cache + stale + est. Unbound hits) / (total − blocked).
  4. **Pi-hole tiles.** Queries; Blocked % (with count); Answered from
     cache %; Domains on blocklists; Devices.
  5. **Map card.**
     - A filter row: segmented All / Allowed / Blocked, and a device
       select ("All devices" + names).
     - Blocked locations are drawn as orange dots with no arcs.
     - The tooltip title is prefixed "Blocked ·" with the x icon.
     - The legend gains "Blocked (would have gone here)".
     - Group (cluster) logic treats kinds separately: a group is all one
       kind.
  6. **Request log card.**
     - Filters: outcome segmented control, device select, search input
       (debounced 300 ms).
     - Table columns: Time, Device, Domain, Type, Result (icon + word:
       Blocked [by], Cache, Stale cache, Looked up), Reply.
     - "Show older" uses `next`.
     - Each row's domain is a button "Show on map" when the current map
       data has it in some location's examples or domains set. Use
       `/api/map` names: add `names:[{domain, lat, lon, kind}]` capped at
       2000 in Task 3's map response.
     - Clicking scrolls to the map and pins that place.
  7. **Top allowed / Top blocked domains:** two cards using `rankedBars`.
  8. **Devices card.**
     - One row per device: name, total, blocked share, and a small
       single-hue sparkline of `series`. These are small multiples, so no
       per-device colours.
  9. **Query types:** `rankedBars` of `types`.
  10. **An "Unbound" section heading,** then the existing cards
      unchanged. The old hero becomes the card "Sent to Unbound", and its
      tile "Cache hit rate" gets the note "of what Pi-hole passed on".
  11. **The lookup box** also calls `/api/check` and shows a badge:
      "Blocked by <source>" (x icon, orange text kept in text tokens:
      icon coloured, words in --text) or "Not on any blocklist" (check
      icon).

- [ ] **Step 1:** Implement. Reuse `h`, `s`, `rankedBars`, `tableView`,
  `showTip`. New helpers:
  - `stackedChart(fig, series, keys, opts)`;
  - `sparkline(values)`;
  - `segmented(name, options, value, onChange)`.
- [ ] **Step 2:** `make check` passes.
- [ ] **Step 3:** Extend the scratchpad headless test (maptest.mjs) with:
  - the Pi-hole sections render (hero total > 0);
  - the log shows 50 rows and "Show older" adds rows;
  - outcome Blocked shows only "Blocked" rows;
  - map filter Blocked shows only orange dots;
  - "Show on map" pins a tooltip;
  - no page errors.

  Then screenshot phone and desktop and look at them.

### Task 5: Deploy and docs

- [ ] **Step 1:**
  - Install the unit file:
    `sudo install -m 644 deploy/unbound-dashboard.service /etc/systemd/system/`,
    then `daemon-reload` and `make deploy-local`.
  - Verify `/api/pihole` on the live service gives `available:true`.
- [ ] **Step 2:**
  - Update README: what's shown, the read-only Pi-hole access (group
    pihole, mode=ro), the privacy note (relies on the Tailscale access
    rule), and blocked-name lookups showing in Unbound's counters.
  - Update `deploy/install.sh` to add the env lines; they live in the
    unit file, so no script change beyond a comment.
  - Update the memory note.
