package main

import (
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	libcrypto "github.com/libp2p/go-libp2p/core/crypto"
)

// Never create the source database. VACUUM INTO sees one committed SQLite
// snapshot, including committed WAL pages, while the original keeps serving.
func backupServer(dbPath, destinationParent string) (string, error) {
	if dbPath == "" || destinationParent == "" {
		return "", errors.New("provide the existing database and a backup parent directory")
	}
	source, err := filepath.Abs(dbPath)
	if err != nil {
		return "", err
	}
	parent, err := filepath.Abs(destinationParent)
	if err != nil {
		return "", err
	}
	for _, dir := range []string{filepath.Dir(source), parent} {
		if err := backupDirectory(dir); err != nil {
			return "", err
		}
	}
	info, err := os.Lstat(source)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Size() < 100 {
		return "", errors.New("expected an existing SQLite database file")
	}
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		sidecar, err := os.Lstat(source + suffix)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return "", err
		}
		if !sidecar.Mode().IsRegular() {
			return "", errors.New("unexpected SQLite sidecar file type")
		}
	}
	db, err := backupReader(source, false)
	if err != nil {
		return "", err
	}
	defer db.Close()
	var schema, signing int
	if err := db.QueryRow("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('identity','devices','heads','events','nonces')").Scan(&schema); err != nil {
		return "", err
	}
	if schema != 5 {
		return "", errors.New("source is not an AVF Vault Sync database")
	}
	if err := db.QueryRow("SELECT count(*) FROM identity WHERE id=1 AND typeof(key)='blob' AND length(key)>0").Scan(&signing); err != nil || signing != 1 {
		return "", errors.New("missing server signing identity in database")
	}
	dir, err := os.MkdirTemp(parent, "avf-backup-"+time.Now().UTC().Format("20060102T150405Z")+"-")
	if err != nil {
		return "", err
	}
	created, err := os.Stat(dir)
	if err != nil {
		return "", err
	}
	owned, err := os.OpenRoot(dir)
	if err != nil {
		_ = os.Remove(dir)
		return "", err
	}
	complete := false
	defer func() {
		if !complete {
			// Remove only our fixed output names, through the original directory
			// handle. Never recursively delete a replacement or somebody's files.
			for _, name := range []string{".checksums-pending", "server.sqlite.rtc/webrtc-peer.key", "server.sqlite.rtc", "server.sqlite-journal", "server.sqlite-wal", "server.sqlite-shm", "server.sqlite"} {
				_ = owned.Remove(filepath.FromSlash(name))
			}
		}
		_ = owned.Close()
		if !complete {
			if now, e := os.Lstat(dir); e == nil && os.SameFile(created, now) {
				_ = os.Remove(dir)
			}
		}
	}()
	if err := privateBackupDirectory(dir); err != nil {
		return "", err
	}
	const dbName = "server.sqlite"
	dest := filepath.Join(dir, dbName)
	file, err := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return "", err
	}
	if err := file.Close(); err != nil {
		return "", err
	}
	if _, err := db.Exec("VACUUM INTO ?", dest); err != nil {
		return "", fmt.Errorf("snapshot database: %w", err)
	}
	check, err := backupReader(dest, true)
	if err != nil {
		return "", err
	}
	var result string
	err = check.QueryRow("PRAGMA quick_check(1)").Scan(&result)
	err = errors.Join(err, check.Close())
	if err != nil {
		return "", err
	}
	if result != "ok" {
		return "", errors.New("backup failed SQLite integrity check")
	}

	names := []string{dbName}
	key, err := backupPeerKey(source + ".rtc")
	if err != nil {
		return "", err
	}
	if key != nil {
		const keyName = dbName + ".rtc/webrtc-peer.key"
		if err := os.Mkdir(filepath.Join(dir, dbName+".rtc"), 0700); err != nil {
			return "", err
		}
		if err := backupWrite(filepath.Join(dir, filepath.FromSlash(keyName)), key); err != nil {
			return "", err
		}
		names = append(names, keyName)
	}
	manifest, err := backupChecksums(dir, names)
	if err != nil {
		return "", err
	}
	// Publish the manifest last. A directory without SHA256SUMS is incomplete.
	pending := filepath.Join(dir, ".checksums-pending")
	if err := backupWrite(pending, []byte(manifest)); err != nil {
		return "", err
	}
	stored, err := os.ReadFile(pending)
	if err != nil {
		return "", err
	}
	verified, err := backupChecksums(dir, names)
	if err != nil {
		return "", err
	}
	if string(stored) != verified {
		return "", errors.New("backup checksum verification failed")
	}
	if err := os.Rename(pending, filepath.Join(dir, "SHA256SUMS")); err != nil {
		return "", err
	}
	complete = true
	return dir, nil
}

// Reject symlinks in every component, including ancestors of an apparently
// ordinary source or destination. The caller selects an existing parent.
func backupDirectory(dir string) error {
	if parent := filepath.Dir(dir); parent != dir {
		if err := backupDirectory(parent); err != nil {
			return err
		}
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("backup paths must use real directories without symbolic links")
	}
	return nil
}

func privateBackupDirectory(dir string) error {
	if runtime.GOOS == "windows" {
		// Windows ignores the POSIX mode. Before writing any secret, remove
		// inherited access and install a user-only inheritable ACL.
		current, err := user.Current()
		if err != nil {
			return err
		}
		if !strings.HasPrefix(current.Uid, "S-1-") {
			return errors.New("could not identify Windows backup owner")
		}
		acl := filepath.Join(os.Getenv("SystemRoot"), "System32", "icacls.exe")
		if !filepath.IsAbs(acl) {
			return errors.New("could not locate Windows ACL tool")
		}
		if err := exec.Command(acl, dir, "/inheritance:r", "/grant:r", "*"+current.Uid+":(OI)(CI)F").Run(); err != nil {
			return errors.New("could not establish a private Windows backup directory")
		}
		return nil
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if info.Mode().Perm() != 0700 {
		return errors.New("destination does not support owner-only backup directories")
	}
	return nil
}

func backupReader(path string, immutable bool) (*sql.DB, error) {
	u := url.URL{Path: filepath.ToSlash(path)}
	q := url.Values{"mode": {"ro"}, "_pragma": {"trusted_schema(0)", "busy_timeout(5000)"}}
	if immutable {
		q.Set("immutable", "1")
	}
	db, err := sql.Open("sqlite3", "file:"+u.EscapedPath()+"?"+q.Encode())
	if err == nil {
		db.SetMaxOpenConns(1)
	}
	return db, err
}

func backupPeerKey(dir string) ([]byte, error) {
	info, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("unexpected WebRTC key directory")
	}
	name := filepath.Join(dir, "webrtc-peer.key")
	info, err = os.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > 65536 {
		return nil, errors.New("unexpected WebRTC key file")
	}
	f, err := os.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	actual, err := f.Stat()
	if err != nil || !os.SameFile(info, actual) {
		return nil, errors.New("WebRTC key changed while opening backup")
	}
	buf, err := io.ReadAll(io.LimitReader(f, 65537))
	if err != nil {
		return nil, err
	}
	if len(buf) > 65536 {
		return nil, errors.New("unexpected WebRTC key size")
	}
	if _, err := libcrypto.UnmarshalPrivateKey(buf); err != nil {
		return nil, errors.New("invalid WebRTC key in source")
	}
	return buf, nil
}

func backupWrite(name string, data []byte) error {
	f, err := os.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	return errors.Join(err, f.Close())
}

func backupChecksums(dir string, names []string) (string, error) {
	var manifest strings.Builder
	for _, name := range names {
		f, err := os.Open(filepath.Join(dir, filepath.FromSlash(name)))
		if err != nil {
			return "", err
		}
		h := sha256.New()
		_, err = io.Copy(h, f)
		if err = errors.Join(err, f.Close()); err != nil {
			return "", err
		}
		fmt.Fprintf(&manifest, "%x  %s\n", h.Sum(nil), name)
	}
	return manifest.String(), nil
}
