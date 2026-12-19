# One DNS dashboard: Pi-hole + Unbound

Date: 2026-12-19. Status: draft for approval.

## Intent

The Pi runs Pi-hole (filtering, first cache) in front of Unbound (recursive
resolver, second cache). Today each has its own dashboard, and each tells half
the story: the Unbound dashboard's "cache hit rate 1%" looks broken only
because Pi-hole answers repeats before Unbound sees them.

The owner wants one place that shows what Pi-hole's dashboard shows, the log
of allowed and blocked requests, and those requests on the existing world map,
next to everything the Unbound dashboard already shows. It is for looking, not
managing: Pi-hole's own admin page stays for blocklists and settings.

## Goals

1. **Pi-hole's dashboard, shown here.** Everything Pi-hole's home page
   displays, read-only:
   - totals: queries, blocked, % blocked, domains on blocklists;
   - queries over time, split into blocked / answered from cache /
     looked up (forwarded);
   - per-device activity over time;
   - query types; where answers came from (blocklist, cache, Unbound);
   - top allowed domains, top blocked domains, top devices (all queries
     and blocked).
2. **The request log.** Recent requests: time, device, domain, type, outcome
   (blocked and by what, answered from cache, answered stale, looked up),
   and reply time. Filters: allowed / blocked, device, domain search. Paged,
   newest first.
3. **Requests on the map.** The map gets filters for all / allowed /
   blocked and for device.
   - Allowed requests are placed where their names resolved (Unbound's
     cache, as today).
   - Blocked requests are placed where they would have gone, in a second
     colour.
   - A log row can be opened on the map.
4. **The whole path at the top.** A funnel replaces the misleading tile:
   queries → blocked → answered by Pi-hole's cache → answered by Unbound's
   cache → full lookups. It also gives "answered without a full lookup: N%".
5. **"Is this blocked?"** in the lookup box: whether a domain is on a
   blocklist or an allow/deny entry, and which one.

## Non-goals

- Changing anything in Pi-hole: lists, allow/deny, settings, pausing
  blocking. Pi-hole's admin page is linked ("Manage in Pi-hole →").
- Replacing Pi-hole's admin page.
- Live-to-the-second numbers. A minute behind is fine.

## Anti-goals (would be a failure even if it works)

- The dashboard can write to Pi-hole, or holds a password that could.
- Pi-hole slows down, or its database gets locked, because of the
  dashboard.
- The dashboard breaks when Pi-hole is stopped or upgraded. Pi-hole
  sections should say "Pi-hole data unavailable" while the Unbound parts
  keep working.
- Looking up blocked names lets a tracker learn anything. They are DNS
  lookups only: nothing connects to them, and the lookups go to Unbound
  directly, never through Pi-hole.

## Constraints and facts (checked on the Pi)

- **The database file.** Pi-hole v6 (FTL 6.9) logs every query to
  `/etc/pihole/pihole-FTL.db`.
  - Mode 0640, owner pihole:pihole, WAL journal.
  - It keeps 91 days (`database.maxDBdays`) and writes every 60 s
    (`database.DBinterval`).
  - The schema is documented by Pi-hole. The `queries` view holds the
    timestamp, type, status code, domain, client, forward and reply time.
    `client_by_id` and `network_addresses` hold device names.
- **Read access is proven.** A process whose only extra right is group
  `pihole` can open the file read-only (`file:…?mode=ro`) and query it.
- **The blocklist database.** `/etc/pihole/gravity.db` is world-readable.
  It holds blocklists, allow/deny entries and the domain count.
- **Status codes.** These follow Pi-hole's documented list: 1, 4, 5 and
  9–11 are blocked by a list; 6–8 and 18 are blocked upstream; 16 is a
  special domain; 2 is forwarded; 3 is cache; 14 is already forwarded;
  17 is stale cache.
- **Devices.** They are tailnet clients plus `localhost`. The Pi itself is
  currently the busiest client.
- **Who can open the dashboard.** It is reachable only through
  svc:unbound (it listens on 127.0.0.1). The owner will restrict that
  service in the Tailscale policy, so only they can open it. Per-device
  logs are acceptable on that basis.
- **The existing service.** Go service `unbound-dashboard`: user
  unbound-dash, MemoryMax 256M, plain HTML/CSS/JS, strict CSP, 1-minute
  sampler, SQLite store, `make deploy-local`.

## Approaches

| | How | Trade-offs |
|---|---|---|
| **A. Read Pi-hole's database, read-only (chosen)** | The service joins group `pihole` and opens the file `mode=ro` | It cannot change Pi-hole, and no password is stored. The full 91-day history is local SQL, easy to join with Unbound's cache for the map. Data lags up to 60 s. A major Pi-hole schema change would need a fix. |
| B. Pi-hole's REST API with an app password | HTTP to 127.0.0.1/api | Official and live. But app passwords have full rights (no read-only kind), and the request log would have to be copied in for map joins. |
| C. Embed Pi-hole's own pages | iframe | Can't connect to the map, looks like another site, CSP friction. Dropped. |

The owner picked A because they only want to look, and A can't change
anything.

## Decided

- **Approach A,** inside the existing Go service and on the same page. The
  current URL keeps working.
- **Read-only.** No Pi-hole management features.
- **Blocked requests on the map,** placed by looking their names up
  through Unbound.
- **Access** is restricted in Tailscale by the owner.

## Builder's calls (proposed; marked so the owner can check them)

1. **Reading.**
   - The service queries Pi-hole's file on demand per API request, with
     short indexed queries (the file has a timestamp index) and a
     2-second busy timeout.
   - Aggregates are cached for 30 s, so page refreshes don't pile up.
   - Nothing from Pi-hole's file is copied into the dashboard's store,
     except the blocked-name locations below.
2. **Opening the file.** `mode=ro`, never `immutable` (Pi-hole is
   writing). Open errors and schema errors make the Pi-hole sections show
   "unavailable" with the reason; the rest of the page renders.
3. **Placing blocked names.**
   - Each minute, the sampler takes up to 50 distinct blocked names not
     yet placed and resolves them (A and AAAA) against Unbound at
     127.0.0.1:5335.
   - Results go into the existing `resolved` table with a `blocked` flag,
     re-checked after 24 h.
   - Names that don't resolve are kept as "no address" so they aren't
     retried every minute.
4. **Ranges.** The same 1h / 24h / 7d / 30d selector drives Pi-hole
   sections too. Buckets are 10 min for 1h and 24h, 1 h for 7d, 6 h for
   30d.
5. **Device names.** Taken from `network_addresses.name`, then
   `client_by_id.name`, else the IP. The "example-net.ts.net" suffix is
   trimmed for display.
6. **Layout (top to bottom).**
   - Funnel and tiles.
   - Queries over time (stacked: blocked, cache, looked up).
   - Map with filters.
   - Request log.
   - Top allowed / top blocked / top devices.
   - Per-device over time.
   - Query types and answer sources.
   - The existing Unbound sections: lookup time, histogram, answers,
     record types, cache, counters, lookup box, servers.
7. **Colours and status.**
   - Blocked uses a second validated colour from the existing palette,
     always with an icon and the word "Blocked" (never colour alone).
   - Allowed keeps the existing blue.
8. **The log.**
   - 50 rows a page with keyset paging on the `id` column.
   - A search box matches domain substrings; filters for outcome and
     device.
   - Each row has "Show on map" when its name has a location.
9. **"Is this blocked?"** Exact and regex entries from gravity.db's
   domainlist, and exact matches in `gravity` with the list's address and
   comment. Read-only.
10. **Privacy.** No extra sign-in, relying on the Tailscale restriction.
    The README says so.
11. **Funnel arithmetic.**
    - Blocked, Pi-hole cache (3 + 17) and forwarded (2 + 14) come from
      Pi-hole's file for the range.
    - Forwarded is then split into "Unbound cache" and "full lookup" with
      Unbound's own hit ratio over the same range, from the dashboard's
      samples.
    - Pi-hole's forward count and Unbound's query count differ (stale
      refreshes, the dashboard's own lookups), so the funnel says it's
      an estimate for that last split.
12. **What the map counts.**
    - Places keep counting distinct names, as today; the tooltip adds
      the request count.
    - The device and allowed/blocked filters change which names are
      included.
13. **Side effect of placing blocked names.** Those lookups show up in
    Unbound's own counters as misses. A few dozen a day, at most 50 a
    minute. The README notes it.

## Left to the builder

- Exact API shapes and SQL.
- Chart details within the existing chart kit (stacked columns may need a
  new helper).
- Test fixtures: a small SQLite file with Pi-hole's schema, for unit tests
  of the readers.
- Wording of empty and unavailable states.
