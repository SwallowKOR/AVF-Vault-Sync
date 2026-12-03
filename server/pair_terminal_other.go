//go:build !linux

package main

import (
	"errors"
	"os"
	"runtime"
)

func pairingTerminal() (*os.File, error) {
	for _, f := range []*os.File{os.Stdin, os.Stdout} {
		info, err := f.Stat()
		if err != nil || info.Mode()&os.ModeCharDevice == 0 {
			return nil, errors.New("first-owner setup requires an interactive terminal")
		}
	}
	name := "/dev/tty"
	if runtime.GOOS == "windows" {
		name = "CONOUT$"
	}
	return os.OpenFile(name, os.O_WRONLY, 0)
}
