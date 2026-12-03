package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const cipherLimit = 4 << 20
const clockWindow = 300

type request struct {
	Device    string `json:"device"`
	Nonce     string `json:"nonce"`
	Time      int64  `json:"time"`
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
}

type response struct {
	Nonce     string `json:"nonce"`
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
}

type command struct {
	Secret          string        `json:"secret,omitempty"`
	Telemetry       string        `json:"telemetry,omitempty"`
	Config          string        `json:"config,omitempty"`
	AppliedVersion  int64         `json:"appliedVersion,omitempty"`
	ExpectedVersion int64         `json:"expectedVersion,omitempty"`
	Session         string        `json:"session,omitempty"`
	CapHash         string        `json:"capHash,omitempty"`
	TTL             int64         `json:"ttl,omitempty"`
	ID              string        `json:"id,omitempty"`
	BlobIDs         []string      `json:"blobIds,omitempty"`
	Action          string        `json:"action"`
	Vault           string        `json:"vault"`
	Target          string        `json:"target"`
	Envelope        string        `json:"envelope"`
	Epoch           int64         `json:"epoch"`
	ReceivingKey    string        `json:"receivingKey"`
	CardProof       string        `json:"cardProof"`
	Grants          []deviceGrant `json:"grants"`
	ChangeID        string        `json:"changeId"`
	FileID          string        `json:"fileId"`
	Base            int64         `json:"base"`
	Cipher          string        `json:"cipher"`
	After           int64         `json:"after"`
	Seq             int64         `json:"seq"`
	WaitMS          int64         `json:"waitMs"`
}

type result map[string]any
type event struct {
	Seq      int64  `json:"seq"`
	Device   string `json:"device"`
	ChangeID string `json:"changeId"`
	FileID   string `json:"fileId"`
	Base     int64  `json:"base"`
	Version  int64  `json:"version"`
	Conflict bool   `json:"conflict"`
	Cipher   string `json:"cipher"`
	Epoch    int64  `json:"epoch"`
}

func failure(code string) result { return result{"ok": false, "error": code} }

func digest(fields ...string) []byte {
	h := sha256.Sum256([]byte(strings.Join(fields, "\n")))
	return h[:]
}

func signature(key *ecdsa.PrivateKey, msg []byte) (string, error) {
	r, s, err := ecdsa.Sign(rand.Reader, key, msg)
	if err != nil {
		return "", err
	}
	raw := make([]byte, 64)
	r.FillBytes(raw[:32])
	s.FillBytes(raw[32:])
	return b64.EncodeToString(raw), nil
}

func (s *service) verify(r request) bool {
	pub, ok := parsePublic(r.Device)
	nonce, err := b64.DecodeString(r.Nonce)
	if !ok || err != nil || len(nonce) != 16 || b64.EncodeToString(nonce) != r.Nonce {
		return false
	}
	sig, err := b64.DecodeString(r.Signature)
	if err != nil || len(sig) != 64 {
		return false
	}
	msg := digest("avf-request-v1", s.serverKey, r.Device, r.Nonce, strconv.FormatInt(r.Time, 10), r.Payload)
	return ecdsa.Verify(pub, msg, new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:]))
}

func (s *service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Path == "/console/session" {
		s.consoleExchange(w, r)
		return
	}
	if r.URL.Path != "/rpc" {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodPost {
		s.health.record("", failure("invalid_request"))
		w.Header().Set("Allow", "POST")
		http.Error(w, "POST required", 405)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 6<<20))
	if err != nil {
		s.health.record("", failure("invalid_request"))
		http.Error(w, "invalid request size", 413)
		return
	}
	var req request
	if json.Unmarshal(body, &req) != nil || len(req.Nonce) > 32 {
		s.health.record("", failure("invalid_request"))
		http.Error(w, "invalid request", 400)
		return
	}
	res := s.handle(r.Context(), req)
	data, err := json.Marshal(res)
	if err != nil {
		http.Error(w, "encoding failed", 500)
		return
	}
	rep := response{Nonce: req.Nonce, Payload: b64.EncodeToString(data)}
	rep.Signature, err = signature(s.key, digest("avf-response-v1", s.serverKey, rep.Nonce, rep.Payload))
	if err != nil {
		http.Error(w, "signature failed", 500)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(rep)
}

func (s *service) handle(ctx context.Context, req request) (outcome result) {
	var cmd command
	defer func() { s.health.record(cmd.Action, outcome) }()
	now := time.Now().Unix()
	if !s.verify(req) {
		return failure("invalid_signature")
	}
	if req.Time < now-clockWindow || req.Time > now+clockWindow {
		return failure("clock_skew")
	}
	raw, err := b64.DecodeString(req.Payload)
	if err != nil || !json.Valid(raw) {
		return failure("invalid_request")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&cmd) != nil || !validID.MatchString(cmd.Vault) {
		return failure("invalid_request")
	}
	if cmd.Epoch == 0 {
		cmd.Epoch = 1
	}
	ch := s.signal()
	out, err := s.transact(ctx, req, cmd, true)
	if err != nil {
		return failure("storage_error")
	}
	if out["ok"] == true && (cmd.Action == "push" || cmd.Action == "revoke" || cmd.Action == "rotate") {
		s.wake()
	}
	if cmd.Action != "pull" || cmd.WaitMS <= 0 || out["ok"] != true {
		return out
	}
	if len(out["events"].([]event)) > 0 {
		return out
	}
	timer := time.NewTimer(time.Duration(min(cmd.WaitMS, 15000)) * time.Millisecond)
	defer timer.Stop()
	select {
	case <-ch:
	case <-timer.C:
	case <-ctx.Done():
		return failure("canceled")
	}
	// Recheck membership after a wake. The original, fresh request owns this wait.
	out, err = s.transact(ctx, req, cmd, false)
	if err != nil {
		return failure("storage_error")
	}
	return out
}

func (s *service) transact(ctx context.Context, req request, cmd command, fresh bool) (result, error) {
	claim := cmd.Action == "owner.claim"
	if claim && ctx.Value(directRPCKey{}) != true {
		return failure("direct_required"), nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if claim {
		out, err := s.claimOwner(tx, req.Device, cmd)
		if err != nil || out["ok"] != true {
			return out, err
		}
	}
	var role, envelope string
	var epoch int64
	err = tx.QueryRow(`SELECT d.role,d.envelope,COALESCE(v.epoch,1) FROM devices d
		LEFT JOIN vault_epochs v ON v.vault=d.vault WHERE d.vault=? AND d.device=? AND d.active=1`, cmd.Vault, req.Device).Scan(&role, &envelope, &epoch)
	if errors.Is(err, sql.ErrNoRows) {
		return failure("forbidden"), nil
	}
	if err != nil {
		return nil, err
	}
	if fresh {
		if _, err := tx.Exec("DELETE FROM closed_consoles WHERE expires<=?", time.Now().Unix()); err != nil {
			return nil, err
		}
		if _, err := tx.Exec("DELETE FROM console_sessions WHERE expires<=?", time.Now().Unix()); err != nil {
			return nil, err
		}
		if _, err := tx.Exec("DELETE FROM nonces WHERE expires < ?", time.Now().Unix()); err != nil {
			return nil, err
		}
		rs, err := tx.Exec("INSERT INTO nonces(device,nonce,expires) VALUES(?,?,?) ON CONFLICT DO NOTHING", req.Device, req.Nonce, req.Time+clockWindow)
		if err != nil {
			return nil, err
		}
		n, err := rs.RowsAffected()
		if err != nil {
			return nil, err
		}
		if n != 1 {
			return failure("replay"), nil
		}
	}
	if claim {
		return result{"ok": true, "role": role, "epoch": epoch}, tx.Commit()
	}
	out, err := dispatch(tx, req.Device, role, envelope, epoch, cmd)
	if err != nil {
		return nil, err
	}
	return out, tx.Commit()
}

func dispatch(tx *sql.Tx, device, role, envelope string, epoch int64, c command) (result, error) {
	if strings.HasPrefix(c.Action, "fleet.") {
		return fleetCommand(tx, device, role, epoch, c)
	}
	if strings.HasPrefix(c.Action, "console.") {
		return consoleCommand(tx, device, c)
	}
	if (c.Action == "approve" || c.Action == "revoke" || c.Action == "devices" || c.Action == "rotate") && role != "owner" {
		return failure("forbidden"), nil
	}
	switch c.Action {
	case "blob.put", "blob.get", "blob.missing":
		return dispatchBlob(tx, c, epoch)
	case "epoch":
		return result{"ok": true, "epoch": epoch}, nil
	case "key":
		return result{"ok": true, "role": role, "envelope": envelope, "epoch": epoch}, nil
	case "approve":
		if c.Epoch != epoch {
			return failure("epoch_mismatch"), nil
		}
		if _, ok := parsePublic(c.Target); !ok || c.Target == device || !validEnvelope(c.Envelope) {
			return failure("invalid_request"), nil
		}
		if c.ReceivingKey != "" || c.CardProof != "" || epoch > 1 {
			if _, ok := parsePublic(c.ReceivingKey); !ok || len(c.CardProof) == 0 || len(c.CardProof) > 2048 {
				return failure("invalid_request"), nil
			}
		}
		_, err := tx.Exec(`INSERT INTO devices(vault,device,role,envelope,receiving_key,card_proof) VALUES(?,?,'member',?,?,?)
			ON CONFLICT(vault,device) DO UPDATE SET envelope=excluded.envelope,receiving_key=excluded.receiving_key,card_proof=excluded.card_proof,active=1`, c.Vault, c.Target, c.Envelope, c.ReceivingKey, c.CardProof)
		return result{"ok": true}, err
	case "rotate":
		return rotateKeys(tx, device, epoch, c)
	case "revoke":
		if _, ok := parsePublic(c.Target); !ok || c.Target == device {
			return failure("invalid_request"), nil
		}
		_, err := tx.Exec("UPDATE devices SET active=0,envelope='' WHERE vault=? AND device=? AND role='member'", c.Vault, c.Target)
		return result{"ok": true}, err
	case "devices":
		rows, err := tx.Query("SELECT device,role,active,cursor,receiving_key,card_proof FROM devices WHERE vault=? ORDER BY device", c.Vault)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		list := make([]result, 0)
		for rows.Next() {
			var id, r, receiving, proof string
			var active bool
			var cursor int64
			if err := rows.Scan(&id, &r, &active, &cursor, &receiving, &proof); err != nil {
				return nil, err
			}
			list = append(list, result{"device": id, "role": r, "active": active, "cursor": cursor, "receivingKey": receiving, "cardProof": proof})
		}
		return result{"ok": true, "devices": list, "epoch": epoch}, rows.Err()
	case "push":
		return appendEvent(tx, device, epoch, c)
	case "pull":
		return pullEvents(tx, c)
	case "ack":
		if c.Seq < 0 {
			return failure("invalid_request"), nil
		}
		if c.Seq > 0 {
			var exists bool
			if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM events WHERE vault=? AND seq=?)", c.Vault, c.Seq).Scan(&exists); err != nil {
				return nil, err
			}
			if !exists {
				return failure("invalid_cursor"), nil
			}
		}
		_, err := tx.Exec("UPDATE devices SET cursor=MAX(cursor,?) WHERE vault=? AND device=?", c.Seq, c.Vault, device)
		return result{"ok": true}, err
	default:
		return failure("unknown_action"), nil
	}
}

func appendEvent(tx *sql.Tx, device string, epoch int64, c command) (result, error) {
	if !validID.MatchString(c.FileID) || !validID.MatchString(c.ChangeID) || c.Base < 0 || len(c.Cipher) == 0 || len(c.Cipher) > cipherLimit {
		return failure("invalid_request"), nil
	}
	var old event
	err := tx.QueryRow("SELECT seq,device,file,base,version,conflict,cipher,epoch FROM events WHERE vault=? AND change_id=?", c.Vault, c.ChangeID).Scan(&old.Seq, &old.Device, &old.FileID, &old.Base, &old.Version, &old.Conflict, &old.Cipher, &old.Epoch)
	if err == nil {
		if old.Device != device || old.FileID != c.FileID || old.Base != c.Base || old.Cipher != c.Cipher || old.Epoch != c.Epoch {
			return failure("change_id_reused"), nil
		}
		return result{"ok": true, "seq": old.Seq, "version": old.Version, "conflict": old.Conflict}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if c.Epoch != epoch {
		return failure("epoch_mismatch"), nil
	}
	var version int64
	err = tx.QueryRow("SELECT version FROM heads WHERE vault=? AND file=?", c.Vault, c.FileID).Scan(&version)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if c.Base > version {
		return failure("invalid_base"), nil
	}
	conflict := version != c.Base
	if !conflict {
		version++
		_, err = tx.Exec("INSERT INTO heads(vault,file,version) VALUES(?,?,?) ON CONFLICT(vault,file) DO UPDATE SET version=excluded.version", c.Vault, c.FileID, version)
		if err != nil {
			return nil, err
		}
	}
	rs, err := tx.Exec("INSERT INTO events(vault,device,change_id,file,base,version,conflict,cipher,epoch) VALUES(?,?,?,?,?,?,?,?,?)", c.Vault, device, c.ChangeID, c.FileID, c.Base, version, conflict, c.Cipher, c.Epoch)
	if err != nil {
		return nil, err
	}
	seq, err := rs.LastInsertId()
	return result{"ok": true, "seq": seq, "version": version, "conflict": conflict}, err
}

func pullEvents(tx *sql.Tx, c command) (result, error) {
	if c.After < 0 || c.WaitMS < 0 {
		return failure("invalid_request"), nil
	}
	rows, err := tx.Query("SELECT seq,device,change_id,file,base,version,conflict,cipher,epoch FROM events WHERE vault=? AND seq>? ORDER BY seq LIMIT 64", c.Vault, c.After)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := make([]event, 0)
	total := 0
	for rows.Next() {
		var e event
		if err := rows.Scan(&e.Seq, &e.Device, &e.ChangeID, &e.FileID, &e.Base, &e.Version, &e.Conflict, &e.Cipher, &e.Epoch); err != nil {
			return nil, fmt.Errorf("reading event: %w", err)
		}
		if len(list) > 0 && total+len(e.Cipher) > cipherLimit {
			break
		}
		list = append(list, e)
		total += len(e.Cipher)
	}
	return result{"ok": true, "events": list}, rows.Err()
}
