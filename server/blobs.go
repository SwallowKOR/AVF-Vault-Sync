package main

import (
	"crypto/sha256"
	"database/sql"
	"errors"
	"strings"
)

const blobSchema = `
CREATE TABLE IF NOT EXISTS blobs(
 vault TEXT NOT NULL, id TEXT NOT NULL, packet BLOB NOT NULL, PRIMARY KEY(vault,id)
) WITHOUT ROWID;
`

const maxPacket = (256 << 10) + 12 + 16 // plaintext chunk + AES-GCM nonce and tag
const maxChunks = 1024

func validBlobID(id string) bool {
	if len(id) != 43 {
		return false
	}
	raw, err := b64.DecodeString(id)
	return err == nil && len(raw) == sha256.Size && b64.EncodeToString(raw) == id
}

// The dispatcher checks device membership in c.Vault inside this transaction.
// Only ciphertext digests and AES-GCM packets are visible to storage.
func dispatchBlob(tx *sql.Tx, c command, currentEpoch int64) (result, error) {
	if c.Action == "blob.missing" {
		return missingBlobs(tx, c.Vault, c.BlobIDs)
	}
	if !validBlobID(c.FileID) {
		return failure("invalid_blob_id"), nil
	}
	switch c.Action {
	case "blob.get":
		var data []byte
		err := tx.QueryRow("SELECT packet FROM blobs WHERE vault=? AND id=?", c.Vault, c.FileID).Scan(&data)
		if errors.Is(err, sql.ErrNoRows) {
			return failure("missing_blob"), nil
		}
		if err != nil {
			return nil, err
		}
		return result{"ok": true, "cipher": b64.EncodeToString(data)}, nil
	case "blob.put":
		if len(c.Cipher) > b64.EncodedLen(maxPacket) {
			return failure("invalid_blob"), nil
		}
		data, err := b64.DecodeString(c.Cipher)
		if err != nil || len(data) <= 28 || len(data) > maxPacket {
			return failure("invalid_blob"), nil
		}
		sum := sha256.Sum256(data)
		if b64.EncodeToString(sum[:]) != c.FileID {
			return failure("blob_digest_mismatch"), nil
		}
		var exists bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM blobs WHERE vault=? AND id=?)", c.Vault, c.FileID).Scan(&exists); err != nil {
			return nil, err
		}
		if exists {
			return result{"ok": true}, nil
		}
		if c.Epoch != currentEpoch {
			return failure("epoch_mismatch"), nil
		}
		_, err = tx.Exec("INSERT INTO blobs(vault,id,packet) VALUES(?,?,?)", c.Vault, c.FileID, data)
		return result{"ok": true}, err
	}
	return failure("unknown_action"), nil
}

func missingBlobs(tx *sql.Tx, vault string, ids []string) (result, error) {
	if len(ids) > maxChunks {
		return failure("too_many_blobs"), nil
	}
	missing := []string{}
	if len(ids) == 0 {
		return result{"ok": true, "missing": missing}, nil
	}
	args := []any{vault}
	for _, id := range ids {
		if !validBlobID(id) {
			return failure("invalid_blob_id"), nil
		}
		args = append(args, id)
	}
	params := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
	rows, err := tx.Query("SELECT id FROM blobs WHERE vault=? AND id IN ("+params+")", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	present := make(map[string]bool, len(ids))
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		present[id] = true
	}
	for _, id := range ids {
		if !present[id] {
			missing = append(missing, id)
			present[id] = true
		}
	}
	return result{"ok": true, "missing": missing}, rows.Err()
}
