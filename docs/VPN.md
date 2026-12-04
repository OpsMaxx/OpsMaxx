# VPN and reverse-proxy tunnels

OpsMaxx can carry your SSH sessions, SFTP browsing and database connections
over a VPN, and can publish a local port through an frp server. Three engines
are supported: **WireGuard**, **OpenVPN** and **frp**.

The design decision that shapes everything below: **the default mode needs no
administrator rights and changes nothing about your machine's networking.**

---

## The two modes, and why the default is the unusual one

Most VPN clients do one thing — create a network interface, take over your
routing table, and send some or all of your traffic through it. That needs root
or an administrator prompt, it rewrites DNS, and if the app is killed hard it
can leave your machine's networking in a state you have to fix by hand.

OpsMaxx's default for WireGuard is different:

| | Userspace (default) | System (opt-in) |
|---|---|---|
| Administrator rights | **none** | prompt on every connect |
| Network interface | none — the TCP/IP stack runs inside OpsMaxx | a real `utun`/`wg`/Wintun device |
| Your routing table | untouched | modified |
| Your DNS | untouched | replaced while connected, and the replacement is read back |
| What goes through it | only what you point at it | whatever the routes say — but **not** a full tunnel; see below |
| If OpsMaxx is killed | nothing to clean up | routes and DNS restored on next launch |
| Available for | WireGuard, everywhere | WireGuard on Linux and Windows. macOS is refused; OpenVPN is always system-mode |

**A DNS change that cannot be confirmed fails the connect.** In system mode the
new resolver is read back after it is applied, and a read that comes back
*wrong* aborts the connection and reverts every route and rule already applied —
a tunnel whose DNS still points at your old resolver is the leak nobody notices,
and calling it connected is what makes it one. A read that could not happen at
all is different: the change is kept and the connect proceeds, with a note
saying it went unconfirmed. Tearing a tunnel down over our own blindness would
be the worse bug.

In userspace mode the tunnel appears as **local listeners**: a SOCKS5 proxy on
`127.0.0.1`, and/or specific forwarded ports. Your browser and the rest of your
system carry on exactly as before. OpsMaxx's own SSH and database
connections can be pointed through the tunnel individually.

That is a deliberate trade. It means a userspace WireGuard profile with
`AllowedIPs = 0.0.0.0/0` does **not** send all your traffic through the VPN —
it only means the tunnel is willing to carry anything you hand it. The UI says
so on the profile rather than letting you assume otherwise.

Turn on system mode when you need routes on the far network that the whole
machine can see. Everything else — reaching one bastion, one database, one
internal service — is better served by the default.

### What system mode does not do yet

Three limits, stated plainly because each of them is a refusal you will meet
rather than a bug you will hit:

- **A full tunnel (`AllowedIPs = 0.0.0.0/0` or `::/0`) is refused in system
  mode.** Sending *everything* through the tunnel means the encrypted packets
  going to the VPN server also match the route that was just created, and the
  machine takes itself off the network. Doing it safely needs the peer's own
  endpoint pinned outside the tunnel — a firewall mark and a routing rule on
  Linux, a host route via the previous gateway elsewhere. That is route surgery
  on a live machine, and it has not been verified against a real kernel here, so
  OpsMaxx refuses it and says why rather than shipping something plausible.
  Split routes (`10.0.0.0/8`, `192.168.0.0/16`, and so on) work normally.
  **Userspace mode is unaffected** — `0.0.0.0/0` there is harmless, because
  nothing is routed system-wide in the first place.
- **macOS system mode is blocked.** Creating a system network interface needs a
  privileged helper, and no signed helper has been built — a separate artefact
  from the app bundle, which is itself signed with a Developer ID and notarized.
  Userspace WireGuard works fully on macOS and needs no permission at all.
- **A prefix another interface already routes is refused.** If the profile wants
  `10.0.0.0/8` and something on this machine already routes it, OpsMaxx names
  the interface and the gateway and stops, rather than adding a second route for
  the same destination. Two VPNs claiming one prefix is a coin toss decided by
  metric order, and the loser is whichever one you actually needed. This is the
  limit you are most likely to meet — a corporate VPN, a Docker bridge or a
  second profile is usually enough. Narrow the profile's `AllowedIPs`, or drop
  the other tunnel first. A v4-only tunnel that leaves IPv6 outside it is only
  **warned** about, not refused: running one is a legitimate thing to do.

Windows system mode used to be a further limit, and is not one any more:
`wintun.dll` now ships with OpsMaxx, so nothing has to be installed for it.
The DLL is proprietary — the one component in OpsMaxx that is not open
source — and [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md) says so
plainly along with what that does and does not permit.

None of the three affects the default. Userspace WireGuard runs on all three
platforms with no administrator rights and no driver.

---

## WireGuard

Runs on `opsmaxx-netd`, a small Go program shipped with OpsMaxx that
embeds the official `wireguard-go` implementation and a userspace TCP/IP stack.
It is MIT-licensed like the rest of OpsMaxx, and is built from source in
this repository (`sidecar/netd/`).

### Importing a profile

Paste or drop a standard `wg-quick` `.conf`. OpsMaxx parses it, does not
keep the file, and re-derives everything it runs from the parsed model.

**`PostUp`, `PreUp`, `PostDown` and `PreDown` are rejected.** Those are
`wg-quick` shell hooks — arbitrary commands that run as root. A config using
them expects those side effects, so silently dropping them and reporting
success would be a lie about what you are connected to. The import fails and
quotes the offending line.

### Making your own keypair

You do not need `wg` installed. The profile editor has a **Generate keypair**
button: it mints a Curve25519 private key, stores it in the vault like any
other credential, and shows you the matching **public key** with a copy button.

The public key is the half you hand out — it goes in the `[Peer]` section on
the server, or into your provider's dashboard. A private key you paste in
yourself also gets its public half derived and shown, so an imported profile
can tell you what to authorise without you running anything in a terminal.

The keys are the same ones `wg` would produce: same Curve25519 clamp, same
encoding, and the app's output is checked against `wg pubkey` in the test
suite. A key that looked right but was subtly wrong would be the worst kind of
bug here, so it is verified rather than assumed.

### Reading the status

The number that matters is the **handshake age**. WireGuard rekeys well inside
180 seconds whenever anything is flowing, so:

- handshake under 180s → **connected**
- process up but handshake older than 180s → **degraded** (amber)
- no handshake at all after 30s → **handshake timeout**

"Degraded" is the state most WireGuard UIs do not show, and it is the one worth
knowing about: the tunnel is up and is not passing traffic. Usually that means
the endpoint address is wrong, UDP is blocked, or you are behind a captive
portal you have not signed into yet.

### Known limits

- **WireGuard is UDP and cannot go through an HTTP proxy.** If your network
  forces one, WireGuard will not work there; use OpenVPN over TCP instead.
  OpsMaxx says this rather than timing out mysteriously.
- If a profile carries no IPv6 (`AllowedIPs` without `::/0`) and your machine
  has IPv6, IPv6 traffic bypasses the tunnel. OpsMaxx warns at import.

---

## OpenVPN

OpsMaxx drives OpenVPN over OpenVPN's own management interface — the same
mechanism the official GUI uses — as a separate process. It never links against
it.

**On macOS and Linux, OpenVPN comes with OpsMaxx.** There is nothing to
install. It is built from a pinned upstream tag by `scripts/build-openvpn.sh`,
statically linked against a pinned OpenSSL so it does not depend on anything on
your machine, and hash-verified before it is run — the same treatment the
WireGuard sidecar gets.

**On Windows you still install OpenVPN yourself**, and the reason is a driver
rather than a licence. OpenVPN needs a tun adapter, and neither adapter it
supports can be provided by copying a file into place: `tap-windows6` is a
kernel driver with its own installer, and Wintun — which OpsMaxx *does*
bundle, for WireGuard — is never loaded by `openvpn.exe`, which opens an
adapter that already exists rather than creating one. The official package
brings the driver, and it brings the Interactive Service, which is what removes
the permission prompt on every connect.

| Platform | What you need |
|---|---|
| macOS | nothing — included |
| Linux | nothing — included |
| Windows | the official OpenVPN MSI from [openvpn.net](https://openvpn.net/community-downloads/) (installs the Interactive Service too — see below) |

Where the binary comes from, in order: a path you set on the profile and
confirmed; then the copy OpsMaxx ships; then a fixed list of standard
install locations, and on POSIX also `PATH`. **It never searches `PATH` on
Windows**, where `PATH` and current-directory search is a well-known way to get
the wrong `openvpn.exe` run. OpsMaxx records the resolved path, version and
SHA-256 in the audit log the first time a binary is used and whenever it
changes — so switching between the bundled copy and your own is visible rather
than silent.

OpenVPN is GPL-2.0 and OpsMaxx is MIT. Running it as a separate process is
mere aggregation, so OpsMaxx's licence is unaffected; distributing the binary
does oblige this project to publish the matching source, and every release
carries it as an asset. [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md) has
the full reasoning.

### Administrator rights

OpenVPN has no userspace mode — it needs a TUN device, so it needs elevation.
Bundling it removed the install, not the prompt: OpsMaxx still asks on every
connect, exactly as before, and never stores the answer.

- **Windows**: OpsMaxx asks the OpenVPN Interactive Service first (it comes
  with the official MSI). When the service starts the tunnel, there is no UAC
  prompt. When the service is not running, or it refuses the request, you get
  one UAC prompt per connect. The service checks requests against its own
  rules, so having it installed does not guarantee it accepts. The profile's
  log says which route was taken, and when the service refused, it gives the
  service's own error code and reason.
- **macOS**: the standard macOS administrator dialog. OpsMaxx never sees,
  stores or transmits your password — macOS collects it.
- **Linux**: `pkexec`, falling back to `sudo`. OpsMaxx does not install a
  helper, does not use `setcap`, and does not create a service.

Dismissing the prompt is a normal outcome, not an error.

### `.ovpn` files are executable content — read this part

An OpenVPN configuration file can run programs. `up`, `down`, `route-up`,
`ipchange`, `tls-verify`, `client-connect`, `learn-address`,
`auth-user-pass-verify` and `plugin` all execute something, and the `up` script
runs *before any server is contacted* — so a malicious profile needs no server
at all, just for you to open it. This is a documented attack class, not a
hypothetical.

OpsMaxx therefore **never hands your file to OpenVPN**. It parses the file
into a typed model and generates a fresh configuration from that model. Three
outcomes per directive:

1. **Kept** — the connection settings, ciphers, remotes, certificates.
2. **Dropped, and listed for you** — things that are noise or mildly unsafe:
   `verb` above 4 (a log flood), `comp-lzo`/`compress` (compression under TLS in
   a VPN is a known plaintext-recovery weakness), anything unrecognised.
3. **Rejected — the whole import fails** — anything that runs a program, reads
   or writes an arbitrary file, or re-points the management interface. The
   offending line is quoted back to you.

A rejection is not OpsMaxx being fussy. A profile that uses `up` expects
those side effects; connecting without them would be a different thing than the
one you were given, and you would not know.

Certificates referenced by path are read **only** from the directory you
imported from — no absolute paths, no `..`, no symlinks leading out.

A clean local file is only half of it: a hostile *server* can push options too.
OpsMaxx always runs OpenVPN with `--script-security 0` and a set of
`--pull-filter reject` rules so a pushed `up` or `script-security` is refused at
the source.

### Split tunnelling

`redirect-gateway` is **off by default**, even when the profile asks for it.
Downloading a profile should not silently reroute your entire machine.
OpsMaxx adds `--route-nopull` and ignores a pushed `redirect-gateway` unless
you explicitly turn full-tunnel on for that profile.

### Signing in

A profile whose `.ovpn` uses `auth-user-pass` without inline credentials needs
a username and password. A profile with an encrypted private key needs its
passphrase. You can save both in the profile's dialog: **Username**,
**Password** and **Private key passphrase**. They go into the vault, never into
the profile itself. The import opens that dialog straight away for a profile
that needs them. Leave a field blank to keep what is saved; **Forget saved
sign-in** removes them when you press Save.

Anything not saved is asked for at connect time. Username and password come in
one prompt. A **Save to this profile** box stores what you typed, so the next
connect does not ask. A prompt left unanswered closes after two minutes, and
the connect stops.

The 60-second connect deadline starts when OpenVPN has actually started, not
when you press Connect, and it pauses while a prompt is open. Time spent on the
administrator prompt or typing a password therefore never counts against it.
If OpenVPN never starts, for example because an administrator prompt was left
unanswered, the attempt ends after five minutes.

### One-time codes

Profiles using a static challenge (`SC:` on the password request) prompt for the
code each time. The code is never stored and never pre-filled, and the prompt
does not offer to save it. With `--auth-nocache`, which OpsMaxx always sets, a
reconnect asks again. That is expected behaviour, not a failure. The prompt
waits two minutes for an answer, then closes and stops the connect.

---

## frp — publishing a local port

frp is the opposite direction from a VPN: instead of reaching in, it makes
something on your machine reachable **from** an frp server.

### You install frp yourself

**OpsMaxx does not include frp.** Antivirus software — Microsoft Defender among
it — flags the upstream `frpc` program as a hacktool, because a reverse proxy
is also what malware uses to reach out of a network. While OpsMaxx shipped it,
that verdict landed on OpsMaxx itself: installers and updates were quarantined.
The same verdict applies to **your own copy**: if your antivirus removes or
blocks `frpc` after you install it, that is why, and allowing that one file is
the fix.

OpsMaxx needs **frpc 0.62.0 or newer**. It writes frp's TOML configuration
(0.52.0 and later), and it passes your token to frpc through frp's
`{{ .Envs.X }}` templating — which, up to 0.61, HTML-escaped what it
substituted, so a token containing `+`, `&`, `<` or a quote silently became a
different token. An older frpc is refused with a message that names the version
it found.

| Platform | How to get frpc |
|---|---|
| macOS | `brew install frpc` (homebrew-core), or a download from [the frp releases page](https://github.com/fatedier/frp/releases) |
| Linux | a download from [the frp releases page](https://github.com/fatedier/frp/releases), copied to `/usr/local/bin` |
| Windows | `frpc.exe` from [the frp releases page](https://github.com/fatedier/frp/releases), then **Set the path** on the profile |

Where the binary comes from, in order: a path you set on the profile; then
`/usr/local/bin/frpc`, `/opt/homebrew/bin/frpc`, `/opt/local/bin/frpc`,
`/usr/bin/frpc` and `/run/current-system/sw/bin/frpc` (NixOS); then, on macOS
and Linux only, `PATH`. Anything found there is held to the same rules as a
system OpenVPN — no symlink out of `/usr`, `/opt`, `/nix` and the other
administrator-owned roots, no world-writable parent directory. **On Windows
nothing is searched at all**: frp has no installer there, every place it gets
unzipped to is writable by your user account, and a program found that way is
not one an administrator put there. The path you set on the profile is the
only way in. Snap's `/snap/bin/frpc` is not used automatically — it is a link
to `snap` itself — so point the profile at the binary inside
`/snap/<name>/current/` instead.

The path is specific to this computer, so it does not sync: another device
finds its own frpc.

### What frp is allowed to do

This inverts OpsMaxx's usual threat model, so it is gated accordingly:

- Every proxy has a confirmation whose label is literal: *"Make 127.0.0.1:5432
  reachable from frp.example.com."* You cannot start the profile until every
  proxy is ticked.
- Local address is forced to `127.0.0.1` unless you deliberately change it.
- TLS to the frp server is on by default.
- The `unix_domain_socket` and `static_file` plugins are **not offered**.
  Pointing `unix_domain_socket` at `/var/run/docker.sock` is root-equivalent
  remote code execution; `static_file` exposes a directory. Configs using them
  are rejected on import.
- **An AI agent can never start an frp profile.** See below.

Configuration is generated from the typed editor, not pasted. Importing an
existing `frpc.ini` or `.toml` runs it through the same allowlist and shows you
what was dropped.

frp exposes no client-side byte counters, so there is no rx/tx figure for an frp
profile. The per-proxy status table is the telemetry, and frp's own error text
(`port already used`, `proxy name already exists`) is shown verbatim because it
is already the actionable thing.

---

## Using a VPN for SSH and databases

A server or database connection can name a VPN profile. When you connect:

1. OpsMaxx starts the profile if it is not already up and waits for it. That is
   for a connection **you** opened. Background work never starts a profile that
   would raise a prompt (OpenVPN, or system-mode WireGuard). Background work
   here means the Monitor panel, the fleet check, HTTP service checks, and
   commands or queries run by an AI agent. Such work uses the tunnel if it is
   already up and otherwise fails with the VPN's name. It may still start a
   userspace WireGuard, Tailscale, ngrok or frp profile, because those start
   without asking anyone anything. The fleet view shows a server whose VPN is
   down as **not checked** and does not alert on it: nobody tried to reach the
   host.
2. In userspace mode it opens a short-lived local forward into the tunnel and
   dials that. In system mode the route already exists and it just dials.
3. If the VPN fails to come up, you see **the VPN's** error, not a downstream
   connection timeout. An unexplained `ETIMEDOUT` is the worst failure mode this
   kind of feature has.

Stopping a VPN that live sessions are riding asks first, naming the count. On
confirm, the sessions are closed before the transport, so nothing observes a
half-dead network. If the tunnel drops on its own, dependent sessions are closed
with an explicit reason — there is no silent fallback to an unprotected path.

### There is no kill switch

OpsMaxx tears down what it started when a tunnel drops. It does **not**
install firewall rules to block all other traffic, and it does not claim to.
A real fail-closed kill switch means OS-level firewall state that has to survive
the app being killed, and calling anything less by that name would be
misleading.

---

## Secrets

Keys, certificates, passwords and tokens live in the encrypted vault, as a `VPN
profile` entry. They travel with an encrypted backup exactly as an SSH key does.
Starting a profile while the vault is locked prompts you to unlock it — it never
falls back to an unencrypted copy, because there isn't one.

Nothing sensitive is passed on a command line, where any other process on the
machine can read it:

| Engine | How the secret reaches it |
|---|---|
| WireGuard | written to the sidecar's stdin; never touches disk |
| OpenVPN — password, OTP, key passphrase | the management channel |
| OpenVPN — config and certificates | the process's stdin on Linux, where `pkexec` and `sudo` fork the engine so a pipe reaches it. On macOS and Windows the administrator prompt starts the engine detached from OpsMaxx, so there is no pipe to inherit: the config goes into a `0600` file inside a `0700` directory, is deleted on stop, and any left by a crash are swept at the next launch |
| frp | the child process's environment (`/proc/<pid>/environ` is owner-only; a command line is world-readable) |

Engine output is scrubbed before it is stored, not before it is shown — the log
you can read has already had keys removed from it. One consequence: WireGuard
*public* keys are redacted too, because nothing in a log line distinguishes a
public key from a private one. OpsMaxx shows public keys from the profile
itself instead.

---

## AI agents and VPN control

The **VPN & reverse proxies** capability lets an agent start and stop VPN
profiles you have already defined. That changes which network your subsequent
SSH and database sessions traverse, so:

- On the predefined profiles, **Read only** refuses it, and **Ask first** and
  **Auto** ask before every start.
- On the **Custom** profile the access group decides: the capability is
  **denied** on Read Only and Commands, no writes, **ask** on Read & Write and
  Sudo Access, and **allow** on Full Access. Starting a VPN still asks at allow
  while that group's **Confirm risky actions** switch is on. Full Access ships
  with it off, so a Custom session on Full Access starts a VPN without asking;
  so does any session you put on the Bypass profile.
- **No access group lets an agent start an frp profile.** That refusal is
  hard-coded, not a policy setting, because an frp proxy makes one of your local
  ports reachable from a remote server. The only thing that reaches past it is a
  session you have put on the Bypass profile, on a workspace that is not Protected.
- There is no tool to create or edit a VPN profile. An agent can only run one
  you wrote.

See [AI-SECURITY.md](AI-SECURITY.md).

---

## Troubleshooting

| What you see | What it usually means |
|---|---|
| WireGuard connects but nothing works; handshake never happens | Wrong endpoint, UDP blocked, or a captive portal you have not signed into |
| Amber "degraded" after working fine | The tunnel stopped passing traffic — often a network change; it usually recovers |
| Large transfers stall, small ones work | MTU. Try 1280 |
| "The program that runs this tunnel could not be found" | For WireGuard, and OpenVPN on macOS and Linux: reinstall OpsMaxx — antivirus sometimes quarantines bundled binaries. For OpenVPN on Windows, and frp everywhere: install it yourself (see above). Details names any copy that was found and refused, such as an frpc older than 0.62.0 |
| "does not match its expected checksum" | The bundled binary was altered. Reinstall; do not override |
| OpenVPN asks for the code again after a reconnect | Expected. Codes are never cached |
| Windows asks for administrator rights on every OpenVPN connect | The OpenVPN Interactive Service is not running or refused the request. The profile's log says which, with the service's reason |
| A server behind OpenVPN shows "not checked" in the fleet view | Its VPN is down. Background checks do not start a VPN that would prompt; connect to the server or start the VPN |
| frp says "port already used" | Another proxy — possibly someone else's — already claims that remote port on that frp server |

The per-profile log drawer holds the engine's own output, already scrubbed of
secrets. It is the first place to look for anything not in this table.
