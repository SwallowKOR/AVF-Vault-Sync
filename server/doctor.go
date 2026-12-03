package main

import (
	"bufio"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

func doctor(db string, w io.Writer) error {
	fmt.Fprintf(w, "Platform: %s/%s\n", runtime.GOOS, runtime.GOARCH)
	if runtime.GOOS == "linux" {
		fmt.Fprintln(w, "Guest OS:", guestDistribution())
	}
	fmt.Fprintln(w, "User service:", userServiceState())
	dir, dirOK := diagnosticPermissions(filepath.Dir(db), true)
	file, fileOK := diagnosticPermissions(db, false)
	fmt.Fprintln(w, "Data directory permissions:", dir)
	fmt.Fprintln(w, "Database permissions:", file)
	permissionsOK := dirOK && fileOK
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		mode, ok := diagnosticPermissions(db+suffix, false)
		if mode != "missing" {
			fmt.Fprintf(w, "SQLite %s permissions: %s\n", strings.ToUpper(suffix[1:]), mode)
			if !ok {
				permissionsOK = false
			}
		}
	}
	dbState := "not checked"
	if (dirOK || dir == "shared") && (fileOK || file == "shared") {
		dbState = checkStore(db)
	}
	fmt.Fprintln(w, "Read-only SQLite quick check:", dbState)
	s, err := readHealth(db)
	now := time.Now().Unix()
	alive := false
	portsOK := true
	if err != nil {
		fmt.Fprintln(w, "Server: no usable diagnostic summary. Start a 0.1.3 or later server for this database.")
	} else {
		state := runtimeStatus(s, now)
		alive = state == "recent heartbeat"
		fmt.Fprintln(w, "Server:", state)
		if problem := s.startupResult(); problem != "" {
			fmt.Fprintln(w, "Last startup:", problem)
		}
		fmt.Fprintln(w, "Last server report (UTC):", time.Unix(s.Updated, 0).UTC().Format(time.RFC3339))
		for _, port := range []struct {
			name, protocol string
			number         uint16
		}{{"HTTP", "tcp", s.Ports.HTTP}, {"WebRTC Direct", "udp", s.Ports.Direct}} {
			if port.number == 0 {
				fmt.Fprintf(w, "%s listener: disabled\n", port.name)
				continue
			}
			observed := socketStatus(port.protocol, port.number)
			if observed == "not observed" {
				portsOK = false
			}
			fmt.Fprintf(w, "%s listener: %s %d (%s in this network namespace)\n", port.name, strings.ToUpper(port.protocol), port.number, observed)
		}
		if s.Ports.Gateway != 0 {
			fmt.Fprintf(w, "Advertised Android gateway: UDP %d (reachability requires a client test)\n", s.Ports.Gateway)
		}
		if h := s.History; len(h) > 0 && h[len(h)-1].Window > now/windowSeconds*windowSeconds-historyWindows*windowSeconds && h[len(h)-1].Window <= now {
			fmt.Fprintln(w, "Most recent RPC activity window:")
			b := h[len(h)-1]
			printBucket(w, b)
			switch {
			case b.Errors > 0:
				fmt.Fprintln(w, "Recent result: storage errors were recorded; review the database checks above.")
			case b.Clock > 0:
				fmt.Fprintln(w, "Recent result: requests were rejected for clock skew; check the clocks on connecting devices.")
			case b.Auth > 0:
				fmt.Fprintln(w, "Recent result: access or signature checks rejected requests; confirm the device approval and saved server identity if unexpected.")
			case b.Epoch > 0:
				fmt.Fprintln(w, "Recent result: an older vault key version was rejected; reconnect the approved device to receive its current key.")
			case b.Rejected > 0:
				fmt.Fprintln(w, "Recent result: one or more requests were rejected; check the originating client's last error.")
			case b.Push > 0 || b.PullData > 0:
				fmt.Fprintln(w, "Recent result: file-change requests succeeded.")
			default:
				fmt.Fprintln(w, "Recent result: requests reached the server; no file changes were transferred in this window.")
			}
		} else {
			fmt.Fprintln(w, "Recent RPC activity: none recorded within 24 hours")
		}
	}
	if !permissionsOK || dbState != "ok" || !alive || !portsOK {
		return errors.New("One or more local checks need attention.")
	}
	fmt.Fprintln(w, "Result: local server and storage checks passed.")
	return nil
}

func guestDistribution() string {
	f, err := os.Open("/etc/os-release")
	if err != nil {
		return "Linux (distribution unavailable)"
	}
	defer f.Close()
	debian := false
	major := 0
	scan := bufio.NewScanner(io.LimitReader(f, 8192))
	for scan.Scan() {
		key, value, ok := strings.Cut(scan.Text(), "=")
		if !ok {
			continue
		}
		value = strings.Trim(value, "\"'")
		switch key {
		case "ID":
			debian = value == "debian"
		case "VERSION_ID":
			major, _ = strconv.Atoi(value)
		}
	}
	if debian && major > 0 && major < 1000 {
		return fmt.Sprintf("Debian %d", major)
	}
	if debian {
		return "Debian"
	}
	return "Linux (other or unspecified distribution)"
}

func diagnosticPermissions(path string, directory bool) (string, bool) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return "missing", false
	}
	if err != nil {
		return "unavailable", false
	}
	if info.Mode()&os.ModeSymlink != 0 || info.IsDir() != directory || !directory && !info.Mode().IsRegular() {
		return "unexpected file type", false
	}
	if runtime.GOOS == "windows" {
		return "platform-managed", true
	}
	if info.Mode().Perm()&0077 != 0 {
		return "shared", false
	}
	required := os.FileMode(0600)
	if directory {
		required = 0700
	}
	if info.Mode().Perm()&required != required {
		return "owner access incomplete", false
	}
	return "owner-only", true
}

func userServiceState() string {
	if runtime.GOOS != "linux" {
		return "not applicable"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	// Map only these fixed systemd properties into public output. Never request
	// service diagnostics, journal entries, environment variables or arguments.
	result, err := exec.CommandContext(ctx, "systemctl", "--user", "show", "avf-vault-sync.service", "--property=LoadState", "--property=ActiveState").Output()
	if err != nil {
		return "unavailable; foreground or container operation is supported"
	}
	if strings.Contains(string(result), "LoadState=not-found") {
		return "not installed"
	}
	for _, line := range strings.Split(string(result), "\n") {
		switch line {
		case "ActiveState=active":
			return "active"
		case "ActiveState=inactive":
			return "inactive"
		case "ActiveState=failed":
			return "failed"
		case "ActiveState=activating", "ActiveState=deactivating", "ActiveState=reloading":
			return "changing state"
		}
	}
	return "unknown"
}

// On Linux these are local socket tables. A bound port proves neither that this
// process owns the socket nor that a hotspot client can reach it.
func socketStatus(protocol string, port uint16) string {
	if runtime.GOOS != "linux" {
		return "unavailable"
	}
	seenTable := false
	for _, suffix := range []string{"", "6"} {
		f, err := os.Open("/proc/net/" + protocol + suffix)
		if err != nil {
			continue
		}
		scan := bufio.NewScanner(f)
		for scan.Scan() {
			fields := strings.Fields(scan.Text())
			if len(fields) < 4 || protocol == "tcp" && fields[3] != "0A" {
				continue
			}
			_, raw, ok := strings.Cut(fields[1], ":")
			n, err := strconv.ParseUint(raw, 16, 16)
			if ok && err == nil && uint16(n) == port {
				f.Close()
				return "observed"
			}
		}
		if scan.Err() == nil {
			seenTable = true
		}
		f.Close()
	}
	if seenTable {
		return "not observed"
	}
	return "unavailable"
}

// A cleanly closed database can be opened immutably with no auxiliary files.
// For committed live WAL pages, use a read-only connection with the existing
// shared-memory index. Never create missing sidecars or perform WAL recovery.
func checkStore(path string) string {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "unavailable"
	}
	base, err := os.Lstat(abs)
	if err != nil || !base.Mode().IsRegular() || base.Size() < 100 {
		return "unreadable or invalid database"
	}
	rollback, journalErr := os.Lstat(abs + "-journal")
	if !errors.Is(journalErr, os.ErrNotExist) {
		if journalErr != nil || !rollback.Mode().IsRegular() {
			return "unavailable journal files"
		}
		if rollback.Size() > 0 {
			return "rollback journal present; retry after a clean server shutdown"
		}
	}
	wal, walErr := os.Lstat(abs + "-wal")
	shm, shmErr := os.Lstat(abs + "-shm")
	walAbsent := errors.Is(walErr, os.ErrNotExist)
	shmAbsent := errors.Is(shmErr, os.ErrNotExist)
	if !walAbsent && (walErr != nil || !wal.Mode().IsRegular()) || !shmAbsent && (shmErr != nil || !shm.Mode().IsRegular()) {
		return "unavailable journal files"
	}
	if !walAbsent && shmAbsent && wal.Size() > 0 {
		return "WAL needs its shared-memory index; retry after a clean server shutdown"
	}
	u := url.URL{Path: filepath.ToSlash(abs)}
	q := url.Values{"mode": {"ro"}, "_pragma": {"query_only(1)", "trusted_schema(0)", "busy_timeout(1500)"}}
	immutable := walAbsent || shmAbsent
	if immutable {
		q.Set("immutable", "1")
	}
	conn, err := sql.Open("sqlite3", "file:"+u.EscapedPath()+"?"+q.Encode())
	if err != nil {
		return "unavailable"
	}
	defer conn.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var count int
	err = conn.QueryRowContext(ctx, "SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('identity','devices','events','heads')").Scan(&count)
	if err != nil {
		return "busy, unreadable or invalid database"
	}
	if count != 4 {
		return "unrecognized server database"
	}
	var answer string
	if err := conn.QueryRowContext(ctx, "PRAGMA quick_check(1)").Scan(&answer); err != nil {
		return "incomplete; retry when the server is idle"
	}
	if immutable {
		after, statErr := os.Stat(abs)
		current, err := os.Lstat(abs + "-wal")
		if statErr != nil || !after.ModTime().Equal(base.ModTime()) || after.Size() != base.Size() || err == nil && (walAbsent || current.Size() != wal.Size()) {
			return "database changed; retry"
		}
	}
	if answer != "ok" {
		return "integrity check failed"
	}
	return "ok"
}
