# Worked examples

Complete scenarios: what you're trying to do, what to type, what you'll see, how it works, and
what it looks like when it goes wrong. For just the commands, see [USAGE.md](USAGE.md).

The examples assume:

- `tunnel.example.com` is your main domain, and `tun.example.com` is your `HTTP_DOMAIN`.
- The agent is installed, and `UPTUNNEL_SERVER` and `UPTUNNEL_TOKEN` are set.
- The device's token allows the subdomain and port used. If it doesn't, you'll see
  `subdomain_forbidden` or `port_forbidden`; change the grant in the server's `tokens.json` and
  restart the server, or change it under **Tokens** in the [web UI](UI.md).

Agent IDs, times and IP addresses will differ on your machine.

## 1. Show a local website to someone

**Scenario.** Your app runs at `http://localhost:3000` on your laptop. A colleague in another
city wants to see it.

**On your laptop**

```bash
uptunnel http 3000 --subdomain demo
```

**What to expect.** The agent connects, prints the public address, and keeps running:

```text
10:31:24 INFO  connecting to wss://tunnel.example.com/control
10:31:24 INFO  connected as my-laptop (agent ag_a49b2300a741, window 256KiB)
10:31:25 INFO  demo       https://demo.tun.example.com  ->  127.0.0.1:3000
```

Your colleague opens `https://demo.tun.example.com` and sees your app, with a valid certificate.
Press Ctrl-C and the address stops working.

**How it works.**

1. Your laptop makes an outgoing connection to the server, so your router needs no changes.
2. The browser connects to the server, where nginx handles HTTPS.
3. The server reads the hostname, `demo`, and finds your laptop's tunnel.
4. The request travels down the connection your laptop already opened, and the agent passes it to
   `127.0.0.1:3000`. The reply goes back the same way.

**If it goes wrong.** A page saying "No device is serving demo.tun.example.com right now" means
the agent isn't running or its tunnel was refused. A plain nginx "502 Bad Gateway" page means the
agent is connected but your app isn't answering, and the agent prints:

```text
10:31:28 WARN  stream 4: 127.0.0.1:3000: connect ECONNREFUSED 127.0.0.1:3000
```

## 2. Share a Vite, webpack or Angular dev server

**Scenario.** Same as above, but your dev server on port 5173 answers "Invalid Host header",
"Blocked request" or a blank page.

**On your laptop**

```bash
uptunnel http 5173 --subdomain demo --rewrite-host
```

**What to expect.** The page loads normally at `https://demo.tun.example.com`.

**How it works.** Dev servers refuse hostnames they don't know. The flag changes only the `Host`
header, just before the request reaches your dev server:

| | `Host` your dev server receives |
|---|---|
| Without the flag | `demo.tun.example.com` |
| With the flag | `127.0.0.1:5173` |

**If it goes wrong.** If your app builds links or login redirects from the `Host` header, they
will now point at `127.0.0.1:5173`. In that case leave the flag off and add
`demo.tun.example.com` to the dev server's allowed hosts instead.

## 3. Receive webhooks on your laptop

**Scenario.** You're building a Stripe or GitHub integration on port 4000. The provider has to
reach your machine over public HTTPS.

**On your laptop**

```bash
uptunnel http 4000 --subdomain hooks
```

Register `https://hooks.tun.example.com/webhook` with the provider. Before relying on it, send
yourself a test:

**From anywhere**

```bash
curl -i https://hooks.tun.example.com/webhook -H 'content-type: application/json' -d '{"test":true}'
```

**What to expect.** Your app logs a `POST /webhook`, and `curl` shows whatever your app replied.

**How it works.** The body and headers arrive unchanged, so signature checks work. The address is
the same every time you start the agent, so you register it once.

**If it goes wrong.** Webhooks sent while the agent is stopped get a 502. Nothing is queued by the
tunnel; you depend on the provider retrying.

## 4. SSH into a Raspberry Pi at home

**Scenario.** The Pi is behind your home router. You want to log in from a café without port
forwarding.

**On the Pi**

```bash
uptunnel tcp 22 --remote-port 20022
```

**What to expect.**

```text
10:31:25 INFO  tcp-22     tunnel.example.com:20022  ->  127.0.0.1:22
```

**From anywhere**

```bash
ssh -p 20022 pi@tunnel.example.com
```

The first time, SSH asks you to confirm the Pi's key. Then you get the Pi's normal login.

**How it works.** The server opens port 20022 for this tunnel. Whatever connects to it is passed
to port 22 on the Pi. SSH encryption runs all the way from your laptop to the Pi, so the tunnel
server can't read the session.

**If it goes wrong.**

| You see | Meaning |
|---|---|
| The connection times out | The server's firewall or security group doesn't allow port 20022 |
| `Connection refused` | Nothing is listening on that port: the agent is stopped or the tunnel was refused |
| `Connection closed` straight away | The tunnel works, but SSH isn't running on the Pi |
| `REMOTE HOST IDENTIFICATION HAS CHANGED` | Port 20022 used to lead to a different device. If that's expected, run `ssh-keygen -R '[tunnel.example.com]:20022'` |

The port is open to the internet and will be probed. Use SSH keys and turn off password login. On
the Pi, every tunnelled login appears to come from `127.0.0.1`, so tools that ban by IP address,
such as fail2ban, can't tell attackers from you.

## 5. Give each SSH device its own hostname

**Scenario.** You have a Pi and an office PC, and want names you can remember.

**On the Pi**

```bash
uptunnel tcp 22 --remote-port 20022 --subdomain pi
```

**On the office PC**

```bash
uptunnel tcp 22 --remote-port 20023 --subdomain office
```

**What to expect.** Each agent prints its own hostname, for example:

```text
10:31:25 INFO  tcp-22     pi.tun.example.com:20022  ->  127.0.0.1:22
```

**From anywhere**

```bash
ssh -p 20022 pi@pi.tun.example.com
ssh -p 20023 me@office.tun.example.com
```

To stop typing ports, add this to `~/.ssh/config` and just run `ssh pi`:

```text
Host pi
    HostName pi.tun.example.com
    Port 20022
    User pi
    ServerAliveInterval 30
```

**How it works.** All the hostnames lead to the same server, and SSH never says which one you
typed. The port is what picks the device. So `office.tun.example.com:20022` reaches the Pi, not
the office PC.

**If it goes wrong.** Using the same port for both devices is refused:

```text
10:31:26 ERROR tcp-22: port 20022 is already in use (port_taken)
10:31:26 WARN  tcp-22: retrying in 1s
```

Pick another port. If you leave out `--remote-port`, the server picks a free one, but it may
change after a restart.

## 6. A website and SSH on one subdomain

**Scenario.** The Pi runs a dashboard on port 8080. You want the dashboard and SSH both at
`pi.tun.example.com`.

**On the Pi · up.yaml**

```yaml
server: wss://tunnel.example.com/control
token: the-secret-for-this-device
name: pi

tunnels:
  - name: dashboard
    kind: http
    subdomain: pi
    target: 8080
  - name: ssh
    kind: tcp
    subdomain: pi
    remote_port: 20022
    target: 22
```

**On the Pi**

```bash
uptunnel
```

**What to expect.**

```text
10:31:25 INFO  dashboard  https://pi.tun.example.com  ->  127.0.0.1:8080
10:31:25 INFO  ssh        pi.tun.example.com:20022  ->  127.0.0.1:22
```

**How it works.** The two don't clash because they arrive on different ports: the website on 443,
SSH on 20022. Both tunnels share one connection from the Pi.

**If it goes wrong.** Running two separate `uptunnel` commands on one device makes them disconnect
each other over and over:

```text
10:31:30 WARN  server closed the connection
10:31:30 INFO  reconnecting in 1s
```

The server treats the same token and name as one device reconnecting. Use one config file as
above, or give each command a different `--name`.

## 7. Share another PC on your LAN

**Scenario.** Your PC is `192.168.1.100`. A second PC, `192.168.1.99`, has a web server on port
8080 and SSH on port 22. You want both public, without installing anything on the second PC.

First check that your PC can reach it:

**On 192.168.1.100**

```bash
nc -zv 192.168.1.99 8080
nc -zv 192.168.1.99 22
```

Both should report success. Then create the config:

**On 192.168.1.100 · up.yaml**

```yaml
server: wss://tunnel.example.com/control
token: the-secret-for-this-device

tunnels:
  - name: peer-web
    kind: http
    subdomain: peer
    target: "192.168.1.99:8080"
  - name: peer-ssh
    kind: tcp
    subdomain: peer
    remote_port: 20024
    target: "192.168.1.99:22"
```

**On 192.168.1.100**

```bash
uptunnel
```

**What to expect.**

```text
10:31:25 INFO  peer-web   https://peer.tun.example.com  ->  192.168.1.99:8080
10:31:25 INFO  peer-ssh   peer.tun.example.com:20024  ->  192.168.1.99:22
```

`https://peer.tun.example.com` shows the second PC's website, and
`ssh -p 20024 user@peer.tun.example.com` logs in to the second PC.

**How it works.** The agent opens a normal LAN connection to whatever address you give as the
target. Your PC must stay on, because everything passes through it. The second PC sees each
visitor as `192.168.1.100`, so a "LAN only" rule there won't keep them out. Make sure the service
has its own login.

**If it goes wrong.** If `nc` fails, fix that first. Usually the service only listens on
`127.0.0.1`, or the second PC's firewall blocks your PC. If it worked yesterday, the second PC may
have a new IP address; give it a DHCP reservation in your router.

## 8. A LAN device that only speaks HTTPS

**Scenario.** Your NAS at `192.168.1.50` has its admin page only on `https://192.168.1.50`, port
443.

`uptunnel http` sends plain HTTP to the target, so it can't talk to an HTTPS port. Use `tcp`:

**On a PC in the same LAN**

```bash
uptunnel tcp 192.168.1.50:443 --remote-port 20043 --subdomain nas
```

**What to expect.** Open `https://nas.tun.example.com:20043`, including the port. The browser
warns about the certificate, because it sees the NAS's own certificate and not your server's.
Once you accept the warning, the admin page loads. `curl` reports the same thing:

```text
SSL certificate problem: self signed certificate
```

**How it works.** With `tcp` the encrypted bytes pass through untouched, so HTTPS runs from the
browser to the NAS.

**If it goes wrong.** If you used `uptunnel http` by mistake, you'll get a 502, or a message like
"The plain HTTP request was sent to HTTPS port". If the NAS also has a plain HTTP port, prefer
`uptunnel http` with that one: you get a valid certificate and no port in the address.

## 9. Reach your whole home network through SSH

**Scenario.** You want your router's admin page at `192.168.1.1` from outside, without making it
public.

Start the SSH tunnel from example 4 on the Pi. Then:

**From your laptop, anywhere**

```bash
ssh -N -p 20022 -L 8080:192.168.1.1:80 pi@tunnel.example.com
```

**What to expect.** After you log in, the command prints nothing and keeps running. That's normal.
Open `http://localhost:8080` and you see the router's page. Ctrl-C closes it.

**How it works.** SSH listens on port 8080 of your laptop and sends each connection to the Pi, and
the Pi connects to `192.168.1.1:80`. Only someone who can log in to the Pi can do this, which makes
it the safest choice for admin pages and databases.

**If it goes wrong.** `Address already in use` means something on your laptop already uses port
8080. Change the first number, for example `-L 8090:192.168.1.1:80`.

## 10. Send MQTT messages from outside

**Scenario.** A sensor on a mobile network has to publish to the Mosquitto broker on your Pi.

**On the Pi**

```bash
uptunnel tcp 1883 --remote-port 20083 --subdomain mqtt
```

**On the Pi, in a second terminal: watch for messages**

```bash
mosquitto_sub -h 127.0.0.1 -u sensor -P 'the-password' -t 'sensors/#' -v
```

**From anywhere**

```bash
mosquitto_pub -h mqtt.tun.example.com -p 20083 -u sensor -P 'the-password' -t sensors/temp -m 21.5
```

**What to expect.** The watching terminal prints:

```text
sensors/temp 21.5
```

**How it works.** The broker thinks the sensor is a local program. Devices use the public hostname
and port 20083 instead of 1883.

**If it goes wrong.** `Connection Refused: not authorised` comes from the broker, so the tunnel is
fine and the username or password is wrong. Always set a password: anyone can reach this port.
Plain MQTT isn't encrypted between the sensor and your server, so use the broker's TLS port if the
data or password matters.

## 11. Open a database for a short time

**Scenario.** A teammate needs to run one query on the Postgres database on your laptop.

**On your laptop**

```bash
uptunnel tcp 5432 --remote-port 20054 --subdomain db
```

**From your teammate's machine**

```bash
psql -h db.tun.example.com -p 20054 -U readonly mydb
```

**What to expect.** Postgres asks for the password and then shows the `mydb=>` prompt. Press
Ctrl-C on your laptop when they're done; the port closes and open sessions drop.

**How it works.** Postgres sees a connection from `127.0.0.1`. Check `pg_hba.conf` first: if local
connections are set to `trust`, **anyone on the internet gets in without a password**.

**If it goes wrong.** `server closed the connection unexpectedly` usually means Postgres isn't
running on your laptop. For anything longer than a quick look, use example 9 with
`-L 5432:127.0.0.1:5432` instead.

## 12. WebSockets and live updates

**Scenario.** Your chat app uses a WebSocket at `ws://localhost:3000/socket`.

**On your laptop**

```bash
uptunnel http 3000 --subdomain chat
```

**From anywhere**

```bash
npx wscat -c wss://chat.tun.example.com/socket
```

**What to expect.** `wscat` prints `Connected`, and messages flow both ways. Server-Sent Events and
streamed responses also arrive as they're sent, not all at the end.

**How it works.** After reading the hostname, the server passes the bytes straight through, so no
extra setup is needed.

**If it goes wrong.** Use `wss://`, not `ws://`: browsers block `ws://` from an HTTPS page. If the
page loads but the socket doesn't, check that your app isn't hard-coded to `localhost`.

## 13. Several devices that can't take each other's names

**Scenario.** A laptop and a Pi use the same server. If the Pi is hacked, it must not be able to
take over the laptop's addresses.

**On the server · tokens.json**

```json
{
  "tokens": [
    { "name": "laptop", "token": "FIRST_SECRET", "subdomains": ["mac", "mac-*"], "ports": [20000, 20019] },
    { "name": "pi", "token": "SECOND_SECRET", "subdomains": ["pi", "pi-*"], "ports": [20020, 20039] }
  ]
}
```

**On the server**

```bash
sudo systemctl restart uptunnel
```

**What to expect.** The Pi can use `pi`, `pi-dev` and ports 20020 to 20039. Anything else is refused.
For example, port 20005 gives:

```text
10:31:26 ERROR tcp-22: port 20005 is outside the allowed range 20020-20039 (port_forbidden)
```

**How it works.** The server checks each request against the token that made it. The agent doesn't
retry this error, because asking again won't change the answer.

**If it goes wrong.** Edits to `tokens.json` do nothing until you restart the server, or press **Review and load**
in the [web UI](UI.md). If two tokens
are both allowed the same name, the first to connect gets it and the other sees:

```text
10:31:26 ERROR tcp-22: pi is already served by raspberrypi (subdomain_taken)
10:31:26 WARN  tcp-22: retrying in 1s
```

It keeps retrying, less and less often, and takes over once the name is free.

## 14. Your internet drops, or the server restarts

**Scenario.** The Pi's Wi-Fi goes down for a few minutes. Do you need to do anything?

**What to expect.** No. The agent notices within about 40 seconds and keeps trying until it's back:

```text
10:31:30 WARN  server closed the connection
10:31:30 INFO  reconnecting in 1s
10:31:31 INFO  connecting to wss://tunnel.example.com/control
10:31:31 INFO  connected as pi (agent ag_a55009520e44, window 256KiB)
10:31:31 INFO  ssh        pi.tun.example.com:20022  ->  127.0.0.1:22
```

The first line varies with the cause; this one is from the server closing the connection. The
addresses stay the same if you set the subdomain and `--remote-port` yourself.

**How it works.** The agent checks the connection every 20 seconds and reconnects if there's no
answer. SSH sessions and downloads that were open are lost and must be started again; running your
work inside `tmux` on the Pi keeps it alive.

**If it goes wrong.** The agent recovers from a lost connection, but not from a reboot unless it's
installed as a service. See "Run it as a service" in [CLIENT-SETUP.md](CLIENT-SETUP.md).

## 15. See what's connected right now

**Scenario.** Something isn't working and you want to know whether the device is even online.

**On the server**

```bash
curl -s localhost:8082/status | jq '.tunnels[] | {public, target, agent, openConns}'
```

**What to expect.** One entry per live tunnel:

```json
{
  "public": "pi.tun.example.com:20022",
  "target": "127.0.0.1:22",
  "agent": "pi",
  "openConns": 1
}
```

If you have set `ADMIN_TOKEN`, add `-H "Authorization: Bearer $ADMIN_TOKEN"`. The
[web UI](UI.md) shows the same, plus devices that are offline.

**How it works.** The server lists only tunnels that are registered at this moment, and
`openConns` counts the connections open through each one.

**If it goes wrong.**

| You see | Look at |
|---|---|
| The tunnel isn't listed | The agent: is it running, and did it print an error? |
| It's listed, but you can't connect at all | DNS, or the server's firewall for that port |
| It's listed, but connections close straight away | The local service: is it running at `target`? |

## 16. Only let through requests that carry a secret header

**Scenario.** Your API runs on port 3000 of your laptop. Only your own scripts should reach it, and
anything else should be stopped before it gets to the API.

Make a secret first:

**On your laptop**

```bash
openssl rand -hex 24
```

**On your laptop · up.yaml**

```yaml
server: wss://tunnel.example.com/control
token: the-secret-for-this-device

tunnels:
  - name: api
    kind: http
    subdomain: api-dev
    target: 3000
    require_header: "x-tunnel-key: PASTE_THE_SECRET"
```

Keep the quotes; YAML needs them because of the colon. Then run `uptunnel`. For a quick test you can
skip the file, but the secret then shows in your shell history and process list:

**On your laptop**

```bash
uptunnel http 3000 --subdomain api-dev --require-header "x-tunnel-key: PASTE_THE_SECRET"
```

**What to expect.** The agent confirms the rule when the tunnel opens:

```text
10:40:25 INFO  api        https://api-dev.tun.example.com  ->  127.0.0.1:3000  (requires x-tunnel-key header)
```

**From anywhere**

```bash
curl -i https://api-dev.tun.example.com/
curl -i https://api-dev.tun.example.com/ -H "x-tunnel-key: PASTE_THE_SECRET"
```

The first gets `401 Unauthorized`, and the agent prints the line below. The second gets your API's
normal reply.

```text
10:40:27 WARN  stream 1: rejected, missing or wrong x-tunnel-key header
```

**How it works.**

1. The request arrives through the server as usual. The server and nginx don't know about the rule.
2. The agent on your laptop reads the request's headers before it opens any connection to your API.
3. If the header is there and the value matches exactly, the whole request goes through unchanged, so
   your API sees the header too. Upper and lower case matter in the value but not in the name: the
   agent shows names in lowercase, and `X-Tunnel-Key` works just as well.
4. If not, the agent answers 401 itself. Your API never sees the request.

This is a separate layer from anything you set up in nginx.

**If it goes wrong.**

| You see | Meaning |
|---|---|
| No `(requires ...)` in the agent's output | The rule isn't active and **the tunnel is open**. The agent is an older version, or the setting's name is misspelled |
| 401 although you send the header | The value differs, or something on the way removed the header |
| `the required header must look like "Name: value"` | The name, colon or value is missing |
| A YAML error such as `Nested mappings are not allowed` | The `require_header` value has no quotes around it |
| The agent refuses a name with an underscore | nginx drops such headers by default. Use dashes: `x-tunnel-key` |
| Calls from a web page on another address fail, but `curl` works | The browser first sends an `OPTIONS` check without your header, which gets a 401 |

**When not to use it.**

- **Websites people open in a browser.** Browsers can't add a custom header to a page visit or a
  WebSocket. Use a cookie instead: see example 17.
- **Webhooks**, unless the provider lets you add a header. Check the provider's signature in your app
  instead.
- **SSH, databases and other `tcp` tunnels.** They have no HTTP headers, so the agent refuses to start
  with this setting. A `tcp` tunnel to the same port would also bypass the check.

## 17. Only let through browsers that have a secret cookie

**Scenario.** You're sharing an unfinished website from your laptop. You and one colleague should be
able to open it in a browser, and nobody else.

**On your laptop · up.yaml**

```yaml
server: wss://tunnel.example.com/control
token: the-secret-for-this-device

tunnels:
  - name: preview
    kind: http
    subdomain: preview
    target: 3000
    require_cookie: "tunnel_key=PASTE_THE_SECRET"
```

Make the secret with `openssl rand -hex 24`, then run `uptunnel`.

**What to expect.**

```text
10:40:25 INFO  preview    https://preview.tun.example.com  ->  127.0.0.1:3000  (requires tunnel_key cookie)
```

Opening `https://preview.tun.example.com` now shows only the word "Unauthorized". Each person has to
add the cookie once per browser. On that "Unauthorized" page, open the developer tools (F12), go to
the Console, and run:

**In the browser console**

```js
document.cookie = "tunnel_key=PASTE_THE_SECRET; path=/; max-age=2592000; secure; samesite=lax"; location.reload()
```

The page reloads and the site appears. It keeps working in that browser for up to 30 days (`max-age`
is in seconds); Safari may drop it after 7. Chrome may ask you to type `allow pasting` first.

To test without a browser:

**From anywhere**

```bash
curl -i https://preview.tun.example.com/ -b "tunnel_key=PASTE_THE_SECRET"
```

**How it works.** The browser stores the cookie for `preview.tun.example.com` and sends it with every
request to that address, including images, scripts and WebSockets. The agent checks it on your laptop,
exactly as in example 16, and passes the request on unchanged.

**To let in both browsers and scripts**, set both on the same tunnel. A request needs only **one** of
them:

```yaml
    require_header: "x-tunnel-key: SECRET_FOR_SCRIPTS"
    require_cookie: "tunnel_key=SECRET_FOR_BROWSERS"
```

```text
10:40:25 INFO  preview    https://preview.tun.example.com  ->  127.0.0.1:3000  (requires x-tunnel-key header or tunnel_key cookie)
```

**If it goes wrong.**

| You see | Meaning |
|---|---|
| Still "Unauthorized" after adding the cookie | The value differs, or you ran the command on a different address. Check it under Application, Cookies in the developer tools |
| It worked, then stopped | The cookie expired or was cleared, or you changed the secret. Add it again |
| Works in one browser only | Each browser and private window keeps its own cookies |

**Good to know.** Everyone shares one secret, so to remove one person you change it for all. Scripts on
your own site can read the cookie. If you need real user accounts, put a login in the app itself.

## 18. Find out why a device keeps dropping

**Scenario.** `pi-garage` feels unreliable. You want to know whether the problem is its Wi-Fi, its
power, or the server. You need the [web UI](UI.md) for this example and the next seven.

**In the web UI**

1. Open **Devices** and look at the drops and availability of `pi-garage`.
2. Click its name, and read the timeline and the list of sessions.

**What to expect.** Each session shows when it started, how long it lasted and why it ended:

| Reason | What it usually means |
|---|---|
| The connection was lost | The network or power went away suddenly |
| It stopped answering | The device went silent, typically weak Wi-Fi or sleep mode |
| The agent was stopped | Someone, or its service manager, stopped the agent |
| The server restarted | Nothing wrong with the device |

Many short sessions ending in "The connection was lost" at random times point at the network. The same time
every day points at something scheduled, such as a router restart.

**How it works.** The server notes every connect and disconnect, even while the UI is off. Reconnects
after a server restart are counted separately, and time when the server was down doesn't lower
availability.

**If it goes wrong.** The history starts on the day you install this version, so a new installation
has little to show. If the device was renamed, its earlier history is under the old name.

## 19. Cut off a device, then let it back in

**Scenario.** `pi-garage` is sending far too much traffic. You want it off now, and back once you've
fixed it, without going to the garage.

**In the web UI**

1. Open **Devices** and press **Block** next to `pi-garage`.
2. When it's fixed, press **Unblock**.

**What to expect.** Its addresses stop working at once. The agent keeps running and says:

```text
10:31:46 WARN  disconnected: handshake failed: blocked this device is blocked on the server
10:31:46 INFO  reconnecting in 1s
```

After you unblock it, it comes back by itself at its next try, about a minute later at most.

**On a headless server**

```bash
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" localhost:8082/devices/block \
  -d '{"token":"raspberry-pi","name":"pi-garage"}'
```

**How it works.** The server refuses that token and device name together. The refusal has its own code,
`blocked`, which agents treat as temporary. The block is saved, so a server restart doesn't lift it.

**If it goes wrong.** If the device comes back under another name, someone changed its `--name`. A
block only covers the name. Revoke the token instead.

## 20. Take a site offline for a while

**Scenario.** `https://shop.tun.example.com` needs an hour of maintenance. SSH through the same device
must keep working.

**In the web UI**

1. Open **Tunnels** and press **Pause** next to `shop`.
2. Press **Resume** when you're done.

**What to expect.** Visitors get an error page with status 503:

```text
503 Service Unavailable
shop.tun.example.com is paused right now. Try again later.
```

The device stays online and its other tunnels carry on. Resume works at once.

**How it works.** The tunnel stays registered, so nobody else can take the name. The server cuts the
connections that are open and turns away new ones itself, without telling the agent.

**If it goes wrong.** A paused TCP tunnel can't show a message. Visitors only see the connection close.
A pause also survives restarts, so if a tunnel is mysteriously closed, look for the **Paused** label.

## 21. Add a new device

**Scenario.** You bought another Raspberry Pi. It should only be able to use `attic` and ports 20040 to
20049.

**In the web UI**

1. Open **Tokens** and press **Add token**.
2. Name it `pi-attic`, and enter the subdomain `attic` and the ports 20040 to 20049.
3. Copy the settings it shows. The secret is shown only this once.

**On the new Pi · up.yaml**

```yaml
server: wss://tunnel.example.com/control
token: THE_SECRET_YOU_COPIED
name: pi-attic
tunnels:
  - name: web
    kind: http
    subdomain: attic
    target: 8080
```

**On the new Pi**

```bash
uptunnel --config up.yaml
```

**What to expect.** The Pi appears under **Devices** within seconds. No server restart, and no other
device is disturbed.

**How it works.** The UI adds the token to `tokens.json` and the server uses it immediately.

**If it goes wrong.** If **Add token** is unavailable, `tokens.json` was edited by hand and is waiting
to be loaded. Press **Review and load** first. If you lost the secret, use **Replace secret**.

## 22. A token leaked

**Scenario.** You pushed `up.yaml` to a public repository. Anyone can now connect as your laptop.

**In the web UI**

1. Open **Tokens** and press **Replace secret** next to `laptop`.
2. Copy the new secret, put it in `up.yaml` on the laptop, and start the agent again.

**What to expect.** The old secret stops working at once, for you as well as for others. Every agent
using it stops with:

```text
10:32:02 ERROR authentication failed — unauthorized: token not recognised
```

**How it works.** The name, limits and history stay, and only the secret changes. The server
disconnects every device on that token. A wrong token can't fix itself, so agents exit instead of
retrying.

**If it goes wrong.** Every device sharing the token needs the new secret. Under PM2 or systemd an agent
is started again with the old secret and refused over and over, until you update it. Afterwards, check
**Activity** for refused tokens, and **Visitors** for anything you don't recognise.

## 23. Get a message when a device goes offline

**Scenario.** You want a Slack message when a device has been away for five minutes.

**In the web UI**

1. In Slack, create an incoming webhook and copy its address.
2. Open **Settings**, turn on **Send alerts**, and paste the address.
3. Replace the message body with the one below.
4. Press **Send test**, then **Save alerts**.

**Message body**

```json
{ "text": "{{device}} is {{event}}. {{reason}}. Offline for {{offlineFor}}." }
```

**What to expect.** The test arrives at once. After that you get one message when a device has been away
for five minutes, and one when it returns. Shorter drops stay silent.

**How it works.** The server fills in the placeholders and sends the request itself, so alerts also work
while the UI is off. A failed delivery is tried three more times.

**If it goes wrong.** **Send test** shows the status the other side returned, and later failures are
listed under **Activity**. If the whole server is down it can't send anything, so watch
`https://tunnel.example.com/healthz` from somewhere else too. Settings for Discord, ntfy and n8n are in
[UI.md](UI.md).

## 24. See who visited a tunnel

**Scenario.** You sent `https://demo.tun.example.com` to a client and wonder whether they opened it.

**In the web UI**

1. Open **Visitors**.
2. Choose the `demo` tunnel, or type part of an IP address, path or browser name.

**What to expect.** One line per request, newest first, with the time, IP address, path, browser,
duration and size. One page view is often dozens of lines, because every image and script is a request.

**How it works.** The server reads the first line of each request on its way through. Anything after `?`
in an address is left out, since it often contains secrets. The oldest entries are deleted when the log
is full.

**If it goes wrong.** If every visitor has the address `127.0.0.1`, nginx isn't passing on `X-Real-IP`;
compare your configuration with `deploy/nginx/uptunnel.conf`. An SSH session or WebSocket appears only
once it ends. If the list stays empty, check that the visitor log is on under **Settings**.

## 25. Keep a TCP port private to the server

**Scenario.** A device shares its database on port 20005. A program on the server, such as nginx, needs
it, but nobody on the internet should reach it. You don't want to touch the firewall.

**In the web UI**

1. Open **Tunnels** and find **Ports blocked from the internet**.
2. Type `20005` in the first row, add a note such as `database`, and press **Block**.

To block more at once, type `20005, 20007, 20010-20019`.

**What to expect.** The tunnel gets the label **Local only**. On the server the port still works.

**On the server**

```bash
nc -vz 127.0.0.1 20005
```

From any other computer the connection is reset. Outside connections that were open are cut at once.

To use it from your own computer, go through SSH and connect to `localhost:20005`.

**On your computer**

```bash
ssh -L 20005:127.0.0.1:20005 you@tunnel.example.com
```

**How it works.** The server looks at where each connection comes from, and passes on only those from
its own machine. The device isn't told and needs no change. The list is saved, so it survives restarts.

**If it goes wrong.** `nc -vz` from outside may still say the port is open, because the server accepts
the connection before refusing it. Try to exchange data instead: nothing gets through. If nginx
forwards a public address to the port, visitors still reach it that way. Protect that address in nginx.
To make the port public again, press **Remove**.
