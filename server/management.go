package main

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const managementSchema = `
CREATE TABLE IF NOT EXISTS fleet(
 vault TEXT NOT NULL,device TEXT NOT NULL,last_report INTEGER NOT NULL DEFAULT 0,
 telemetry TEXT NOT NULL DEFAULT '',applied_version INTEGER NOT NULL DEFAULT 0,
 config TEXT NOT NULL DEFAULT '',desired_version INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(vault,device)
);
CREATE TABLE IF NOT EXISTS console_sessions(
 session TEXT PRIMARY KEY,vault TEXT NOT NULL,device TEXT NOT NULL,cap_hash BLOB NOT NULL,
 expires INTEGER NOT NULL,number INTEGER NOT NULL DEFAULT 0,request TEXT NOT NULL DEFAULT '',reply TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS console_principal ON console_sessions(vault,device);
CREATE INDEX IF NOT EXISTS console_expiry ON console_sessions(expires);
CREATE TABLE IF NOT EXISTS closed_consoles(session TEXT PRIMARY KEY,expires INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS closed_console_expiry ON closed_consoles(expires);
CREATE TRIGGER IF NOT EXISTS remember_closed_console AFTER DELETE ON console_sessions
 WHEN OLD.expires>unixepoch()
 BEGIN INSERT OR REPLACE INTO closed_consoles(session,expires) VALUES(OLD.session,OLD.expires); END;
CREATE TRIGGER IF NOT EXISTS invalidate_console_grants AFTER UPDATE OF active,role ON devices
 WHEN OLD.active<>NEW.active OR OLD.role<>NEW.role
 BEGIN DELETE FROM console_sessions WHERE vault=OLD.vault AND device=OLD.device; END;
DELETE FROM console_sessions WHERE expires<=unixepoch();
DELETE FROM closed_consoles WHERE expires<=unixepoch();
DELETE FROM console_sessions WHERE rowid NOT IN (SELECT MAX(rowid) FROM console_sessions GROUP BY vault,device);
CREATE UNIQUE INDEX IF NOT EXISTS one_console_per_device ON console_sessions(vault,device);
`

const fleetLimit = 64 << 10
const mailboxLimit = 1 << 20
const maxConsoleTTL = 1800

func fixedBytes(s string, n int) ([]byte, bool) {
	if len(s) != b64.EncodedLen(n) {
		return nil, false
	}
	data, err := b64.DecodeString(s)
	return data, err == nil && len(data) == n && b64.EncodeToString(data) == s
}

// Validate only the public JWE framing. The content and keys stay at the endpoints.
func envelopeEpoch(value, typ string, limit int) (int64, bool) {
	if len(value) > limit {
		return 0, false
	}
	parts := strings.SplitN(value, ".", 6)
	if len(parts) != 5 || parts[1] != "" || len(parts[0]) > 512 || parts[3] == "" {
		return 0, false
	}
	if _, ok := fixedBytes(parts[2], 12); !ok {
		return 0, false
	}
	if _, ok := fixedBytes(parts[4], 16); !ok {
		return 0, false
	}
	if _, err := b64.DecodeString(parts[3]); err != nil {
		return 0, false
	}
	h, err := b64.DecodeString(parts[0])
	if err != nil {
		return 0, false
	}
	var hdr struct{ Alg, Enc, Typ, Kid string }
	if json.Unmarshal(h, &hdr) != nil || hdr.Alg != "dir" || hdr.Enc != "A256GCM" || hdr.Typ != typ {
		return 0, false
	}
	if hdr.Kid == "" {
		return 1, true
	}
	n, err := strconv.ParseInt(hdr.Kid, 10, 64)
	return n, err == nil && n >= 1 && strconv.FormatInt(n, 10) == hdr.Kid
}

type fleetRow struct {
	Device         string `json:"device"`
	Role           string `json:"role"`
	Active         bool   `json:"active"`
	Cursor         int64  `json:"cursor"`
	LastReport     int64  `json:"lastReport"`
	Telemetry      string `json:"telemetry"`
	AppliedVersion int64  `json:"appliedVersion"`
	DesiredVersion int64  `json:"desiredVersion"`
	Config         string `json:"config"`
}

func fleetCommand(tx *sql.Tx, device, role string, epoch int64, c command) (result, error) {
	switch c.Action {
	case "fleet.list":
		rows, err := tx.Query(`SELECT d.device,d.role,d.active,d.cursor,COALESCE(f.last_report,0),
		 COALESCE(f.telemetry,''),COALESCE(f.applied_version,0),COALESCE(f.desired_version,0),COALESCE(f.config,'')
		 FROM devices d LEFT JOIN fleet f ON f.vault=d.vault AND f.device=d.device
		 WHERE d.vault=? AND (?='owner' OR d.device=?) ORDER BY d.device`, c.Vault, role, device)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		list := []fleetRow{}
		for rows.Next() {
			var d fleetRow
			if err := rows.Scan(&d.Device, &d.Role, &d.Active, &d.Cursor, &d.LastReport, &d.Telemetry, &d.AppliedVersion, &d.DesiredVersion, &d.Config); err != nil {
				return nil, err
			}
			list = append(list, d)
		}
		return result{"ok": true, "devices": list}, rows.Err()
	case "fleet.get", "fleet.set", "fleet.report":
	default:
		return failure("unknown_action"), nil
	}
	target := device
	if c.Action == "fleet.set" {
		target = c.Target
		if target != device && role != "owner" {
			return failure("forbidden"), nil
		}
	}
	var current int64
	var config string
	err := tx.QueryRow(`SELECT COALESCE(f.desired_version,0),COALESCE(f.config,'') FROM devices d
	  LEFT JOIN fleet f ON f.vault=d.vault AND f.device=d.device WHERE d.vault=? AND d.device=? AND d.active=1`, c.Vault, target).Scan(&current, &config)
	if errors.Is(err, sql.ErrNoRows) {
		return failure("forbidden"), nil
	}
	if err != nil {
		return nil, err
	}
	if c.Action == "fleet.get" {
		return result{"ok": true, "config": config, "desiredVersion": current}, nil
	}
	if c.Action == "fleet.report" {
		version, ok := envelopeEpoch(c.Telemetry, "avf-fleet-status-v1", fleetLimit)
		if !ok || c.AppliedVersion < 0 || c.AppliedVersion > current {
			return failure("invalid_request"), nil
		}
		if version != epoch {
			return failure("epoch_mismatch"), nil
		}
		_, err := tx.Exec(`INSERT INTO fleet(vault,device,last_report,telemetry,applied_version) VALUES(?,?,?,?,?)
		  ON CONFLICT(vault,device) DO UPDATE SET last_report=excluded.last_report,telemetry=excluded.telemetry,applied_version=excluded.applied_version`,
			c.Vault, device, time.Now().Unix(), c.Telemetry, c.AppliedVersion)
		return result{"ok": true}, err
	}
	version, ok := envelopeEpoch(c.Config, "avf-fleet-config-v1", fleetLimit)
	if !ok || c.ExpectedVersion < 0 {
		return failure("invalid_request"), nil
	}
	if version != epoch {
		return failure("epoch_mismatch"), nil
	}
	if current != c.ExpectedVersion {
		if current == c.ExpectedVersion+1 && c.Config == config {
			return result{"ok": true, "desiredVersion": current}, nil
		}
		return failure("version_conflict"), nil
	}
	_, err = tx.Exec(`INSERT INTO fleet(vault,device,config,desired_version) VALUES(?,?,?,?)
	  ON CONFLICT(vault,device) DO UPDATE SET config=excluded.config,desired_version=excluded.desired_version`, c.Vault, target, c.Config, current+1)
	return result{"ok": true, "desiredVersion": current + 1}, err
}

func validSession(id string) bool {
	_, short := fixedBytes(id, 16)
	_, long := fixedBytes(id, 32)
	return short || long
}

type mailbox struct {
	number         int64
	request, reply string
}

func (m mailbox) id() string { return strconv.FormatInt(m.number, 10) }

func consoleCommand(tx *sql.Tx, device string, c command) (result, error) {
	if !validSession(c.Session) {
		return failure("invalid_request"), nil
	}
	now := time.Now().Unix()
	if c.Action == "console.open" {
		hash, ok := fixedBytes(c.CapHash, 32)
		if !ok || c.TTL <= 0 || c.TTL > maxConsoleTTL {
			return failure("invalid_request"), nil
		}
		var v, d string
		var existing []byte
		var expires int64
		err := tx.QueryRow("SELECT vault,device,cap_hash,expires FROM console_sessions WHERE session=?", c.Session).Scan(&v, &d, &existing, &expires)
		if err == nil {
			if v == c.Vault && d == device && subtle.ConstantTimeCompare(existing, hash) == 1 {
				return result{"ok": true, "expires": expires}, nil
			}
			return failure("session_conflict"), nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		// Remember only identifiers of retired sessions until their original expiry.
		// A delayed open retry must not displace a newer invitation.
		var closed bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM closed_consoles WHERE session=?)", c.Session).Scan(&closed); err != nil {
			return nil, err
		}
		if closed {
			return failure("session_closed"), nil
		}
		if _, err := tx.Exec("DELETE FROM console_sessions WHERE vault=? AND device=?", c.Vault, device); err != nil {
			return nil, err
		}
		expires = now + c.TTL
		_, err = tx.Exec("INSERT INTO console_sessions(session,vault,device,cap_hash,expires) VALUES(?,?,?,?,?)", c.Session, c.Vault, device, hash, expires)
		return result{"ok": true, "expires": expires}, err
	}
	if c.Action == "console.close" {
		_, err := tx.Exec("DELETE FROM console_sessions WHERE session=? AND vault=? AND device=?", c.Session, c.Vault, device)
		return result{"ok": true}, err
	}
	var m mailbox
	err := tx.QueryRow("SELECT number,request,reply FROM console_sessions WHERE session=? AND vault=? AND device=?", c.Session, c.Vault, device).Scan(&m.number, &m.request, &m.reply)
	if errors.Is(err, sql.ErrNoRows) {
		return failure("session_closed"), nil
	}
	if err != nil {
		return nil, err
	}
	switch c.Action {
	case "console.poll":
		if m.request != "" && m.reply == "" {
			return result{"ok": true, "request": result{"id": m.id(), "cipher": m.request}}, nil
		}
		return result{"ok": true, "request": nil}, nil
	case "console.reply":
		if _, ok := envelopeEpoch(c.Cipher, "avf-console-response", mailboxLimit); !ok {
			return failure("invalid_request"), nil
		}
		if m.number == 0 || c.ID != m.id() || (m.reply != "" && m.reply != c.Cipher) {
			return failure("session_conflict"), nil
		}
		_, err := tx.Exec("UPDATE console_sessions SET reply=? WHERE session=?", c.Cipher, c.Session)
		return result{"ok": true}, err
	default:
		return failure("unknown_action"), nil
	}
}

type browserRequest struct {
	Session string `json:"session"`
	Cap     string `json:"cap"`
	ID      string `json:"id"`
	Cipher  string `json:"cipher"`
}

func consoleOrigin(r *http.Request) (string, bool) {
	origin := r.Header.Get("Origin")
	if origin == "" || origin == "null" {
		return origin, true
	}
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.Host == "" || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return "", false
	}
	ip := net.ParseIP(u.Hostname())
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	return origin, (u.Scheme == scheme && strings.EqualFold(u.Host, r.Host)) || strings.EqualFold(u.Hostname(), "localhost") || (ip != nil && ip.IsLoopback())
}

func (s *service) consoleExchange(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Vary", "Origin")
	emit := func(status int, v result) {
		s.health.record("", v)
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(v)
	}
	origin, ok := consoleOrigin(r)
	if !ok {
		emit(403, failure("forbidden"))
		return
	}
	if origin != "" {
		w.Header().Set("Access-Control-Allow-Origin", origin)
	}
	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Methods", "POST")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST, OPTIONS")
		emit(405, failure("invalid_request"))
		return
	}
	var b browserRequest
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, mailboxLimit+4096))
	if err != nil {
		emit(413, failure("invalid_request"))
		return
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if !json.Valid(raw) || dec.Decode(&b) != nil {
		emit(400, failure("invalid_request"))
		return
	}
	capability, ok := fixedBytes(b.Cap, 32)
	if !validSession(b.Session) || !ok {
		emit(403, failure("forbidden"))
		return
	}
	n, err := strconv.ParseInt(b.ID, 10, 64)
	if err != nil || n <= 0 || n > 9007199254740991 || strconv.FormatInt(n, 10) != b.ID {
		emit(400, failure("invalid_request"))
		return
	}
	if _, ok := envelopeEpoch(b.Cipher, "avf-console-request", mailboxLimit); !ok {
		emit(400, failure("invalid_request"))
		return
	}
	tx, err := s.db.BeginTx(r.Context(), nil)
	if err != nil {
		emit(500, failure("storage_error"))
		return
	}
	defer tx.Rollback()
	var stored []byte
	var m mailbox
	err = tx.QueryRow(`SELECT s.cap_hash,s.number,s.request,s.reply FROM console_sessions s
	  JOIN devices d ON d.vault=s.vault AND d.device=s.device WHERE s.session=? AND s.expires>? AND d.active=1`, b.Session, time.Now().Unix()).Scan(&stored, &m.number, &m.request, &m.reply)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		emit(500, failure("storage_error"))
		return
	}
	digest := sha256.Sum256(capability)
	if errors.Is(err, sql.ErrNoRows) || subtle.ConstantTimeCompare(stored, digest[:]) != 1 {
		emit(403, failure("forbidden"))
		return
	}
	out := result{"ok": true, "pending": true}
	switch {
	case n == m.number && b.Cipher == m.request:
		if m.reply != "" {
			out = result{"ok": true, "pending": false, "cipher": m.reply}
		}
	case n == m.number+1 && (m.number == 0 || m.reply != ""):
		_, err = tx.Exec("UPDATE console_sessions SET number=?,request=?,reply='' WHERE session=?", n, b.Cipher, b.Session)
	default:
		emit(409, failure("session_conflict"))
		return
	}
	if err != nil || tx.Commit() != nil {
		emit(500, failure("storage_error"))
		return
	}
	emit(200, out)
}
