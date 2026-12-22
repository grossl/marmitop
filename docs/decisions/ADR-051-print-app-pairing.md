# ADR-051 — The print app pairs through the browser

**Status:** accepted · 2026-12-22 · extends ADR-038 (the agent and the print queue stay)

## Question

ADR-038 prints tickets with an agent on the counter computer. To set it up, a person needs a terminal, Bun, a checkout of this repository, and an API key copied into `.env`. It prints through CUPS, so it does not run on Windows, which most counters use. How does a restaurant connect its printer without help?

## Options

1. **The browser prints** (WebUSB, Web Serial, or Chrome with `--kiosk-printing`). Windows and macOS hold a USB printer with their own driver, so WebUSB often cannot open it. Few USB printers show a serial port. Kiosk printing needs a special shortcut, and tickets stop when the dashboard closes.
2. **An app with a device code.** The app shows a code, and the admin types it in the dashboard. An attacker can send a victim a link with the attacker's own code, and the approval gives the attacker a key.
3. **An app with a loopback redirect and PKCE.** The app opens the dashboard in the browser. The admin approves. The dashboard sends the browser to `http://127.0.0.1:<port>/callback` with a one-time code. Only a program on the same computer can receive it.

## Tradeoffs

Options 2 and 3 need one install. Option 3 ties the approval to the computer where the admin clicked. It cannot approve from a phone, which is acceptable: the admin is at the counter to connect the printer.

## Choice

Option 3.

* **The app.** `apps/print-agent` compiles to one Windows file, `Marmitop-Impressora.exe`. The first run copies it to `%LOCALAPPDATA%\Marmitop\Impressora`, adds it to the user's startup programs, adds a Start menu shortcut and an uninstall entry, and starts it. It needs no administrator rights. The target is `bun-windows-x64-baseline`, because old counter computers have no AVX2.
* **Its screen.** The app serves its screen on `127.0.0.1`, port 47813 to 47817. The restaurant picks the printer and the paper width there and prints a test. A random local token, kept in an `HttpOnly` cookie, protects the screen. Requests with another `Host` or `Origin` are refused.
* **Pairing.** The app makes a `state` and a PKCE verifier. It opens `<dashboard>/connect-printer?port&state&challenge&device`. The admin approves (FR-255). The server stores the SHA-256 of a one-time code with the challenge for 5 minutes, and the browser goes to the app. The app posts the code and the verifier to `POST /v1/print-agent/pair` and gets a key.
* **The key.** `api_keys.scope` is `full` or `print`. Pairing makes a `print` key. It reaches `/v1/print-jobs/*` only and gets `403` elsewhere, because the key sits in a file on a shared computer. The admin revokes it in Configurações.
* **The switch.** Pairing turns on `auto_print_orders`. The approval screen says so.
* **Windows printing.** The app calls the Windows print spooler (`winspool.drv`) with data type `RAW`, through `bun:ffi`. The printer needs an installed queue, with the maker's driver or "Generic / Text Only".
* **The old path.** With `MT_API_KEY` in the environment, the agent runs as in ADR-038.

## Consequences

* New FR-255 to FR-259. Migration 0041 adds `print_pairings`, `api_keys.scope`, and `mt.redeem_print_pairing`.
* The file is not code-signed. Windows SmartScreen warns on the first run until we buy a certificate.
* GitHub Releases hosts the file. `MT_PRINT_APP_URL` changes the download address.
* The app does not update itself. Running a newer file replaces the installed one.
* A macOS app needs notarization and is not part of this ADR. On macOS the app runs from a checkout.
