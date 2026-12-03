package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const windowSeconds = int64(15 * time.Minute / time.Second)
const historyWindows = 96
const healthFileLimit = 48 << 10

// This schema admits numbers and a boolean only. No request, log text, device
// key, path, peer address, or arbitrary error can enter an activity summary.
type healthBucket struct {
	Window   int64  `json:"window"`
	Accepted uint64 `json:"accepted"`
	Rejected uint64 `json:"rejected"`
	Errors   uint64 `json:"errors"`
	Push     uint64 `json:"push"`
	PullData uint64 `json:"pullData"`
	Auth     uint64 `json:"auth"`
	Clock    uint64 `json:"clock"`
	Epoch    uint64 `json:"epoch"`
}

type healthPorts struct {
	HTTP    uint16 `json:"http"`
	Direct  uint16 `json:"direct"`
	Gateway uint16 `json:"gateway"`
}

type healthSnapshot struct {
	Version uint8          `json:"version"`
	Failure uint8          `json:"failure,omitempty"`
	Running bool           `json:"running"`
	Updated int64          `json:"updated"`
	Ports   healthPorts    `json:"ports"`
	History []healthBucket `json:"history"`
}

const (
	startupDatabase uint8 = iota + 1
	startupHTTP
	startupDirect
	startupPairing
)

func (s healthSnapshot) startupResult() string {
	switch s.Failure {
	case startupDatabase:
		return "database could not be opened; check storage access"
	case startupHTTP:
		return "HTTP bind failed; check whether the port is in use"
	case startupDirect:
		return "WebRTC listener failed; check the guest interface and UDP port"
	case startupPairing:
		return "first-owner setup could not use a foreground terminal"
	default:
		return ""
	}
}

func udpPort(multiaddr string) uint16 {
	_, tail, found := strings.Cut(multiaddr, "/udp/")
	if !found {
		return 0
	}
	port, _, _ := strings.Cut(tail, "/")
	n, _ := strconv.ParseUint(port, 10, 16)
	return uint16(n)
}

func healthPath(db string) string { return db + ".health.json" }

func readHealth(db string) (healthSnapshot, error) {
	var s healthSnapshot
	path := healthPath(db)
	info, err := os.Lstat(path)
	if err != nil {
		return s, err
	}
	if !info.Mode().IsRegular() || info.Size() > healthFileLimit {
		return s, errors.New("unavailable activity summary")
	}
	f, err := os.Open(path)
	if err != nil {
		return s, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, healthFileLimit+1))
	if err != nil || len(data) > healthFileLimit || json.Unmarshal(data, &s) != nil || s.Version != 1 || len(s.History) > historyWindows || !validHealthTime(s.Updated) {
		return healthSnapshot{}, errors.New("invalid activity summary")
	}
	var previous int64
	for _, b := range s.History {
		if !validHealthTime(b.Window) || b.Window%windowSeconds != 0 || b.Window <= previous {
			return healthSnapshot{}, errors.New("invalid activity window")
		}
		previous = b.Window
	}
	return s, nil
}

func validHealthTime(t int64) bool { return t > 0 && t < 253402300800 } // 9999-12-31 UTC

type healthMonitor struct {
	db       string
	mu       sync.Mutex
	snapshot healthSnapshot
	dirty    bool
}

func newHealthMonitor(db string) *healthMonitor {
	old, _ := readHealth(db)
	return &healthMonitor{db: db, snapshot: healthSnapshot{Version: 1, History: old.History}}
}

func (m *healthMonitor) startupFailed(reason uint8) {
	if m == nil {
		return
	}
	// A second attempted launch must not replace a live server's report.
	old, err := readHealth(m.db)
	if err == nil && runtimeStatus(old, time.Now().Unix()) == "recent heartbeat" {
		return
	}
	m.mu.Lock()
	m.snapshot.Failure = reason
	m.snapshot.Ports = old.Ports
	m.mu.Unlock()
	_ = m.publish(true)
}

func (m *healthMonitor) prune(now int64) {
	from := now/windowSeconds*windowSeconds - (historyWindows-1)*windowSeconds
	h := m.snapshot.History
	first := sort.Search(len(h), func(i int) bool { return h[i].Window >= from })
	end := sort.Search(len(h), func(i int) bool { return h[i].Window > now })
	m.snapshot.History = h[first:end]
}

func (m *healthMonitor) record(action string, response result) {
	if m == nil {
		return
	}
	now := time.Now().Unix()
	window := now / windowSeconds * windowSeconds
	m.mu.Lock()
	defer m.mu.Unlock()
	h := m.snapshot.History
	if len(h) == 0 || h[len(h)-1].Window != window {
		m.prune(now)
		h = m.snapshot.History
		if len(h) == 0 || h[len(h)-1].Window != window {
			m.snapshot.History = append(h, healthBucket{Window: window})
		}
	}
	b := &m.snapshot.History[len(m.snapshot.History)-1]
	m.dirty = true
	if response["ok"] == true {
		b.Accepted++
		if action == "push" {
			b.Push++
		}
		if events, ok := response["events"].([]event); action == "pull" && ok && len(events) > 0 {
			b.PullData++
		}
		return
	}
	switch response["error"] {
	case "storage_error":
		b.Errors++
	case "forbidden", "invalid_signature", "pairing_invalid", "replay":
		b.Rejected++
		b.Auth++
	case "clock_skew":
		b.Rejected++
		b.Clock++
	case "epoch_mismatch":
		b.Rejected++
		b.Epoch++
	default:
		b.Rejected++
	}
}

// Only the publisher goroutine and its sequential start/stop calls write this
// file. RPC handlers update fixed counters in memory without performing I/O.
func (m *healthMonitor) publish(force bool) error {
	now := time.Now().Unix()
	m.mu.Lock()
	if !force && !m.dirty && now-m.snapshot.Updated < 60 && now >= m.snapshot.Updated {
		m.mu.Unlock()
		return nil
	}
	m.prune(now)
	m.snapshot.Updated = now
	s := m.snapshot
	s.History = append([]healthBucket(nil), s.History...)
	m.dirty = false
	m.mu.Unlock()
	p := healthPath(m.db)
	f, err := os.CreateTemp(filepath.Dir(p), ".avf-health-*")
	if err == nil {
		defer os.Remove(f.Name())
		err = json.NewEncoder(f).Encode(s)
		err = errors.Join(err, f.Close())
		if err == nil {
			err = os.Rename(f.Name(), p)
		}
	}
	if err != nil {
		m.mu.Lock()
		m.dirty = true
		m.mu.Unlock()
	}
	return err
}

func (m *healthMonitor) start(ports healthPorts) func() {
	m.mu.Lock()
	m.snapshot.Ports = ports
	m.snapshot.Running = true
	m.snapshot.Failure = 0
	m.mu.Unlock()
	if err := m.publish(true); err != nil {
		fmt.Fprintln(os.Stderr, "Local diagnostic summary is unavailable.")
	}
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		tick := time.NewTicker(15 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-tick.C:
				_ = m.publish(false)
			case <-stop:
				return
			}
		}
	}()
	return func() {
		close(stop)
		<-done
		m.mu.Lock()
		m.snapshot.Running = false
		m.mu.Unlock()
		_ = m.publish(true)
	}
}

func runtimeStatus(s healthSnapshot, now int64) string {
	if !s.Running {
		return "stopped"
	}
	if now < s.Updated || now-s.Updated > 90 {
		return "stale"
	}
	return "recent heartbeat"
}

func printBucket(w io.Writer, b healthBucket) {
	fmt.Fprintf(w, "%s  accepted=%d rejected=%d errors=%d  pushes=%d pulls_with_changes=%d access_rejections=%d clock_rejections=%d key_version_rejections=%d\n",
		time.Unix(b.Window, 0).UTC().Format(time.RFC3339), b.Accepted, b.Rejected, b.Errors, b.Push, b.PullData, b.Auth, b.Clock, b.Epoch)
}

func showHealthLogs(ctx context.Context, db string, w io.Writer, follow bool) error {
	var last healthBucket
	var state string
	fmt.Fprintln(w, "Local RPC activity in 15-minute UTC windows (latest 12 active windows within 24 hours).")
	for {
		s, err := readHealth(db)
		now := time.Now().Unix()
		next := "no diagnostic summary"
		if err == nil {
			next = runtimeStatus(s, now)
			if issue := s.startupResult(); issue != "" {
				next += " (" + issue + ")"
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			next = "unavailable diagnostic summary"
		}
		if next != state {
			fmt.Fprintln(w, "Server:", next)
			state = next
		}
		from := max(0, len(s.History)-12)
		if last.Window > now/windowSeconds*windowSeconds {
			last = healthBucket{}
		}
		for _, b := range s.History[from:] {
			if b.Window <= now/windowSeconds*windowSeconds-historyWindows*windowSeconds || b.Window > now || b.Window < last.Window || b == last {
				continue
			}
			printBucket(w, b)
			last = b
		}
		if !follow {
			return nil
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(5 * time.Second):
		}
	}
}
