# Security Policy

- Always binds Chrome remote debugging strictly to `127.0.0.1` (`--remote-debugging-address=127.0.0.1`) and validates that `/json/version` returns a `ws://127.0.0.1:<port>/devtools/browser/...` target.
- Refuses to attach to the default Chrome `User Data` directory so personal browser cookies and profiles remain isolated.
- Report security issues via GitHub Security Advisories on this repository.
