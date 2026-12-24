# Recipes

Practical things to do once the server and an agent are running.

Every command here works with either agent — the Python one in `client/` and the Node one in
`client-node/` take the same flags and the same config file. See
[CLIENT-SETUP.md](CLIENT-SETUP.md) for installing them.

For step-by-step scenarios with expected output, see [EXAMPLES.md](EXAMPLES.md).

---

## Share a local web app

```bash
uptunnel http 3000 --subdomain demo
# -> https://demo.tun.example.com
```

For a framework dev server, add `--rewrite-host`. Vite, webpack-dev-server, Angular and
Rails all reject requests whose `Host` they don't recognise, and would otherwise answer
"Invalid Host header" or a blank page:

```bash
uptunnel http 5173 --subdomain demo --rewrite-host
```

The flag makes the agent rewrite `Host:` to `127.0.0.1:5173` on the way to the local server.
The visitor's browser is unaffected.

## Require a secret header or cookie

Only let through requests that carry a header you choose. The agent checks it on your device and
answers everything else with a 401, so those requests never reach your service:

```bash
uptunnel http 3000 --subdomain api-dev --require-header "x-tunnel-key: my-secret"
curl https://api-dev.tun.example.com/ -H "x-tunnel-key: my-secret"
```

In a config file, set `require_header: "x-tunnel-key: my-secret"` on the tunnel. It works for `http`
tunnels only, and suits scripts and APIs.

Browsers can't add a header to a page visit, but they do send cookies:

```bash
uptunnel http 3000 --subdomain preview --require-cookie "tunnel_key=my-secret"
```

In a config file, that's `require_cookie: "tunnel_key=my-secret"`. If a tunnel has both, a request
needs only one of them. Names match in any case; the secret must match exactly. See examples 16 and 17
in [EXAMPLES.md](EXAMPLES.md), including how to add the cookie to a browser.

## Receive a webhook

Stripe, GitHub and Twilio need a public HTTPS URL that they can reach:

```bash
uptunnel http 4000 --subdomain hooks
# register https://hooks.tun.example.com/webhook with the provider
```

Since subdomains are stable, the URL survives restarts — unlike a free ngrok URL, so you
register it once.

## SSH into a machine behind NAT

On the device:

```bash
uptunnel tcp 22 --remote-port 20022
```

Or give it a hostname of its own by adding `--subdomain`:

```bash
uptunnel tcp 22 --remote-port 20022 --subdomain pi
# -> pi.tun.example.com:20022
```

From anywhere, use whichever hostname the agent printed. The examples below use the main
domain; with a subdomain, swap in `pi.tun.example.com`:

```bash
ssh -p 20022 pi@tunnel.example.com
ssh -p 20022 pi@pi.tun.example.com      # with --subdomain pi
scp -P 20022 bigfile.tar pi@tunnel.example.com:~/
sftp -P 20022 pi@tunnel.example.com
```

`~/.ssh/config` makes it disappear into normal usage:

```
Host mypi
    HostName tunnel.example.com
    Port 20022
    User pi
    ServerAliveInterval 30
```

…then `ssh mypi`, `scp file mypi:~/`, `rsync -av dir/ mypi:~/dir/`, and VS Code Remote-SSH
all work.

`ServerAliveInterval 30` is worth setting: it keeps an idle session alive through NAT
timeouts on the path.

Verified working over the tunnel: remote commands, `scp` (20 MB byte-identical), `sftp`, PTY
allocation, and nested `ssh -L` forwarding.

### What the subdomain does for TCP

- **You still need the port.** SSH and other raw TCP protocols never tell the server which
  hostname was dialled, so the port alone picks the tunnel. Two devices can't both use
  `20022`, even on different subdomains.
- **It isn't access control.** `tunnel.example.com:20022` reaches the same tunnel.
- **It can be shared with a website.** `pi` can serve `https://pi.tun.example.com` and SSH on
  `pi.tun.example.com:20022` at once, as long as both tunnels use the same token.
- **It follows the token's `subdomains` grant**, the same as an HTTP tunnel.

To run both from one device, put them in one config file. Two separate agents on the same
device need different `--name` values, or each will disconnect the other.

### Other TCP services

`--subdomain` works for anything opened with `uptunnel tcp`, such as MQTT, Postgres or Redis,
not just SSH. They can all share one subdomain, each on its own port.

- **TLS services need a matching certificate.** The tunnel doesn't add or remove TLS on TCP.
  If the client verifies hostnames, the service's own certificate must cover
  `pi.tun.example.com`.
- **UDP isn't supported**, so WireGuard, DNS over UDP and most game servers won't work.

## Reach a whole LAN through one SSH tunnel

Expose only SSH, then forward from there. One public port, and everything inside is
protected by your SSH key:

```bash
# on the device
uptunnel tcp 22 --remote-port 20022
```

```bash
# from your laptop: the Pi's router admin page appears on localhost:8080
ssh -p 20022 -L 8080:192.168.1.1:80 pi@tunnel.example.com
```

Or a SOCKS proxy for the whole remote network:

```bash
ssh -p 20022 -D 1080 pi@tunnel.example.com
# then point a browser at SOCKS5 127.0.0.1:1080
```

## MQTT for IoT devices

```bash
uptunnel tcp 1883 --remote-port 20083
mosquitto_pub -h tunnel.example.com -p 20083 -t sensors/temp -m 21.5
```

The broker stays on your Pi; only the port is public. Turn on broker authentication — this
port is reachable by anyone.

## A database, temporarily

```bash
uptunnel tcp 5432 --remote-port 20054
psql -h tunnel.example.com -p 20054 -U postgres mydb
```

Use this for a short debugging session, not permanently. A public Postgres port is a
credential-stuffing target; prefer the SSH-forwarding recipe above.

## Several services at once

One WebSocket carries all of them:

```yaml
server: wss://tunnel.example.com/control
token: the-secret-for-this-device
tunnels:
  - { name: api,  kind: http, subdomain: api-dev, target: 8000 }
  - { name: web,  kind: http, subdomain: web-dev, target: 3000, rewrite_host: true }
  - { name: ssh,  kind: tcp,  subdomain: web-dev, remote_port: 20022, target: 22 }
  - { name: mqtt, kind: tcp,  remote_port: 20083, target: 1883 }
```

```bash
uptunnel
```

## WebSockets and streaming

No configuration needed. The server pipes raw bytes after reading the `Host` header, so
WebSocket upgrades, Server-Sent Events, long-polling and chunked responses pass through
untouched:

```js
new WebSocket("wss://demo.tun.example.com/socket");   // just works
```

Verified: 512 KiB WebSocket frames round-trip intact, and SSE events arrive as the server
emits them rather than buffered to the end.

## Expose another machine on your LAN

The agent doesn't have to run on the machine being exposed:

```bash
uptunnel http 192.168.1.50:80  --subdomain nas
uptunnel tcp  192.168.1.10:22  --remote-port 20023
```

Useful for a printer, a NAS, or an appliance you can't install anything on. To run several at
once, use a config file:

```yaml
tunnels:
  - { name: nas-web, kind: http, subdomain: nas, target: "192.168.1.50:80" }
  - { name: nas-ssh, kind: tcp,  subdomain: nas, remote_port: 20024, target: "192.168.1.50:22" }
```

- **The agent's machine must be able to reach it.** The service has to listen on its LAN
  address, not just `127.0.0.1`, and its firewall must allow the agent's machine. Test from
  there with `nc -zv 192.168.1.50 80`.
- **HTTPS targets need `tcp`.** `uptunnel http` sends plain HTTP to the target, so an HTTPS
  port such as 443 fails. Use the device's plain HTTP port if it has one. Otherwise:

  ```bash
  uptunnel tcp 192.168.1.50:443 --remote-port 20043 --subdomain nas
  # -> https://nas.tun.example.com:20043
  ```

  The browser then sees the device's own certificate, and warns unless it covers that hostname.
- **If the web server rejects the hostname**, add `--rewrite-host`.
- **"LAN only" rules won't keep visitors out.** The device sees every connection as coming from
  the agent's machine, so make sure the service has its own login.
- **Give the device a fixed IP** or a DHCP reservation, so the target doesn't change.

---

## Checking on things

On the server:

```bash
curl -s localhost:8082/status | jq
curl -s localhost:8082/status | jq '.tunnels[] | {public, target, openConns, totalConns}'
sudo journalctl -u uptunnel -f
```

```json
{
  "agents": [
    { "name": "macbook", "remoteAddr": "1.2.3.4", "connectedSec": 3610,
      "openStreams": 2, "tunnels": 2 }
  ],
  "tunnels": [
    { "public": "https://mac.tun.example.com", "target": "127.0.0.1:3000",
      "openConns": 1, "totalConns": 214, "bytesFromAgent": 65134851 }
  ]
}
```

Once `ADMIN_TOKEN` is set, add `-H "Authorization: Bearer $ADMIN_TOKEN"` to the `curl` commands.

For history, visitors, alerts and controls in a browser, see the [web UI](UI.md).

On the client, `-v` shows per-stream activity and `-vv` adds raw WebSocket frames.

---

## Things to keep in mind

**A tunnel is a hole through your NAT.** Anyone who guesses the subdomain reaches the
service. Don't tunnel an unauthenticated admin panel and treat the URL as a secret — put
real auth on the service, or keep it behind key-based SSH.

**One `Host` label only.** `a.b.tun.example.com` won't route, and a Let's Encrypt wildcard
wouldn't cover it either.

**No rate limiting yet.** A busy tunnel can saturate the box.

**Subdomains are first-come.** A second agent claiming a live subdomain is rejected with
`subdomain_taken`, except that TCP tunnels may share one with other tunnels on the same
token. Per-token `subdomains` grants in `tokens.json` prevent devices from competing at all.
