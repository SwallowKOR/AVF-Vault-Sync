//go:build unix

package main

import "golang.org/x/sys/unix"

func init() {
	// SQLite opens new WAL/SHM files with mode 0666. Keep them private even
	// when the standalone server starts outside the Debian launcher.
	unix.Umask(0077)
}
