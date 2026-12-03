package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"avfsync/rtc"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: avfsync serve|owner|recover-owner|identity [flags]")
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	dbPath := flags.String("db", "avfsync.db", "path to private SQLite database")
	var vault, device, oldDevice, listen, direct string
	switch args[0] {
	case "owner", "recover-owner":
		flags.StringVar(&vault, "vault", "", "vault identifier")
		flags.StringVar(&device, "device", "", "verified device public key (base64url)")
		if args[0] == "recover-owner" {
			flags.StringVar(&oldDevice, "old-device", "", "expected current owner public key")
		}
	case "serve":
		flags.StringVar(&listen, "listen", "127.0.0.1:7878", "HTTP bind address, empty to disable")
		flags.StringVar(&direct, "rtc", "", "WebRTC Direct listen multiaddress")
	case "identity":
	default:
		return errors.New("unknown command")
	}
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional argument")
	}
	s, err := openService(*dbPath)
	if err != nil {
		return err
	}
	defer s.db.Close()
	switch args[0] {
	case "owner":
		return s.bootstrap(vault, device)
	case "recover-owner":
		return s.recoverOwner(vault, oldDevice, device)
	case "identity":
		fmt.Println(s.serverKey)
		return nil
	}
	if listen == "" && direct == "" {
		return errors.New("specify an HTTP or WebRTC listen address")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var httpListener net.Listener
	if listen != "" {
		httpListener, err = net.Listen("tcp", listen)
		if err != nil {
			return err
		}
		defer httpListener.Close()
	}
	if direct != "" {
		path, err := filepath.Abs(*dbPath)
		if err != nil {
			return err
		}
		rt, err := rtc.Listen(path+".rtc", direct, s)
		if err != nil {
			return err
		}
		defer rt.Close()
		for _, addr := range rt.Addresses() {
			fmt.Println("webrtc=" + addr)
		}
	}
	fmt.Println("serverKey=" + s.serverKey)
	if httpListener == nil {
		<-ctx.Done()
		return nil
	}
	fmt.Println("http=http://" + httpListener.Addr().String())
	server := http.Server{Handler: webHandler(s), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second, WriteTimeout: 35 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10}
	done := make(chan error, 1)
	go func() { done <- server.Serve(httpListener) }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return server.Shutdown(shutdown)
	}
}
