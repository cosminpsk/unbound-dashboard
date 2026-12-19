// Package geo locates IP addresses with DB-IP's free "IP to City Lite"
// database (CC BY 4.0, https://db-ip.com), read locally: no address ever
// leaves the machine. The database is downloaded on first start and
// refreshed each month.
package geo

import (
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/oschwald/maxminddb-golang/v2"
)

type Location struct {
	City    string  `json:"city"`
	Region  string  `json:"region"`
	Country string  `json:"country"`
	CC      string  `json:"cc"`
	Lat     float64 `json:"lat"`
	Lon     float64 `json:"lon"`
}

type record struct {
	City struct {
		Names map[string]string `maxminddb:"names"`
	} `maxminddb:"city"`
	Country struct {
		ISOCode string            `maxminddb:"iso_code"`
		Names   map[string]string `maxminddb:"names"`
	} `maxminddb:"country"`
	Location struct {
		Latitude  float64 `maxminddb:"latitude"`
		Longitude float64 `maxminddb:"longitude"`
	} `maxminddb:"location"`
	Subdivisions []struct {
		Names map[string]string `maxminddb:"names"`
	} `maxminddb:"subdivisions"`
}

type DB struct {
	Dir string
	Log *slog.Logger
	// URL builds the download URL for a month; defaults to DB-IP's.
	URL func(t time.Time) string

	mu      sync.RWMutex
	r       *maxminddb.Reader
	builtAt time.Time
	cache   map[netip.Addr]*Location // nil value: not locatable
}

const fileName = "dbip-city-lite.mmdb"

func defaultURL(t time.Time) string {
	return fmt.Sprintf("https://download.db-ip.com/free/dbip-city-lite-%s.mmdb.gz", t.Format("2006-01"))
}

// Run opens the database (downloading it if missing) and refreshes it when
// a new month's edition should be out. It returns when ctx is done.
func (g *DB) Run(ctx context.Context) {
	path := filepath.Join(g.Dir, fileName)
	if err := g.open(path); err != nil {
		g.Log.Info("geo: no database yet, downloading", "err", err)
	}
	for {
		if g.stale() {
			if err := g.update(ctx, path); err != nil {
				g.Log.Warn("geo: update failed; will retry", "err", err)
			}
		}
		select {
		case <-ctx.Done():
			g.mu.Lock()
			if g.r != nil {
				g.r.Close()
			}
			g.mu.Unlock()
			return
		case <-time.After(6 * time.Hour):
		}
	}
}

// stale: no database, or the file was downloaded before this month's
// edition came out. DB-IP publishes each month's file around the 1st, built
// on the last day of the month before, so go by the download time (the
// file's mtime) and refresh from the 2nd.
func (g *DB) stale() bool {
	g.mu.RLock()
	loaded := g.r != nil
	g.mu.RUnlock()
	if !loaded {
		return true
	}
	fi, err := os.Stat(filepath.Join(g.Dir, fileName))
	if err != nil {
		return true
	}
	now := time.Now().UTC()
	edition := time.Date(now.Year(), now.Month(), 2, 0, 0, 0, 0, time.UTC)
	return now.After(edition) && fi.ModTime().Before(edition)
}

func (g *DB) open(path string) error {
	r, err := maxminddb.Open(path)
	if err != nil {
		return err
	}
	built := time.Unix(int64(r.Metadata.BuildEpoch), 0)
	g.mu.Lock()
	old := g.r
	g.r, g.builtAt, g.cache = r, built, map[netip.Addr]*Location{}
	g.mu.Unlock()
	if old != nil {
		old.Close()
	}
	g.Log.Info("geo: database ready", "built", built.Format("2006-01-02"), "type", r.Metadata.DatabaseType)
	return nil
}

func (g *DB) update(ctx context.Context, path string) error {
	urlFor := g.URL
	if urlFor == nil {
		urlFor = defaultURL
	}
	now := time.Now().UTC()
	var lastErr error
	// This month's edition, else last month's.
	for _, t := range []time.Time{now, now.AddDate(0, -1, 0)} {
		if err := g.download(ctx, urlFor(t), path); err != nil {
			lastErr = err
			continue
		}
		return g.open(path)
	}
	return lastErr
}

func (g *DB) download(ctx context.Context, url, path string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "unbound-dashboard")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("GET %s: %s", url, resp.Status)
	}
	zr, err := gzip.NewReader(resp.Body)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(g.Dir, fileName+".*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := io.Copy(tmp, io.LimitReader(zr, 1<<30)); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	// Check it opens before it replaces the current file.
	r, err := maxminddb.Open(tmp.Name())
	if err != nil {
		return fmt.Errorf("downloaded file isn't a valid database: %w", err)
	}
	r.Close()
	return os.Rename(tmp.Name(), path)
}

// Ready says whether lookups can be answered.
func (g *DB) Ready() bool {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.r != nil
}

// Lookup returns where an address is, or nil for private, reserved and
// unknown addresses.
func (g *DB) Lookup(a netip.Addr) *Location {
	a = a.Unmap()
	if !a.IsGlobalUnicast() || a.IsPrivate() {
		return nil
	}
	g.mu.RLock()
	if loc, ok := g.cache[a]; ok {
		g.mu.RUnlock()
		return loc
	}
	r := g.r
	if r == nil {
		g.mu.RUnlock()
		return nil
	}
	var rec record
	res := r.Lookup(a)
	err := res.Decode(&rec)
	found := res.Found()
	g.mu.RUnlock()

	var loc *Location
	if err == nil && found && (rec.Location.Latitude != 0 || rec.Location.Longitude != 0) {
		loc = &Location{
			City:    rec.City.Names["en"],
			Country: rec.Country.Names["en"],
			CC:      rec.Country.ISOCode,
			Lat:     rec.Location.Latitude,
			Lon:     rec.Location.Longitude,
		}
		if len(rec.Subdivisions) > 0 {
			loc.Region = rec.Subdivisions[0].Names["en"]
		}
	}
	g.mu.Lock()
	if g.r == r && len(g.cache) < 200000 {
		g.cache[a] = loc
	}
	g.mu.Unlock()
	return loc
}
