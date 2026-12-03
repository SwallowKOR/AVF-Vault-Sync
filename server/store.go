package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sync"

	_ "github.com/ncruces/go-sqlite3/driver"
)

const schema = `
CREATE TABLE IF NOT EXISTS identity(id INTEGER PRIMARY KEY CHECK(id=1), key BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS devices(
 vault TEXT NOT NULL, device TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','member')),
 envelope TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, cursor INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(vault,device)
);
CREATE UNIQUE INDEX IF NOT EXISTS vault_owner ON devices(vault) WHERE role='owner';
CREATE TABLE IF NOT EXISTS nonces(device TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(device,nonce));
CREATE INDEX IF NOT EXISTS nonce_expiry ON nonces(expires);
CREATE TABLE IF NOT EXISTS heads(vault TEXT NOT NULL, file TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(vault,file));
CREATE TABLE IF NOT EXISTS events(
 seq INTEGER PRIMARY KEY AUTOINCREMENT, vault TEXT NOT NULL, device TEXT NOT NULL, change_id TEXT NOT NULL,
 file TEXT NOT NULL, base INTEGER NOT NULL, version INTEGER NOT NULL, conflict INTEGER NOT NULL, cipher TEXT NOT NULL,
 UNIQUE(vault,change_id)
);
CREATE INDEX IF NOT EXISTS event_feed ON events(vault,seq);
`

// Original Vaults and events used one content key. Missing epoch rows represent
// epoch 1, including for Vaults created after this migration.
const keyEpochMigration = `
CREATE TABLE vault_epochs(vault TEXT PRIMARY KEY,epoch INTEGER NOT NULL CHECK(epoch>=2));
ALTER TABLE events ADD COLUMN epoch INTEGER NOT NULL DEFAULT 1;
ALTER TABLE devices ADD COLUMN receiving_key TEXT NOT NULL DEFAULT '';
ALTER TABLE devices ADD COLUMN card_proof TEXT NOT NULL DEFAULT '';
PRAGMA user_version=1;
`

var (
	b64     = base64.RawURLEncoding.Strict()
	validID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
)

type service struct {
	health    *healthMonitor
	db        *sql.DB
	key       *ecdsa.PrivateKey
	serverKey string
	pairKey   [32]byte // This process alone can redeem the setup codes it issued.
	mu        sync.Mutex
	changed   chan struct{}
}

func publicID(k *ecdsa.PublicKey) string {
	return b64.EncodeToString(elliptic.Marshal(elliptic.P256(), k.X, k.Y))
}

func parsePublic(s string) (*ecdsa.PublicKey, bool) {
	der, err := b64.DecodeString(s)
	if err != nil || len(der) != 65 || b64.EncodeToString(der) != s {
		return nil, false
	}
	x, y := elliptic.Unmarshal(elliptic.P256(), der)
	if x == nil {
		return nil, false
	}
	return &ecdsa.PublicKey{Curve: elliptic.P256(), X: x, Y: y}, true
}

func openService(path string) (*service, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(abs, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := f.Close(); err != nil {
		return nil, err
	}
	p := url.URL{Path: filepath.ToSlash(abs)}
	q := url.Values{}
	q.Set("_txlock", "immediate")
	q.Add("_pragma", "busy_timeout(5000)")
	q.Add("_pragma", "journal_mode(WAL)")
	q.Add("_pragma", "synchronous(FULL)")
	db, err := sql.Open("sqlite3", "file:"+p.EscapedPath()+"?"+q.Encode())
	if err != nil {
		return nil, err
	}
	// One connection also serializes owner bootstrap and device revocation with writes.
	db.SetMaxOpenConns(1)
	key, err := initialize(db)
	if err != nil {
		db.Close()
		return nil, err
	}
	s := &service{db: db, key: key, serverKey: publicID(&key.PublicKey), changed: make(chan struct{})}
	rand.Read(s.pairKey[:])
	return s, nil
}

func initialize(db *sql.DB) (*ecdsa.PrivateKey, error) {
	tx, err := db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var schemaVersion int
	if err = tx.QueryRow("PRAGMA user_version").Scan(&schemaVersion); err != nil {
		return nil, err
	}
	if schemaVersion > 1 {
		return nil, errors.New("database was created by a newer server")
	}
	if _, err = tx.Exec(schema + blobSchema + managementSchema + ownerPairingSchema); err != nil {
		return nil, err
	}
	if schemaVersion == 0 {
		if _, err = tx.Exec(keyEpochMigration); err != nil {
			return nil, err
		}
	}
	var der []byte
	err = tx.QueryRow("SELECT key FROM identity WHERE id=1").Scan(&der)
	if errors.Is(err, sql.ErrNoRows) {
		key, e := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if e != nil {
			return nil, e
		}
		der, e = x509.MarshalECPrivateKey(key)
		if e != nil {
			return nil, e
		}
		_, err = tx.Exec("INSERT INTO identity(id,key) VALUES(1,?)", der)
	}
	if err != nil {
		return nil, err
	}
	key, err := x509.ParseECPrivateKey(der)
	if err != nil {
		return nil, err
	}
	if key.Curve != elliptic.P256() {
		return nil, errors.New("unexpected identity curve")
	}
	return key, tx.Commit()
}

func (s *service) bootstrap(vault, device string) error {
	if _, ok := parsePublic(device); !ok || !validID.MatchString(vault) {
		return errors.New("invalid vault or device public key")
	}
	result, err := s.db.Exec("INSERT INTO devices(vault,device,role) VALUES(?,?,'owner') ON CONFLICT DO NOTHING", vault, device)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if n == 0 && err == nil {
		var existing string
		if err = s.db.QueryRow("SELECT device FROM devices WHERE vault=? AND role='owner'", vault).Scan(&existing); err == nil && existing != device {
			return fmt.Errorf("vault already has an owner")
		}
	}
	return err
}

// recoverOwner requires local database access and the expected previous owner's
// public key, so two operators cannot silently replace each other's selection.
func (s *service) recoverOwner(vault, old, device string) error {
	_, oldValid := parsePublic(old)
	_, newValid := parsePublic(device)
	if !validID.MatchString(vault) || !oldValid || !newValid || old == device {
		return errors.New("provide a valid vault and two different device public keys")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	rs, err := tx.Exec("UPDATE devices SET active=0,role='member',envelope='' WHERE vault=? AND device=? AND role='owner' AND active=1", vault, old)
	if err != nil {
		return err
	}
	n, err := rs.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return errors.New("expected current owner does not match")
	}
	_, err = tx.Exec(`INSERT INTO devices(vault,device,role) VALUES(?,?,'owner')
		ON CONFLICT(vault,device) DO UPDATE SET role='owner',active=1,envelope='',cursor=0`, vault, device)
	if err != nil {
		return err
	}
	return tx.Commit()
}

func (s *service) wake() {
	s.mu.Lock()
	close(s.changed)
	s.changed = make(chan struct{})
	s.mu.Unlock()
}

func (s *service) signal() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.changed
}
