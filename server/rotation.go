package main

import "database/sql"

type deviceGrant struct {
	Target       string `json:"target"`
	ReceivingKey string `json:"receivingKey"`
	CardProof    string `json:"cardProof,omitempty"`
	Envelope     string `json:"envelope"`
}

func validEnvelope(value string) bool { return len(value) > 0 && len(value) <= 64<<10 }

func rotateKeys(tx *sql.Tx, owner string, epoch int64, c command) (result, error) {
	if c.Epoch != epoch {
		return failure("epoch_mismatch"), nil
	}
	if c.Target == owner {
		return failure("invalid_request"), nil
	}
	// Read the authorized roster under the same write lock that installs the envelopes.
	rows, err := tx.Query("SELECT device,receiving_key FROM devices WHERE vault=? AND active=1", c.Vault)
	if err != nil {
		return nil, err
	}
	expected := map[string]string{}
	for rows.Next() {
		var device, receiving string
		if err := rows.Scan(&device, &receiving); err != nil {
			rows.Close()
			return nil, err
		}
		expected[device] = receiving
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	if c.Target != "" {
		if _, exists := expected[c.Target]; !exists {
			return failure("roster_changed"), nil
		}
		delete(expected, c.Target)
	}
	if len(expected) != len(c.Grants) {
		return failure("roster_changed"), nil
	}
	for _, g := range c.Grants {
		if _, ok := parsePublic(g.ReceivingKey); !ok || !validEnvelope(g.Envelope) {
			return failure("invalid_request"), nil
		}
		receiving, exists := expected[g.Target]
		if !exists || (g.Target != owner && g.ReceivingKey != receiving) {
			return failure("roster_changed"), nil
		}
		delete(expected, g.Target)
	}
	for _, g := range c.Grants {
		if _, err := tx.Exec("UPDATE devices SET envelope=? WHERE vault=? AND device=?", g.Envelope, c.Vault, g.Target); err != nil {
			return nil, err
		}
	}
	if c.Target != "" {
		if _, err := tx.Exec("UPDATE devices SET envelope='',active=0 WHERE vault=? AND device=?", c.Vault, c.Target); err != nil {
			return nil, err
		}
	}
	next := epoch + 1
	_, err = tx.Exec("INSERT INTO vault_epochs(vault,epoch) VALUES(?,?) ON CONFLICT(vault) DO UPDATE SET epoch=excluded.epoch", c.Vault, next)
	return result{"ok": true, "epoch": next}, err
}
