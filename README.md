# DNS dashboard (Pi-hole + Unbound)

A read-only dashboard for this Pi's DNS: what Pi-hole allowed and blocked, per device, with its request log, and how the Unbound recursive resolver behind it answered. It's reachable only inside the tailnet, at `https://unbound.<tailnet>.ts.net` (Tailscale Service `svc:unbound`). It never changes Pi-hole or Unbound: Pi-hole's own admin page (linked from the header) stays the place for settings and lists.

- **Backend:** Go (stdlib `net/http`), SQLite (`modernc.org/sqlite`, pure Go) for history, `github.com/miekg/dns` for the lookup tool, `github.com/oschwald/maxminddb-golang/v2` for IP locations.
- **Frontend:** one HTML page with plain CSS and JS, no build step, embedded in the binary. Hand-drawn SVG charts with crosshair tooltips, keyboard support and a table view per chart. Dark only, same tokens as household-expenses.
- **Reads Pi-hole's files read-only:** the query log `/etc/pihole/pihole-FTL.db` (`pihole:pihole 0640`, which the service reads through the `pihole` group) and the blocklists in `/etc/pihole/gravity.db`. Both are opened with SQLite's `mode=ro` and `query_only`, the unit's `ProtectSystem=strict` makes `/etc` read-only for the service as well, and no Pi-hole password or API session is involved. Pi-hole writes its log to the file once a minute, so the page runs up to a minute behind. If the files can't be read, the Pi-hole sections say so and the Unbound sections carry on. Paths: `-pihole-db` / `PIHOLE_DB`, `-pihole-gravity` / `PIHOLE_GRAVITY`.
- **Talks to Unbound** over its control socket (`/run/unbound.ctl`) with the `UBCT1` protocol, so it needs neither root nor `unbound-control`. Only read-only commands are allowed: `stats_noreset`, `status`, `dump_infra`, `get_option`, `dump_cache` (see `internal/unbound/control.go`). The service user gets socket access through the `unbound` group.

## What it shows

The page is ordered by importance, and each level looks different: the Pi-hole figures (queries, % blocked) and the map first, in the largest, brightest type; then the numbers worth checking (tiles, requests, top domains, devices, lookup) on filled cards; then background (funnel, query types, Unbound's summary) on outlined cards with softer text; and Unbound's technical detail (lookup times, answers, cache, counters, name servers) collapsed under **Resolver details**, which remembers whether you left it open. Text uses three inks, all at least 4.5:1 on the surfaces they sit on. The request log follows the same rule row by row: blocked requests are bright and bold, lookups bright, cache answers (repeats) dimmed, and time, device, type and reply time are small metadata. Back-to-back requests for the same name from the same device with the same result within 10 s (A + AAAA + HTTPS) are one row listing the types. It shows the newest 15 rows; **Show more** reveals the rest of the page of 50 requests, then **Show older** fetches more.

Pi-hole, from its query log (`queries` view) and gravity database:

| Section | Source |
|---|---|
| Queries over time, stacked: blocked, answered from Pi-hole's cache, looked up | `queries.status` per interval |
| Key numbers: queries, % blocked, % from cache, domains on blocklists, devices | `queries`, `gravity.info` |
| How queries were answered: blocked → Pi-hole cache → sent to Unbound → Unbound cache / full lookup | Pi-hole's counts; the last split applies Unbound's cache-hit ratio for the same range, so it's marked as an estimate |
| Query types; top allowed and top blocked domains | `queries` |
| Devices, with a sparkline each and their % blocked | `queries.client`, named from Pi-hole's `network_addresses` / `client_by_id` |
| Requests: newest-first log, filtered by allowed/blocked, device and domain search, 50 at a time; a blocked row names the list or rule that blocked it | `queries`, `adlist`, `domainlist` |
| Look up a name also says whether Pi-hole would block it, and by which list or rule | `gravity` (exact names, plus ABP-style entries for every parent domain), `domainlist` (exact and regex; allow rules win) |

Unbound:

| Section | Source |
|---|---|
| Status: version, uptime | `status` |
| Queries, cache hit rate, prefetches, stale answers served | `stats_noreset` counters, sampled every minute |
| Lookup time over time, and as a distribution | `total.recursion.time.*` and the `histogram.*` buckets (needs `extended-statistics: yes`) |
| Response codes, record types, DNSSEC secure/bogus answers, transport, timeouts | extended counters |
| Cache memory against the configured size, entry counts | `mem.*`, `*.cache.count`, `get_option rrset-cache-size` / `msg-cache-size` |
| Authoritative name servers with round-trip time, timeout, lameness | `dump_infra` (the infrastructure cache) |
| World map of where requests go (allowed and blocked, per device), and names per country | names from Pi-hole's log, addresses from Unbound's `dump_cache` each minute (A/AAAA answers, CNAMEs followed), located with DB-IP |
| Look up a name: answer, DNSSEC status, time, cache hit | a DNS query to Unbound on `127.0.0.1:5335`; a SERVFAIL is retried with CD set to tell DNSSEC failures apart |

Each minute the sampler stores how much every counter grew (one SQLite row per minute, kept 30 days). Counter resets from an Unbound restart or reload are detected. If the dashboard was down for more than 3 minutes, that stretch is left as a gap rather than counted in one minute. Range presets: 1h (per minute), 24h (15 min), 7d (1 h), 30d (6 h).

## The map

With Pi-hole's log available, the map shows the names your devices asked for in the range: **blue** where allowed requests went, **orange** where blocked ones would have gone (tooltips and the legend say "Blocked" too, so colour isn't the only cue). The filters above it pick all, allowed or blocked, and one device. Blocked names never reach Unbound, so the sampler looks up to 50 recently blocked names a minute directly at Unbound (A and AAAA only; each name rechecked at most once a day) to learn their addresses. Nothing connects to them, but these lookups do count in Unbound's own query and cache numbers. "Show on map" in the request log zooms to a name's place and pins its tooltip. Without Pi-hole's log, the map falls back to every name Unbound resolved.

Each minute the sampler also reads the cache (`dump_cache`) and records every name that got a successful A or AAAA answer and the addresses it resolved to (CNAMEs followed), with first and last time seen. Unbound's own lookups of name-server addresses are left out: they're cached with security status 0 (never validated), while every client query has been through the validator. Expired entries aren't in the dump, so a name with a TTL under a minute can be missed.

Addresses are located with DB-IP's free *IP to City Lite* database (CC BY 4.0), which the service downloads to `/var/lib/unbound-dashboard/` on first start and refreshes each month. Lookups happen on the Pi; no address or name is sent anywhere. The base map is Natural Earth 1:110m countries (public domain) in the Equal Earth projection, pre-built into `web/static/world.json` by `make map`. Lines run from home to the 40 busiest places, each with a pulse travelling outward (two for the busiest); pulses are off when the device asks for reduced motion and pause while the page is hidden. Home is found from this network's public IP, which Unbound learns by asking Google's authoritative servers for `o-o.myaddr.l.google.com` TXT (no IP-lookup service), then placed with the same database. Set `HOME_LAT`, `HOME_LON` (and optionally `HOME_LABEL`) in the unit to pin it instead.

Using the map:

- **Full screen:** the ⤢ button lays the map over the whole page, shaped to the screen (a phone held upright gets a tall map), with the filters on top. Every drag moves the map and, with a mouse, a plain scroll zooms. ×, Esc or the phone's Back gesture closes it and returns to the same place on the page. It keeps your zoom; ⟲ refits. (iPhone Safari can't make page elements truly full screen, so the browser bar stays; added to the Home Screen, the dashboard opens without it.)
- **Opens fitted** to home and every place (with the arcs), clear of the zoom buttons. It refits on each refresh until you zoom or pan, then stays where you left it; ⟲ (or 0) fits it again.
- **Groups:** places that would overlap on screen (closer than 12 px) are drawn as one numbered dot, the count being how many places it holds. Zoom in and they split apart; tap or click a group to zoom in just far enough to pull out its outermost place. Hovering a group lists its places. Places too close to separate even at the deepest zoom (64×) say so, and the Table lists each one.
- **Zoom:** pinch, the + and − buttons, double-tap or double-click, or Ctrl/⌘ + scroll (a plain scroll still scrolls the page). Dots and lines keep the same size on screen at any zoom.
- **Move:** drag. On a phone, a vertical swipe over the fitted map scrolls the page as usual; once you zoom or pan, a finger on the map moves the map instead (⟲ hands scrolling back).
- **Details:** tap or click a dot (home included) to pin its tooltip; tap it again, tap empty map, or press Esc to close. With a mouse, hovering previews. The "Home" label moves to whichever side covers the fewest places.
- **Keyboard:** focus the map, then + − 0 to zoom, arrow keys to step through places and groups, Enter to open a group. The Table button lists every place.

Large services answer from the server nearest the resolver, so most names land close to home, and anycast networks (Cloudflare, Google) are placed where the database says the address is registered.

Unbound's own cache hit rate is low by design: Pi-hole answers repeat queries from its cache, so Unbound mostly sees names it hasn't been asked for recently.

## Layout

```
cmd/server/          main: flags/env, wiring
internal/unbound/    control-socket client + parsers (stats, status, infra)
internal/store/      SQLite samples, counter deltas, reset detection
internal/server/     HTTP API, minute sampler, lookup tool
internal/geo/        IP location database: download, monthly refresh, lookups
web/static/          index.html, app.css, app.js, world.json, icons (embedded)
tools/worldmap/      builds world.json from Natural Earth
deploy/              systemd unit, install script
```

## API

- `GET /api/overview?range=1h|24h|7d|30d`: totals, time series, histogram, response codes, record types, live gauges and limits
- `GET /api/servers`: infrastructure cache, slowest first
- `GET /api/map?range=…&filter=all|allowed|blocked&client=<ip>`: names grouped by location and kind (with examples), by country, located names for "Show on map", and the device list
- `GET /api/pihole?range=…`: Pi-hole summary (series, outcomes, types, devices, top domains, blocklist size) plus Unbound's queries and cache hits over the same range; `{"available": false, "error": …}` when Pi-hole's files can't be read
- `GET /api/log?range=…&outcome=allowed|blocked&client=<ip>&q=<text>&before=<id>`: 50 requests, newest first; `next` is the `before` for the following page
- `GET /api/check?domain=…`: whether Pi-hole's lists and rules block a name, and which ones match
- `POST /api/lookup` `{"name": "example.com", "type": "A"}`: an IP address does a reverse (PTR) lookup

## Develop and deploy (on the Pi)

```sh
make test check
make dev            # http://127.0.0.1:8096, history in data/dev.db
make install-local  # first time: user, unit, extended-statistics, tailscale serve
make deploy-local   # rebuild + restart
make logs
```

Before the first `install-local`, create `svc:unbound` in the Tailscale admin console (endpoint `tcp:443`, tag `tag:home-server`, an auto-approver for that tag and an access rule on port 443).

**Who can see it:** the dashboard has no login of its own; the Tailscale access rule is the only gate, and the request log shows every device's lookups. Grant `svc:unbound` to `autogroup:owner` and/or `autogroup:admin` (or named users) rather than `autogroup:member`, and make sure no broader allow-all rule covers it too. DNS itself (port 53 on the Pi) is a separate rule and is unaffected. If the Pi advertises the service before it exists, it stays unapproved until it re-advertises: `sudo tailscale serve drain svc:unbound && sudo tailscale serve advertise svc:unbound`.

## License

[MIT](LICENSE). The bundled three.js is also MIT ([its licence](licenses/three.txt)), and the country outlines come from Natural Earth (public domain).
