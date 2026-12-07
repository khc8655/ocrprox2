package admin

import (
	"net"
	"net/url"
	"strconv"
	"strings"
	"unicode"
)

const accessOriginHeader = "X-LLMProxy-Access-Origin"

// SetAccessURL sets the deployment override before the server starts.
func (s *Server) SetAccessURL(raw string) {
	s.configuredAccessURL = normalizeAccessURL(raw)
}

// AccessURL returns the configured or last observed Full inference base URL.
func (s *Server) AccessURL() string {
	if s.configuredAccessURL != "" {
		return s.configuredAccessURL
	}
	if address := s.observedAccessURL.Load(); address != nil {
		return *address
	}
	return ""
}

func (s *Server) observeAccessOrigin(raw string) {
	if raw == "" || s.configuredAccessURL != "" {
		return
	}
	address := normalizeAccessURL(raw)
	if address == "" {
		return
	}
	u, _ := url.Parse(address)
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return
	}
	if ip := net.ParseIP(host); ip != nil && (ip.IsLoopback() || ip.IsUnspecified()) {
		return
	}
	if previous := s.observedAccessURL.Load(); previous == nil || *previous != address {
		s.observedAccessURL.Store(&address)
	}
}

func normalizeAccessURL(raw string) string {
	if len(raw) > 512 || strings.ContainsAny(raw, "?#\\%") || strings.ContainsFunc(raw, unicode.IsSpace) {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.User != nil {
		return ""
	}
	if port := u.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 {
			return ""
		}
	}
	switch u.Path {
	case "", "/", "/v1", "/v1/":
		u.Path = "/v1"
		return u.String()
	default:
		return ""
	}
}
