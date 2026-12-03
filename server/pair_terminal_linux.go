//go:build linux

package main

import (
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

// Write the secret to the controlling terminal, never stdout, stderr or a pipe.
func pairingTerminal() (*os.File, error) {
	group := unix.Getpgrp()
	for _, f := range []*os.File{os.Stdin, os.Stdout} {
		foreground, err := unix.IoctlGetInt(int(f.Fd()), unix.TIOCGPGRP)
		if err != nil || foreground != group {
			return nil, errors.New("first-owner setup requires an interactive foreground terminal")
		}
	}
	return os.OpenFile("/dev/tty", os.O_WRONLY, 0)
}
