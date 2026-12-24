# Web UI

An optional web page for watching and controlling your tunnel server: which devices are online,
how much traffic they carry, who visits, and buttons to reconnect, block, pause and manage tokens.

![The overview page](images/ui-overview.jpg)

The UI is a separate program in the `ui/` folder. The server records everything and enforces every
block by itself, so:

- the server runs fine without the UI ("headless"), and nothing is missed while the UI is off;
- stopping or crashing the UI never affects a tunnel;
- your agents need no update.

```text
browser ──https──> nginx ──> uptunnel UI (127.0.0.1:8083) ──> tunnel server admin API (127.0.0.1:8082)
```

## Set it up

### What needs an administrator, and what doesn't

Installing, building, starting, updating and using the server and the UI all work as a normal user,
on Linux, macOS and Windows. Every port is above 1024 and every file stays in the project folder.
Only these steps around it need `sudo` or an administrator, once each:

| Step | Needed for | Without it |
|---|---|---|
| nginx and a certificate | Opening the UI at a public `https://` address | Open it at `http://localhost:8083`, or through SSH |
| `pm2 startup` | Starting by itself when the machine boots | Run `pm2 resurrect` after you log in |
| Firewall rules | Reaching the server from other machines | Local use still works |

### 1. Choose two passwords

In `server/.env`, set a long random `ADMIN_TOKEN`. The UI uses it to talk to the server, and you
never type it:

```bash
node -p "crypto.randomBytes(24).toString('hex')"
```

Then create the UI's own settings:

```bash
cd ~/up-tunnel/ui
cp .env.example .env
chmod 600 .env        # not on Windows
```

Fill in `ui/.env`:

```ini
UI_PASSWORD=something-long-only-you-know
ADMIN_TOKEN=the-same-value-as-in-server/.env
UI_ORIGIN=https://tunnel-ui.example.com,http://localhost:8083
```

`UI_ORIGIN` lists every address you open the UI at, exactly as the browser shows it. Logins and
actions from any other address are refused.

> Once `ADMIN_TOKEN` is set, `/status` needs it too:
> `curl -H "Authorization: Bearer $ADMIN_TOKEN" localhost:8082/status`

### 2. Start it

PM2 can be installed for your user only:

```bash
npm install -g pm2
```

If that says `EACCES`, npm is set to a system folder. Point it at your home folder and try again:

```bash
npm config set prefix ~/.local
export PATH="$HOME/.local/bin:$PATH"     # add this line to ~/.profile too
npm install -g pm2
```

Then, from `server/`, pick one:

| You want | Command |
|---|---|
| Server only, headless | `npm run start:prod` |
| Server and UI | `npm run start:prod:ui` |
| UI only, server untouched | `cd ../ui && npm run start:prod` |
| Both, for local development | `npm run dev:ui` (run `npm install` in both folders first) |

If systemd runs your server, use the UI-only command; the second one would start another server beside it.

Each command installs, builds and starts, so run the same one again after a `git pull`. Starting or
updating the server drops all tunnels for a few seconds; the UI-only command doesn't.

```bash
pm2 save               # remember what is running
pm2 stop uptunnel-ui   # go back to headless at any time
```

Now open `http://localhost:8083`. If the server is another machine, forward the port first and open
the same address:

```bash
ssh -L 8083:127.0.0.1:8083 you@tunnel.example.com
```

That's a complete, private setup. The next step is only for a public address.

### 3. Give it a public address

**DNS.** Add an A record for `tunnel-ui.example.com` pointing at the server. Skip this if a wildcard
record already covers it.

**Certificate.** It must cover the name. `*.tun.example.com` does **not** cover
`tunnel-ui.example.com`. Run the certbot command from [SERVER-SETUP.md](SERVER-SETUP.md) again with
the new name added:

```bash
sudo certbot certonly --expand --manual --preferred-challenges dns \
  -d tun.example.com -d '*.tun.example.com' -d tunnel.example.com -d tunnel-ui.example.com
```

**nginx.** Replace both names with yours:

```bash
cd ~/up-tunnel
sed 's/example\.com/YOURDOMAIN.com/g' deploy/nginx/uptunnel-ui.conf \
  | sudo tee /etc/nginx/sites-available/uptunnel-ui >/dev/null
sudo ln -sf /etc/nginx/sites-available/uptunnel-ui /etc/nginx/sites-enabled/uptunnel-ui
sudo nginx -t && sudo systemctl reload nginx
```

> **Shortcut.** A name under your tunnel domain, such as `ui.tun.example.com`, is already covered by
> the wildcard record and certificate, so only the nginx step is left. Add
> `RESERVED_SUBDOMAINS=ui` to `server/.env` so no device can claim the name. `tunnel-ui` is always
> reserved.

Check it:

```bash
curl -s https://tunnel-ui.example.com/healthz     # -> ok
```

## Look around

![The devices page](images/ui-devices.jpg)

| Page | What it shows | What you can do |
|---|---|---|
| Overview | Devices online, tunnels, connections, live and past traffic, recent activity, and how busy the server machine is | |
| Devices | Every device ever seen: status, availability, latency, addresses, connects and drops | Reconnect, block, unblock |
| One device | Its tunnels, traffic, online and offline timeline, and why each session ended | The same |
| Tunnels | Each public address, where it leads, and its traffic. Which TCP ports are blocked from the internet | Pause, resume, block or allow public access to a port |
| Visitors | Time, IP, request, browser, duration and size | Search, clear |
| Activity | Connects, drops, refused tokens, alerts, and every action taken here | Filter |
| Tokens | Each token, its limits and the devices using it | Add, limit, replace, revoke, load a hand edit |
| Settings | Alerts, visitor log, storage and appearance | Change them |

Press Ctrl+K (⌘K on a Mac) to jump to any device, tunnel or page. Numbers refresh every two seconds
while the page is visible. On a chart, hover or use the arrow keys to read values, or switch to the
table.

![A device's page](images/ui-device.jpg)

### Themes

The palette button at the top right offers Aurora, Ocean, Sunset, Forest, Rose and Mono, each in
light, dark or automatic mode. Your browser remembers the choice.

![The theme menu, in the Sunset theme](images/ui-theme.jpg)

To add your own theme, copy a block in `ui/public/themes.css`, rename it, and add its name to the
list in `ui/public/theme.js`. White text sits on `--b1`, `--b2` and `--b3`, so keep those dark.

## Controls: what happens when you press each button

| Button | On the server | What the agent does | Undo |
|---|---|---|---|
| Reconnect | Drops the session | Comes back by itself, usually within seconds | Not needed |
| Block | Drops the device and refuses its token + name, even after a restart | Keeps running and retrying, at most about once a minute | Unblock. It returns at its next try |
| Pause | Cuts live connections. Visitors get a 503 page, or a closed connection for TCP | Nothing. It doesn't know | Resume, effective at once |
| Block (a port) | Refuses outside connections to a TCP port, and cuts the ones that are open | Nothing. It doesn't know | Remove the port, effective at once |
| Edit limits | Drops every device on the token once | Reconnects under the new limits | Edit again |
| Replace secret | Drops every device on the token | **Exits.** It needs the new secret and a restart | Not possible. Replace again |
| Revoke | Removes the token and drops its devices | **Exits** | Add a new token |

- **Block is by name.** Someone who has the token can rename the device and connect again. To lock a
  device out for good, revoke or replace its token.
- An agent that PM2 or systemd restarts after it exits keeps trying and being refused. Stop it there.
- The UI can't start an agent that isn't running, and can't show or change `require_header` and
  `require_cookie`. Those exist only on the device.

### Block a TCP port from the internet

**Tunnels** has a table called **Ports blocked from the internet**. No restart and no firewall change is
needed, and the table survives restarts.

| To | Do this |
|---|---|
| Block one port | Type `20005` in the first row and press **Block** or Enter |
| Block several | Separate them with commas: `20005, 20007, 20010-20019`. Each becomes its own row |
| Block a range | `20010-20019` |
| Block a tunnel that is open now | Press its port next to **Public now**, then **Block** |
| Change a row | Press **Edit**, change the ports or the note, then **Save** or Enter. Escape cancels |
| Make ports public again | **Remove** on a row, or tick several and press **Remove selected** |

While you type, the row says what will happen, for example which tunnels lose outside access or which
ports become public again. Entries that overlap are joined into one.

![The list of ports blocked from the internet](images/ui-ports.jpg)

| Connection to a blocked port | Result |
|---|---|
| From another machine | Refused: "connection reset" |
| From a program on the server, such as nginx or `curl localhost:20005` | Works |
| Through `ssh -L 20005:127.0.0.1:20005 you@tunnel.example.com` | Works, because SSH connects from the server |

- **It belongs to the port, not the device.** You can add a port before any tunnel uses it.
- **Whatever nginx forwards to a blocked port is still public.** Protect that in nginx.
- **Websites aren't covered.** `http` tunnels have no port of their own. Use `require_header` or
  `require_cookie` on the device for those.
- Only ports from `TCP_PORT_MIN` to `TCP_PORT_MAX` can be added. The server has no say over others,
  such as 22.
- A port scan still sees the port as open, because the server accepts the connection before it can see
  where it came from. To hide it completely, close it in the firewall too.
- If the server runs in Docker, connections from the host can look like outside ones and be refused.

## Tokens

`tokens.json` is the only place tokens are kept. The UI edits that same file, so there is no second
copy to get out of step. Comments (`_comment`) and fields the server doesn't know are kept.

**Add a token.** Press **Add token**, name it, and optionally limit its subdomains, ports and number of
tunnels. The secret is shown **once**, with an example `up.yaml` to paste on the device.

**Edit the file by hand.** The UI notices, lists what changed, and waits. Nothing happens until you
press **Review and load**. Until then you can't change tokens in the UI, so your edit can't be
overwritten. If the file has a mistake, the UI shows it and the old tokens stay in force.

![A hand edit waiting to be loaded](images/ui-tokens.jpg)

- On a headless server, a restart loads the file, as before. So does `curl`; see the reference below.
- Renaming a token in the file counts as new devices: their history starts again, and blocks on the
  old name no longer apply.
- Tokens from `AUTH_TOKENS` are shown but can't be edited. Set `TOKENS_FILE` to manage tokens here.
- The last token can't be revoked, because that would lock out every device.

## Alerts

Under **Settings**, turn on **Send alerts** to get one message when a device has been away too long and
one when it returns.

| Setting | Meaning |
|---|---|
| Alert after | Minutes offline before the message. Starts at 5 |
| Request method | `POST`, `PUT`, `PATCH` or `GET`. `GET` sends no body |
| Webhook address | Any `http://` or `https://` address. Placeholders work here too |
| Headers | For example `Authorization`. Values are hidden once saved |
| Message body | JSON unless you set another `Content-Type` header |

| Placeholder | Example |
|---|---|
| `{{event}}` | `offline` or `online` (`test` for a test message) |
| `{{device}}` | `pi-garage` |
| `{{token}}` | `raspberry-pi` |
| `{{lastSeen}}` | `2026-01-01T12:00:00.000Z` |
| `{{offlineFor}}` | `6 minutes` |
| `{{reason}}` | `connection lost`, `heartbeat lost`, `agent stopped` |

Press **Send test** first. It uses what is on the page, before you save.

**Slack.** Create an incoming webhook and use its address:

```json
{ "text": "{{device}} is {{event}}. {{reason}}. Offline for {{offlineFor}}." }
```

**Discord.** Use the webhook address from the channel's settings:

```json
{ "content": "**{{device}}** is {{event}}. {{reason}}. Offline for {{offlineFor}}." }
```

**ntfy.** The address is `https://ntfy.sh/`:

```json
{ "topic": "your-secret-topic", "title": "{{device}} is {{event}}", "message": "{{reason}}, offline for {{offlineFor}}" }
```

**n8n or your own service.** Keep the **General** body and read the fields:

```json
{ "event": "{{event}}", "device": "{{device}}", "token": "{{token}}", "lastSeen": "{{lastSeen}}" }
```

- A failed delivery is retried three times, after 5 seconds, 30 seconds and 2 minutes. The result is
  listed under **Activity**.
- After a server restart, devices get the full delay again before an alert.
- Blocked devices, revoked tokens, and devices that were already away when you turned alerts on don't
  alert. A device you stop yourself does.
- If the whole server goes down, it can't tell you. Use an outside uptime check on
  `https://tunnel.example.com/healthz` for that.

## Your data

Everything is stored as JSON files in `STATE_DIR` (default `server/state/`).

| Files | Contents | Kept |
|---|---|---|
| `visitors-*.json` | IP, method, path, browser, times, sizes | Newest, up to two thirds of the space |
| `traffic-*.json` | Bytes and connections per device and tunnel | 24 hours in 5-minute steps, 30 days by the hour, up to a quarter |
| `devices.json`, `uptime.json` | Devices, past sessions, latest 1,000 events | Up to a twelfth |
| `policy.json`, `settings.json` | Blocks, pauses, ports blocked from the internet, alert settings | Always |

- **Size.** `STATE_MAX_MB` (default 12) caps the total, and the oldest records go first. At 12 MB,
  that's roughly 30,000 visitor entries. One page view is often dozens of requests, so a busy site
  fills it quickly.
- **Saving.** Blocks, pauses, tokens and settings are saved at once. History is saved every 30 seconds
  and on a normal stop, so a crash can lose the last half minute.
- **Not included in the limit:** `health.log`, which has its own, and PM2's logs, which grow without one.
  Cap those with `pm2 install pm2-logrotate`.
- **Backup.** Copy the `state` folder and `tokens.json`. Both are private: keep copies out of git.
- **Start again.** Stop the server, delete the `state` folder, start it. Devices reappear as they
  connect. This also removes blocks, pauses and alert settings, and
  **makes blocked ports public again**.

### Visitor privacy

The visitor log holds personal data: IP addresses and browsers. The part of an address after `?` is
never stored, because it often contains secrets. Turn the log off or clear it at any time. Depending
on where you and your visitors are, you may have to mention it in your privacy notice.

Git ignores the `state` folder, `tokens.json` and its temporary copies, and every `.env`. When the
server creates `STATE_DIR` somewhere else, it puts a `.gitignore` inside so that folder is ignored too.
None of this stops `git add -f`.

## Reference

### UI settings, in `ui/.env`

| Variable | Default | Meaning |
|---|---|---|
| `UI_PASSWORD` | required | Login password, at least 6 characters |
| `ADMIN_TOKEN` | required | The same value as in `server/.env` |
| `UI_ORIGIN` | `http://localhost:8083` | Every address the UI is opened at, separated by commas |
| `UI_HOST` | `127.0.0.1` | Address to listen on |
| `UI_PORT` | `8083` | Port to listen on |
| `ADMIN_URL` | `http://127.0.0.1:8082` | The server's admin API |

### Server settings, in `server/.env`

| Variable | Default | Meaning |
|---|---|---|
| `ADMIN_TOKEN` | empty | Needed for the UI and every control |
| `STATE_DIR` | `state` | Folder for the data above |
| `STATE_MAX_MB` | `12` | Largest size of that folder, at least 3 |
| `RESERVED_SUBDOMAINS` | empty | More names no device may claim, separated by commas |

### Admin API, for headless servers

Everything the UI does is available with `curl`. All of these need the token; reads are `GET`, and
actions are `POST` with a JSON body.

```bash
api() { curl -s -H "Authorization: Bearer $ADMIN_TOKEN" "localhost:8082$1" "${@:2}"; }

api /overview
api /devices/block   -d '{"token":"raspberry-pi","name":"pi-garage"}'
api /devices/unblock -d '{"token":"raspberry-pi","name":"pi-garage"}'
api /tokens/reload   -d '{}'
```

| Read | Returns |
|---|---|
| `/overview` | Devices, tunnels, totals and machine load |
| `/history?range=24h` | Traffic. `range` is `24h` or `30d`; add `key` for one device or tunnel |
| `/device?key=…` | One device's sessions. `key` comes from `/overview` |
| `/events?limit=200` | Activity, newest first. Add `device` for one device's `key` |
| `/visitors?limit=100` | Visitors. Add `tunnel`, `text`, or `before` for the next page |
| `/tokens`, `/settings` | Tokens without secrets; settings with header values hidden |

| Action | Body |
|---|---|
| `/devices/reconnect`, `/devices/block`, `/devices/unblock` | `{"token":"…","name":"…"}` |
| `/tunnels/pause`, `/tunnels/resume` | `{"key":"…"}` from `/overview` |
| `/ports/save` | `{"add":[{"from":20005},{"from":20010,"to":20019,"note":"cameras"}],"remove":[{"from":20007}]}`. `add` blocks public access and `remove` allows it, in one step. Either can be left out |
| `/tokens/add`, `/tokens/limits` | `{"name":"…","subdomains":["pi"],"ports":[20020,20039],"maxTunnels":4}` |
| `/tokens/replace`, `/tokens/revoke` | `{"name":"…"}` |
| `/tokens/reload`, `/visitors/clear` | `{}` |
| `/settings/save`, `/settings/test` | `{"visitorLog":true,"alerts":{…}}`, as `/settings` returns it |

`/tokens/limits` replaces all three limits; leave one out to remove it. A reply with `"saved": false`
means the change is in force but couldn't be written to disk. `/status` and `/healthz` work as before.

## How it works, and why

- **History lives in the server, not the UI,** so there are no gaps while the UI is off.
- **A device is its token name plus its device name.** Rename it and it counts as a new device.
- **A reconnect** is any connect from a device seen before. Reconnects caused by a server restart are
  counted separately, so an update doesn't make a device look unreliable.
- **Availability** is the share of time a device was online while the server was running.
- **Pausing keeps the tunnel registered** and refuses visitors at the server. Refusing the tunnel itself
  would make the agent report errors and retry.
- **Blocking uses its own code** (`blocked`, 4003). The code for a wrong token makes agents exit, so an
  unblocked device would never return.
- **If `policy.json` is damaged, the server won't start.** Starting without it would silently unblock
  everything and open blocked ports. Damaged history files are only set aside as `*.damaged`.
- **If the folder can't be written,** the server still runs and the UI shows a warning. Traffic matters
  more than history.

**Security.** The UI can cut off every device you have, so treat its password that way.

- The admin token stays on the server and is never sent to the browser.
- After five wrong passwords, a visitor has to wait: 5 seconds, then double each time, up to
  15 minutes. Other visitors aren't affected.
- A login lasts 12 hours. Restarting the UI logs everyone out.
- Websites on your tunnels may share a parent domain with the UI, and browsers trust such neighbours
  more than strangers. That is why every action also checks the exact address it came from.
- For more protection, allow only your own IP in `uptunnel-ui.conf`, or skip the public address and use
  SSH.

**Known limits.**

- One password for everyone. The activity log shows what was done, not who did it.
- A connection appears under **Visitors** when it ends, so a long SSH session shows up late.
- Visitor entries don't include the response status, such as 404.
- Machine network speed is shown on Linux only. On macOS, memory in use includes cached files.
- The `systemd` unit makes `tokens.json` read-only, so token changes from the UI fail there. Use PM2,
  or add the server folder to `ReadWritePaths`.
