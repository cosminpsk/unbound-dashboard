// Package unbound talks to Unbound's remote-control socket and parses what it
// returns. Only read-only commands are ever sent.
package unbound

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"time"
)

// Client sends commands over Unbound's local control socket
// (remote-control: control-interface: /run/unbound.ctl). On a Unix socket
// Unbound uses no TLS: the client writes "UBCT1 <command>\n" and reads the
// reply until Unbound closes the connection.
type Client struct {
	Socket  string
	Timeout time.Duration
}

// allowed is the full set of commands this program may send. Everything here
// only reads state; nothing that flushes, reloads or stops Unbound.
var allowed = map[string]bool{
	"stats_noreset": true,
	"status":        true,
	"dump_infra":    true,
	"get_option":    true,
	"dump_cache":    true,
}

func (c *Client) run(ctx context.Context, cmd string, args ...string) (string, error) {
	if !allowed[cmd] {
		return "", fmt.Errorf("unbound: command %q not allowed", cmd)
	}
	for _, a := range args {
		if strings.ContainsAny(a, " \t\r\n") {
			return "", fmt.Errorf("unbound: bad argument %q", a)
		}
	}
	timeout := c.Timeout
	if timeout == 0 {
		timeout = 5 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var d net.Dialer
	conn, err := d.DialContext(ctx, "unix", c.Socket)
	if err != nil {
		return "", fmt.Errorf("unbound: connect %s: %w", c.Socket, err)
	}
	defer conn.Close()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	line := "UBCT1 " + strings.Join(append([]string{cmd}, args...), " ") + "\n"
	if _, err := io.WriteString(conn, line); err != nil {
		return "", fmt.Errorf("unbound: send %s: %w", cmd, err)
	}
	out, err := io.ReadAll(io.LimitReader(conn, 64<<20))
	if err != nil {
		return "", fmt.Errorf("unbound: read %s: %w", cmd, err)
	}
	s := string(out)
	if strings.HasPrefix(s, "error") {
		return "", fmt.Errorf("unbound: %s: %s", cmd, strings.TrimSpace(s))
	}
	return s, nil
}

// Stats returns every counter from `stats_noreset` (needs no reset, so it
// doesn't disturb anything else reading the counters).
func (c *Client) Stats(ctx context.Context) (map[string]float64, error) {
	out, err := c.run(ctx, "stats_noreset")
	if err != nil {
		return nil, err
	}
	return ParseStats(out), nil
}

// ParseStats parses "key=value" lines; lines that don't parse are skipped.
func ParseStats(out string) map[string]float64 {
	m := make(map[string]float64, 160)
	sc := bufio.NewScanner(strings.NewReader(out))
	for sc.Scan() {
		k, v, ok := strings.Cut(sc.Text(), "=")
		if !ok {
			continue
		}
		f, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		if err != nil {
			continue
		}
		m[strings.TrimSpace(k)] = f
	}
	return m
}

// Status is what `unbound-control status` reports.
type Status struct {
	Version   string   `json:"version"`
	Verbosity int      `json:"verbosity"`
	Threads   int      `json:"threads"`
	Modules   []string `json:"modules"`
	UptimeSec int64    `json:"uptimeSec"`
	Options   string   `json:"options"`
	PID       int      `json:"pid"`
	Running   bool     `json:"running"`
}

func (c *Client) Status(ctx context.Context) (Status, error) {
	out, err := c.run(ctx, "status")
	if err != nil {
		return Status{}, err
	}
	return ParseStatus(out), nil
}

func ParseStatus(out string) Status {
	var s Status
	sc := bufio.NewScanner(strings.NewReader(out))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		k, v, ok := strings.Cut(line, ":")
		v = strings.TrimSpace(v)
		switch {
		case ok && k == "version":
			s.Version = v
		case ok && k == "verbosity":
			s.Verbosity, _ = strconv.Atoi(v)
		case ok && k == "threads":
			s.Threads, _ = strconv.Atoi(v)
		case ok && k == "modules":
			// "2 [ validator iterator ]"
			if i, j := strings.Index(v, "["), strings.LastIndex(v, "]"); i >= 0 && j > i {
				s.Modules = strings.Fields(v[i+1 : j])
			}
		case ok && k == "uptime":
			s.UptimeSec, _ = strconv.ParseInt(strings.Fields(v + " 0")[0], 10, 64)
		case ok && k == "options":
			s.Options = v
		case strings.Contains(line, "is running"):
			// "unbound (pid 813614) is running..."
			s.Running = true
			if i := strings.Index(line, "pid "); i >= 0 {
				rest := line[i+4:]
				if j := strings.IndexByte(rest, ')'); j > 0 {
					s.PID, _ = strconv.Atoi(rest[:j])
				}
			}
		}
	}
	return s
}

// Server is one authoritative name server from Unbound's infrastructure
// cache: how fast it answers and whether Unbound has marked it lame.
type Server struct {
	IP         string `json:"ip"`
	Zone       string `json:"zone"`
	TTL        int    `json:"ttl"`        // seconds until this entry expires
	PingMs     int    `json:"pingMs"`     // smoothed round-trip time
	VarMs      int    `json:"varMs"`      // round-trip variance
	TimeoutMs  int    `json:"timeoutMs"`  // retransmit timeout Unbound uses for it
	Timeouts   int    `json:"timeouts"`   // recent timeouts (A + AAAA + other)
	EDNS       bool   `json:"edns"`       // server supports EDNS
	Lame       bool   `json:"lame"`       // marked lame for some query type
	DNSSECLame bool   `json:"dnssecLame"` // lame for DNSSEC (no signatures)
}

func (c *Client) Infra(ctx context.Context) ([]Server, error) {
	out, err := c.run(ctx, "dump_infra")
	if err != nil {
		return nil, err
	}
	return ParseInfra(out), nil
}

// ParseInfra parses dump_infra lines such as
//
//	192.5.6.30 com. ttl 467 ping 2 var 76 rtt 306 rto 306 tA 0 tAAAA 0 tother 0 ednsknown 1 edns 0 delay 0 lame dnssec 0 rec 0 A 0 other 0
//
// Entries that have expired print "expired" instead and are skipped.
func ParseInfra(out string) []Server {
	var list []Server
	sc := bufio.NewScanner(strings.NewReader(out))
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) < 4 || f[2] != "ttl" {
			continue
		}
		s := Server{IP: f[0], Zone: f[1]}
		kv := map[string]int{}
		for i := 2; i+1 < len(f); i++ {
			if n, err := strconv.Atoi(f[i+1]); err == nil {
				key := f[i]
				// After "lame" the keys are lameness flags; prefix them.
				if seenLame(f[:i]) {
					key = "lame." + key
				}
				kv[key] = n
				i++
			}
		}
		s.TTL = kv["ttl"]
		s.PingMs = kv["ping"]
		s.VarMs = kv["var"]
		s.TimeoutMs = kv["rto"]
		s.Timeouts = kv["tA"] + kv["tAAAA"] + kv["tother"]
		s.EDNS = kv["edns"] >= 0 && kv["ednsknown"] == 1
		s.DNSSECLame = kv["lame.dnssec"] != 0
		s.Lame = s.DNSSECLame || kv["lame.rec"] != 0 || kv["lame.A"] != 0 || kv["lame.other"] != 0
		list = append(list, s)
	}
	return list
}

func seenLame(f []string) bool {
	for _, x := range f {
		if x == "lame" {
			return true
		}
	}
	return false
}

// Option reads one config value with `get_option`, e.g. "rrset-cache-size".
func (c *Client) Option(ctx context.Context, name string) (string, error) {
	out, err := c.run(ctx, "get_option", name)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(out), nil
}
