// Package server serves the dashboard page and its JSON API.
package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"mime"
	"net/http"
	"net/netip"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"

	"unbound-dashboard/internal/geo"
	"unbound-dashboard/internal/pihole"
	"unbound-dashboard/internal/store"
	"unbound-dashboard/internal/unbound"
)

type Server struct {
	UB       *unbound.Client
	Store    *store.Store
	Log      *slog.Logger
	Static   fs.FS
	Resolver string // Unbound's DNS address for the lookup tool, e.g. 127.0.0.1:5335
	Geo      *geo.DB
	// HomeFinder places this network on the map; nil leaves home out.
	HomeFinder *HomeFinder
	// PH reads Pi-hole's query log and blocklists; nil leaves Pi-hole out.
	PH *pihole.Reader

	phCache phCache
	// now is the clock for the Pi-hole caches; nil means time.Now (tests set it).
	now func() time.Time
}

func (s *Server) clock() time.Time {
	if s.now != nil {
		return s.now()
	}
	return time.Now()
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/overview", s.overview)
	mux.HandleFunc("GET /api/servers", s.servers)
	mux.HandleFunc("POST /api/lookup", s.lookup)
	mux.HandleFunc("GET /api/map", s.worldMap)
	mux.HandleFunc("GET /api/pihole", s.piholeSummary)
	mux.HandleFunc("GET /api/log", s.piholeLog)
	mux.HandleFunc("GET /api/check", s.piholeCheck)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok\n")) })
	files := http.FileServerFS(s.Static)
	etags := contentETags(s.Static)
	index := versionedIndex(s.Static, etags)
	gz := gzipFiles(s.Static)
	mux.Handle("GET /", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if index != nil && (r.URL.Path == "/" || r.URL.Path == "/index.html") {
			w.Header().Set("Cache-Control", "no-cache")
			http.ServeContent(w, r, "index.html", time.Time{}, bytes.NewReader(index))
			return
		}
		// Browsers revalidate every file on each load; the content-hash ETag
		// makes that a 304 when nothing changed, and a new build shows up
		// at once (no stale app.js with a new index.html).
		w.Header().Set("Cache-Control", "no-cache")
		p := strings.TrimPrefix(r.URL.Path, "/")
		if p == "" {
			p = "index.html"
		}
		w.Header().Add("Vary", "Accept-Encoding")
		if z, ok := gz[p]; ok && acceptsGzip(r) {
			// The compressed copy has its own validator, so a cache never
			// mixes it up with the plain one.
			w.Header().Set("ETag", strings.TrimSuffix(etags[p], `"`)+`-gz"`)
			w.Header().Set("Content-Encoding", "gzip")
			if ct := mime.TypeByExtension(path.Ext(p)); ct != "" {
				w.Header().Set("Content-Type", ct)
			}
			http.ServeContent(w, r, p, time.Time{}, bytes.NewReader(z))
			return
		}
		if tag, ok := etags[p]; ok {
			w.Header().Set("ETag", tag)
		}
		files.ServeHTTP(w, r)
	}))
	return securityHeaders(mux)
}

// versionedIndex returns index.html with ?v=<content hash> added to the
// script and stylesheet links, so a browser holding an older copy of either
// (from before files were revalidated) still loads the new one.
func versionedIndex(fsys fs.FS, etags map[string]string) []byte {
	b, err := fs.ReadFile(fsys, "index.html")
	if err != nil {
		return nil
	}
	html := string(b)
	for _, f := range []string{"mapgl.js", "mapthree.js", "app.js", "app.css", "board.js", "board.css"} {
		if tag, ok := etags[f]; ok {
			v := strings.Trim(tag, `"`)[:8]
			html = strings.ReplaceAll(html, `"`+f+`"`, `"`+f+`?v=`+v+`"`)
		}
	}
	return []byte(html)
}

// gzipFiles compresses the embedded text files once (three.js is ~570 KB
// as is, ~140 KB compressed), keeping only those that shrink.
func gzipFiles(fsys fs.FS) map[string][]byte {
	out := map[string][]byte{}
	_ = fs.WalkDir(fsys, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		switch path.Ext(p) {
		case ".js", ".css", ".html", ".json", ".svg":
		default:
			return nil
		}
		b, err := fs.ReadFile(fsys, p)
		if err != nil || len(b) < 1024 {
			return nil
		}
		var buf bytes.Buffer
		zw, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
		zw.Write(b)
		zw.Close()
		if buf.Len() < len(b)*9/10 {
			out[p] = buf.Bytes()
		}
		return nil
	})
	return out
}

func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		name, q, _ := strings.Cut(strings.TrimSpace(part), ";")
		if strings.EqualFold(strings.TrimSpace(name), "gzip") {
			return strings.ReplaceAll(strings.TrimSpace(q), " ", "") != "q=0"
		}
	}
	return false
}

// contentETags hashes every embedded file once. (Embedded files have no
// modification time, so http.FileServer can't validate them on its own.)
func contentETags(fsys fs.FS) map[string]string {
	tags := map[string]string{}
	_ = fs.WalkDir(fsys, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		b, err := fs.ReadFile(fsys, p)
		if err != nil {
			return nil
		}
		sum := sha256.Sum256(b)
		tags[p] = `"` + hex.EncodeToString(sum[:12]) + `"`
		return nil
	})
	return tags
}

func securityHeaders(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hd := w.Header()
		hd.Set("X-Content-Type-Options", "nosniff")
		hd.Set("Referrer-Policy", "no-referrer")
		hd.Set("X-Frame-Options", "DENY")
		hd.Set("Content-Security-Policy", "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
		h.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

// ---------------------------------------------------------------- overview

type rangeSpec struct {
	span, bucket time.Duration
}

var ranges = map[string]rangeSpec{
	"1h":  {time.Hour, time.Minute},
	"24h": {24 * time.Hour, 15 * time.Minute},
	"7d":  {7 * 24 * time.Hour, time.Hour},
	"30d": {30 * 24 * time.Hour, 6 * time.Hour},
}

type point struct {
	T         int64    `json:"t"` // bucket start, unix seconds
	Queries   *float64 `json:"queries"`
	CacheHits *float64 `json:"cacheHits"`
	CacheMiss *float64 `json:"cacheMiss"`
	ServFail  *float64 `json:"servfail"`
	AvgMs     *float64 `json:"avgMs"`
}

type bin struct {
	Lo    float64 `json:"lo"` // seconds
	Hi    float64 `json:"hi"`
	Count float64 `json:"count"`
}

type overview struct {
	Range     string             `json:"range"`
	BucketSec int64              `json:"bucketSec"`
	From      int64              `json:"from"`
	To        int64              `json:"to"`
	DataSince int64              `json:"dataSince"` // oldest stored sample, 0 if none
	Samples   int                `json:"samples"`
	Status    *unbound.Status    `json:"status"`
	StatusErr string             `json:"statusErr,omitempty"`
	Totals    map[string]float64 `json:"totals"`
	MedianMs  *float64           `json:"medianMs"`
	AvgMs     *float64           `json:"avgMs"`
	Series    []point            `json:"series"`
	Histogram []bin              `json:"histogram"`
	RCodes    map[string]float64 `json:"rcodes"`
	QTypes    map[string]float64 `json:"qtypes"`
	Now       map[string]float64 `json:"now"`    // live gauges
	Limits    map[string]float64 `json:"limits"` // configured cache sizes, bytes
}

func (s *Server) overview(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	name := r.URL.Query().Get("range")
	spec, ok := ranges[name]
	if !ok {
		name, spec = "24h", ranges["24h"]
	}
	now := time.Now()
	to := now.Truncate(spec.bucket).Add(spec.bucket)
	from := to.Add(-spec.span)

	samples, err := s.Store.Range(ctx, from, to)
	if err != nil {
		s.Log.Error("range", "err", err)
		writeErr(w, 500, "could not read stored samples")
		return
	}
	out := overview{
		Range: name, BucketSec: int64(spec.bucket / time.Second),
		From: from.Unix(), To: to.Unix(), Samples: len(samples),
		Totals: map[string]float64{}, RCodes: map[string]float64{}, QTypes: map[string]float64{},
		Now: map[string]float64{}, Limits: map[string]float64{},
	}
	if first, err := s.Store.First(ctx); err == nil && !first.IsZero() {
		out.DataSince = first.Unix()
	}

	// Buckets.
	n := int(spec.span / spec.bucket)
	type acc struct {
		seen                              bool
		q, hit, miss, sf, recSum, replies float64
	}
	accs := make([]acc, n)
	hist := map[string]float64{}
	for _, sm := range samples {
		i := int(sm.TS.Sub(from) / spec.bucket)
		if i < 0 || i >= n {
			continue
		}
		a := &accs[i]
		a.seen = true
		a.q += sm.D["total.num.queries"]
		a.hit += sm.D["total.num.cachehits"]
		a.miss += sm.D["total.num.cachemiss"]
		a.sf += sm.D["num.answer.rcode.SERVFAIL"]
		a.recSum += sm.D["rec.sum"]
		a.replies += sm.D["total.num.recursivereplies"]
		for k, v := range sm.D {
			switch {
			case strings.HasPrefix(k, "g."):
				continue
			case strings.HasPrefix(k, "histogram."):
				hist[k] += v
			case strings.HasPrefix(k, "num.answer.rcode."):
				out.RCodes[strings.TrimPrefix(k, "num.answer.rcode.")] += v
			case strings.HasPrefix(k, "num.query.type."):
				out.QTypes[strings.TrimPrefix(k, "num.query.type.")] += v
			}
			out.Totals[k] += v
		}
	}
	f := func(v float64) *float64 { return &v }
	for i, a := range accs {
		p := point{T: from.Add(time.Duration(i) * spec.bucket).Unix()}
		if a.seen {
			p.Queries, p.CacheHits, p.CacheMiss, p.ServFail = f(a.q), f(a.hit), f(a.miss), f(a.sf)
			if a.replies > 0 {
				p.AvgMs = f(a.recSum / a.replies * 1000)
			}
		}
		out.Series = append(out.Series, p)
	}
	if rep := out.Totals["total.num.recursivereplies"]; rep > 0 {
		out.AvgMs = f(out.Totals["rec.sum"] / rep * 1000)
	}
	delete(out.Totals, "rec.sum")

	// Histogram: always list every bin from Unbound's fixed layout that falls
	// within the useful range, so the chart's x axis doesn't jump around.
	out.Histogram = histogramBins(hist)
	out.MedianMs = histMedianMs(out.Histogram)

	// Live values.
	if st, err := s.UB.Status(ctx); err == nil {
		out.Status = &st
	} else {
		out.StatusErr = err.Error()
	}
	if live, err := s.UB.Stats(ctx); err == nil {
		for _, k := range []string{
			"mem.cache.rrset", "mem.cache.message", "mem.mod.iterator", "mem.mod.validator",
			"msg.cache.count", "rrset.cache.count", "infra.cache.count", "key.cache.count",
			"total.requestlist.current.all", "time.up",
		} {
			out.Now[k] = live[k]
		}
	}
	for _, opt := range []string{"rrset-cache-size", "msg-cache-size"} {
		if v, err := s.UB.Option(ctx, opt); err == nil {
			if b, ok := parseSize(v); ok {
				out.Limits[opt] = b
			}
		}
	}
	writeJSON(w, 200, out)
}

// histogram.000000.131072.to.000000.262144 -> 0.131072 .. 0.262144 s
func parseHistKey(k string) (lo, hi float64, ok bool) {
	rest := strings.TrimPrefix(k, "histogram.")
	a, b, found := strings.Cut(rest, ".to.")
	if !found {
		return 0, 0, false
	}
	lo, err1 := strconv.ParseFloat(a, 64)
	hi, err2 := strconv.ParseFloat(b, 64)
	return lo, hi, err1 == nil && err2 == nil
}

// Unbound's histogram bins double in microseconds (1µs, 2µs … 0.524288s),
// then in whole seconds (1s, 2s … 1024s). Shown here: everything under
// 2.048ms in the first bin, then Unbound's own bins up to 8s, then the rest.
var histEdges = []float64{0, 0.002048, 0.004096, 0.008192, 0.016384, 0.032768, 0.065536, 0.131072, 0.262144, 0.524288, 1, 2, 4, 8}

func histogramBins(hist map[string]float64) []bin {
	counts := make([]float64, len(histEdges))
	for k, v := range hist {
		lo, _, ok := parseHistKey(k)
		if !ok {
			continue
		}
		// Last edge <= lo: Unbound's bins line up with these edges.
		i := sort.Search(len(histEdges), func(i int) bool { return histEdges[i] > lo+1e-9 }) - 1
		if i < 0 {
			i = 0
		}
		counts[i] += v
	}
	bins := make([]bin, len(histEdges))
	for i := range histEdges {
		hi := -1.0 // open-ended last bin (JSON can't carry +Inf)
		if i+1 < len(histEdges) {
			hi = histEdges[i+1]
		}
		bins[i] = bin{Lo: histEdges[i], Hi: hi, Count: counts[i]}
	}
	return bins
}

func histMedianMs(bins []bin) *float64 {
	var total float64
	for _, b := range bins {
		total += b.Count
	}
	if total == 0 {
		return nil
	}
	half, run := total/2, 0.0
	for _, b := range bins {
		if run+b.Count >= half && b.Count > 0 {
			hi := b.Hi
			if hi < 0 {
				hi = b.Lo * 2
			}
			v := (b.Lo + (half-run)/b.Count*(hi-b.Lo)) * 1000
			return &v
		}
		run += b.Count
	}
	return nil
}

// parseSize reads Unbound sizes such as "134217728", "128m" or "4k".
func parseSize(s string) (float64, bool) {
	s = strings.TrimSpace(strings.ToLower(s))
	mult := 1.0
	switch {
	case strings.HasSuffix(s, "k"):
		mult, s = 1<<10, strings.TrimSuffix(s, "k")
	case strings.HasSuffix(s, "m"):
		mult, s = 1<<20, strings.TrimSuffix(s, "m")
	case strings.HasSuffix(s, "g"):
		mult, s = 1<<30, strings.TrimSuffix(s, "g")
	}
	v, err := strconv.ParseFloat(s, 64)
	return v * mult, err == nil
}

// ---------------------------------------------------------------- servers

func (s *Server) servers(w http.ResponseWriter, r *http.Request) {
	list, err := s.UB.Infra(r.Context())
	if err != nil {
		s.Log.Error("infra", "err", err)
		writeErr(w, 502, "could not read Unbound's server list")
		return
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].PingMs != list[j].PingMs {
			return list[i].PingMs > list[j].PingMs
		}
		return list[i].Zone < list[j].Zone
	})
	type located struct {
		unbound.Server
		CC      string `json:"cc,omitempty"`
		Country string `json:"country,omitempty"`
		City    string `json:"city,omitempty"`
	}
	out := make([]located, len(list))
	for i, sv := range list {
		out[i].Server = sv
		if a, err := netip.ParseAddr(sv.IP); err == nil && s.Geo != nil {
			if loc := s.Geo.Lookup(a); loc != nil {
				out[i].CC, out[i].Country, out[i].City = loc.CC, loc.Country, loc.City
			}
		}
	}
	writeJSON(w, 200, map[string]any{"servers": out})
}

// ---------------------------------------------------------------- run

func (s *Server) ListenAndServe(ctx context.Context, addr string) error {
	srv := &http.Server{
		Addr:              addr,
		Handler:           s.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
