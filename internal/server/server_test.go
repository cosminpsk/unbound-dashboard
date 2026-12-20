package server

import (
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func TestHistogramBins(t *testing.T) {
	bins := histogramBins(map[string]float64{
		"histogram.000000.000000.to.000000.000001": 1, // <2ms
		"histogram.000000.001024.to.000000.002048": 2, // <2ms
		"histogram.000000.032768.to.000000.065536": 5, // 33–66ms
		"histogram.000000.524288.to.000001.000000": 1, // 0.5–1s
		"histogram.000016.000000.to.000032.000000": 4, // ≥8s
	})
	if len(bins) != len(histEdges) {
		t.Fatalf("len %d", len(bins))
	}
	want := map[int]float64{0: 3, 5: 5, 9: 1, len(histEdges) - 1: 4}
	for i, b := range bins {
		if b.Count != want[i] {
			t.Errorf("bin %d [%v,%v) = %v, want %v", i, b.Lo, b.Hi, b.Count, want[i])
		}
	}
	if bins[len(bins)-1].Hi != -1 {
		t.Error("last bin should be open-ended")
	}
}

func TestHistMedian(t *testing.T) {
	bins := histogramBins(map[string]float64{"histogram.000000.032768.to.000000.065536": 10})
	m := histMedianMs(bins)
	if m == nil || *m < 32.7 || *m > 65.6 {
		t.Fatalf("median %v", m)
	}
	if histMedianMs(histogramBins(nil)) != nil {
		t.Fatal("empty histogram should have no median")
	}
}

func TestParseSize(t *testing.T) {
	for in, want := range map[string]float64{"134217728": 134217728, "128m": 128 << 20, "4k": 4096} {
		if got, ok := parseSize(in); !ok || got != want {
			t.Errorf("parseSize(%q) = %v %v", in, got, ok)
		}
	}
}

func TestStaticRevalidates(t *testing.T) {
	srv := &Server{Static: fstest.MapFS{
		"index.html": {Data: []byte(`<!doctype html><link href="app.css"><script src="app.js"></script>`)},
		"app.js":     {Data: []byte("console.log(1)")},
		"app.css":    {Data: []byte("body{}")},
	}}
	h := srv.Handler()
	get := func(path, inm string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", path, nil)
		if inm != "" {
			req.Header.Set("If-None-Match", inm)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	first := get("/app.js", "")
	tag := first.Header().Get("ETag")
	if first.Code != 200 || tag == "" || first.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("first: %d etag=%q cc=%q", first.Code, tag, first.Header().Get("Cache-Control"))
	}
	if again := get("/app.js", tag); again.Code != http.StatusNotModified {
		t.Fatalf("revalidate with same ETag: got %d, want 304", again.Code)
	}
	root := get("/", "")
	if root.Code != 200 || root.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("root: %d cc=%q", root.Code, root.Header().Get("Cache-Control"))
	}
	if body := root.Body.String(); !strings.Contains(body, `src="app.js?v=`) || strings.Contains(body, `href="app.css"`) {
		t.Fatalf("index links not versioned: %s", body)
	}
}

func TestStaticGzip(t *testing.T) {
	big := strings.Repeat("const x = 1; // three.js stand-in\n", 200)
	srv := &Server{Static: fstest.MapFS{
		"index.html":  {Data: []byte(`<!doctype html>`)},
		"vendor/t.js": {Data: []byte(big)},
		"tiny.js":     {Data: []byte("1")},
	}}
	h := srv.Handler()
	get := func(path, enc, inm string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", path, nil)
		if enc != "" {
			req.Header.Set("Accept-Encoding", enc)
		}
		if inm != "" {
			req.Header.Set("If-None-Match", inm)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	z := get("/vendor/t.js", "gzip, deflate, br", "")
	if z.Code != 200 || z.Header().Get("Content-Encoding") != "gzip" || !strings.Contains(z.Header().Get("Content-Type"), "javascript") {
		t.Fatalf("gzip: %d enc=%q type=%q", z.Code, z.Header().Get("Content-Encoding"), z.Header().Get("Content-Type"))
	}
	zr, err := gzip.NewReader(z.Body)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := io.ReadAll(zr); string(b) != big {
		t.Fatal("gzip body does not round-trip")
	}
	plain := get("/vendor/t.js", "", "")
	if plain.Header().Get("Content-Encoding") != "" || plain.Body.String() != big {
		t.Fatal("no Accept-Encoding should get the plain file")
	}
	if plain.Header().Get("ETag") == z.Header().Get("ETag") {
		t.Fatal("plain and gzip copies share an ETag")
	}
	if again := get("/vendor/t.js", "gzip", z.Header().Get("ETag")); again.Code != http.StatusNotModified {
		t.Fatalf("gzip revalidate: %d", again.Code)
	}
	if q0 := get("/vendor/t.js", "gzip;q=0", ""); q0.Header().Get("Content-Encoding") != "" {
		t.Fatal("gzip;q=0 should get the plain file")
	}
	if tiny := get("/tiny.js", "gzip", ""); tiny.Header().Get("Content-Encoding") != "" {
		t.Fatal("tiny files are not worth compressing")
	}
}
