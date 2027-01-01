# Security

The canonical detailed security model, threat boundaries, implemented controls, and known gaps are maintained in [docs/SECURITY.md](docs/SECURITY.md).

## Current testing boundary

This is a trusted-local, single-user testing build. The desktop viewer and CDP paths do not yet have a per-viewer authenticated gateway; Chromium currently starts with `--no-sandbox`; Docker containers share the host kernel; and browser/terminal outbound traffic is mediated by a default-deny per-desktop egress proxy with real-Docker CI coverage.

Keep all services loopback-only. Do not expose the dashboard, manager, noVNC viewer, or CDP port to a LAN or the public internet. Do not run hostile/untrusted code or use this as a multi-tenant service.

See [WINDOWS_TESTING_CHECKLIST.md](WINDOWS_TESTING_CHECKLIST.md) before beginning physical Windows 11 testing.
