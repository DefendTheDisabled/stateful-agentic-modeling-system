# CP-stm-097 Part B test fixtures

Used by `tests/embedding/setup/cp097b-fetch.test.ts` (T-FETCH-1..6).

- `localhost-cert.pem`, `localhost-key.pem` — a **test-only** self-signed certificate and its private key, for the
  local HTTPS fixture. The key protects nothing: nothing trusts this certificate except the test, which passes it
  explicitly through the downloader's `tls.ca` seam. Subject alternative names: `localhost`, `127.0.0.1`, and two
  `.test` names (`origin.test`, `redirect.test`) that no resolver can reach, so the proxy test can show a download
  succeeding only because a CONNECT proxy tunnelled it.
- `download-child.ts` — runs one download in a separate Bun process whose environment carries `HTTPS_PROXY` /
  `NO_PROXY`, and prints the outcome, error text and stack as JSON for the credential search.

Regenerate the certificate (valid 100 years, so it never needs maintenance) with:

```
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 36500 \
  -keyout localhost-key.pem -out localhost-cert.pem -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,DNS:origin.test,DNS:redirect.test,IP:127.0.0.1"
```
