// Command unbound-dashboard serves a read-only dashboard for Pi-hole and the
// local Unbound resolver behind it: live status, per-minute history, the
// request log, a world map and a lookup tool.
package main

import (
	"context"
	"flag"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"unbound-dashboard/internal/geo"
	"unbound-dashboard/internal/pihole"
	"unbound-dashboard/internal/server"
	"unbound-dashboard/internal/store"
	"unbound-dashboard/internal/unbound"
	"unbound-dashboard/web"
)

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func main() {
	addr := flag.String("addr", env("ADDR", "127.0.0.1:8095"), "HTTP listen address")
	dbPath := flag.String("db", env("DB_PATH", "data/dashboard.db"), "SQLite database for history")
	sock := flag.String("socket", env("UNBOUND_SOCKET", "/run/unbound.ctl"), "Unbound control socket")
	resolver := flag.String("resolver", env("UNBOUND_ADDR", "127.0.0.1:5335"), "Unbound DNS address for lookups")
	geoDir := flag.String("geo-dir", env("GEO_DIR", ""), "directory for the IP location database (default: next to the database)")
	phDB := flag.String("pihole-db", env("PIHOLE_DB", "/etc/pihole/pihole-FTL.db"), "Pi-hole's query log, read-only (empty: leave Pi-hole out)")
	phGravity := flag.String("pihole-gravity", env("PIHOLE_GRAVITY", "/etc/pihole/gravity.db"), "Pi-hole's blocklist database, read-only")
	flag.Parse()

	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	st, err := store.Open(*dbPath)
	if err != nil {
		log.Error("open database", "err", err)
		os.Exit(1)
	}
	defer st.Close()

	ub := &unbound.Client{Socket: *sock}
	if _, err := ub.Status(ctx); err != nil {
		log.Warn("Unbound control socket not reachable yet", "err", err)
	}

	var ph *pihole.Reader
	if *phDB != "" {
		ph = &pihole.Reader{FTLPath: *phDB, GravityPath: *phGravity}
		if _, err := ph.Devices(ctx, time.Now().Add(-time.Minute)); err != nil {
			log.Warn("Pi-hole's files aren't readable yet; Pi-hole sections will say so", "err", err)
		}
	}

	go (&server.Sampler{UB: ub, Store: st, Log: log, PH: ph, Resolver: *resolver}).Run(ctx)

	if *geoDir == "" {
		*geoDir = filepath.Dir(*dbPath)
	}
	g := &geo.DB{Dir: *geoDir, Log: log}
	go g.Run(ctx)

	hf := &server.HomeFinder{}
	// HOME_LAT/HOME_LON pin home on the map; otherwise it's found from the
	// network's public IP.
	if lat, err1 := strconv.ParseFloat(os.Getenv("HOME_LAT"), 64); err1 == nil {
		if lon, err2 := strconv.ParseFloat(os.Getenv("HOME_LON"), 64); err2 == nil {
			hf.Fixed = &server.Home{Lat: lat, Lon: lon, City: os.Getenv("HOME_LABEL"), Source: "config"}
		}
	}

	srv := &server.Server{UB: ub, Store: st, Log: log, Static: web.Files(), Resolver: *resolver, Geo: g, HomeFinder: hf, PH: ph}
	log.Info("listening", "addr", *addr)
	if err := srv.ListenAndServe(ctx, *addr); err != nil {
		log.Error("serve", "err", err)
		os.Exit(1)
	}
}
