# ADR 0002: First desktop backend

- Status: Accepted
- Date: 2026-12-30

Use one Docker GUI container per agent for the first local POC. Each desktop has a named home volume, dedicated bridge network, browser profile under home, and loopback noVNC port. A narrow manager uses fixed Docker commands. Shared host kernel means trusted-local development only, not hardened hostile-code isolation.
