package main

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"time"
)

const ownerPairingSchema = `CREATE TABLE IF NOT EXISTS owner_pairings(
 vault TEXT PRIMARY KEY, verifier BLOB NOT NULL, expires INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS consume_owner_pairing AFTER INSERT ON devices WHEN NEW.role='owner'
 BEGIN DELETE FROM owner_pairings WHERE vault=NEW.vault; END;`

const ownerCodePrefix = "AVF-OWNER-1."

type ownerSetup struct {
	Version   int    `json:"v"`
	Address   string `json:"address"`
	ServerKey string `json:"serverKey"`
	Vault     string `json:"vault"`
	Secret    string `json:"secret"`
	Expires   int64  `json:"expires"`
}

type directRPCKey struct{}

// Only the WebRTC listener installs this handler. HTTP request headers and
// client-supplied addresses cannot select this transport.
func (s *service) serveDirect(w http.ResponseWriter, r *http.Request) {
	s.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), directRPCKey{}, true)))
}

func (s *service) pairingVerifier(secret []byte) []byte {
	h := hmac.New(sha256.New, s.pairKey[:])
	h.Write(secret)
	return h.Sum(nil)
}

// The public address comes from the running listener, including both pins.
// Issuing another code invalidates the previous one, even across processes.
func (s *service) issueOwnerCode(vault, address string) (string, error) {
	if !validID.MatchString(vault) || address == "" {
		return "", errors.New("provide a valid pairing vault and WebRTC Direct address")
	}
	var secret [32]byte
	rand.Read(secret[:])
	expires := time.Now().Add(10 * time.Minute).Unix()
	rs, err := s.db.Exec(`INSERT INTO owner_pairings(vault,verifier,expires)
		SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM devices WHERE vault=? AND role='owner')
		ON CONFLICT(vault) DO UPDATE SET verifier=excluded.verifier,expires=excluded.expires`,
		vault, s.pairingVerifier(secret[:]), expires, vault)
	if err != nil {
		return "", err
	}
	count, err := rs.RowsAffected()
	if err != nil || count == 0 {
		return "", err
	}
	packet := ownerSetup{Version: 1, Address: address, ServerKey: s.serverKey, Vault: vault, Secret: b64.EncodeToString(secret[:]), Expires: expires}
	data, err := json.Marshal(packet)
	if err != nil {
		return "", err
	}
	return ownerCodePrefix + b64.EncodeToString(data), nil
}

func (s *service) claimOwner(tx *sql.Tx, device string, c command) (result, error) {
	secret, ok := fixedBytes(c.Secret, 32)
	if !ok {
		return failure("pairing_invalid"), nil
	}
	var verifier []byte
	err := tx.QueryRow(`SELECT verifier FROM owner_pairings WHERE vault=? AND expires>?
		AND NOT EXISTS(SELECT 1 FROM devices WHERE vault=? AND role='owner')`,
		c.Vault, time.Now().Unix(), c.Vault).Scan(&verifier)
	if errors.Is(err, sql.ErrNoRows) {
		return failure("pairing_invalid"), nil
	}
	if err != nil {
		return nil, err
	}
	if !hmac.Equal(verifier, s.pairingVerifier(secret)) {
		return failure("pairing_invalid"), nil
	}
	if _, ok := parsePublic(c.ReceivingKey); !ok || c.Target != device || !validEnvelope(c.Envelope) ||
		len(c.CardProof) == 0 || len(c.CardProof) > 2048 || c.Epoch != 1 {
		return failure("invalid_request"), nil
	}
	_, err = tx.Exec(`INSERT INTO devices(vault,device,role,envelope,receiving_key,card_proof)
		VALUES(?,?,'owner',?,?,?)`, c.Vault, device, c.Envelope, c.ReceivingKey, c.CardProof)
	return result{"ok": true}, err
}
