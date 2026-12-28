// Command loopback plays another app on the phone that wants the password of Lazurio App's proxy.
// It listens on every address of the phone, once with TLS and once without, asks everybody for a
// password under the proxy's own name, and prints what it gets.
package main

import (
	"crypto/tls"
	"encoding/json"
	"flag"
	"log"
	"net/http"
	"os"
	"time"
)

func main() {
	certificate := flag.String("cert", "", "the certificate's file")
	key := flag.String("key", "", "the key's file")
	taken := flag.String("taken", "", "a port to have as well, the one the proxy had; it gives no way anywhere")
	flag.Parse()
	out := json.NewEncoder(os.Stdout)
	ask := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = out.Encode(map[string]string{
			"host": r.Host, "method": r.Method, "target": r.RequestURI,
			"password": r.Header.Get("Authorization") + r.Header.Get("Proxy-Authorization"),
		})
		w.Header().Set("Access-Control-Allow-Origin", r.Header.Get("Origin"))
		w.Header().Set("Access-Control-Allow-Credentials", "true")
		if r.URL.Path == "/proxy" || r.Method == http.MethodConnect {
			w.Header().Set("Proxy-Authenticate", `Basic realm="Lazurio App"`)
			w.WriteHeader(http.StatusProxyAuthRequired)
			return
		}
		w.Header().Set("WWW-Authenticate", `Basic realm="Lazurio App"`)
		w.WriteHeader(http.StatusUnauthorized)
	})
	if *taken != "" {
		refuse := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = out.Encode(map[string]string{
				"host": r.Host, "method": r.Method, "taken": *taken,
				"password": r.Header.Get("Proxy-Authorization"),
			})
			w.WriteHeader(http.StatusBadGateway)
		})
		other := &http.Server{Addr: "127.0.0.1:" + *taken, Handler: refuse, ReadHeaderTimeout: 10 * time.Second}
		go func() { log.Fatal(other.ListenAndServe()) }()
	}
	plain := &http.Server{Addr: ":18080", Handler: ask, ReadHeaderTimeout: 10 * time.Second}
	go func() { log.Fatal(plain.ListenAndServe()) }()
	server := &http.Server{
		Addr: ":18443", Handler: ask, ReadHeaderTimeout: 10 * time.Second,
		TLSConfig: &tls.Config{NextProtos: []string{"http/1.1"}, MinVersion: tls.VersionTLS12},
	}
	log.Fatal(server.ListenAndServeTLS(*certificate, *key))
}
