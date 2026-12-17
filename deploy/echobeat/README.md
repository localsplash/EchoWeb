# EchoBeat environment

A temporary, self-contained deployment that receives Tychron SMS/MMS for a
fixed list of client tracking numbers and lets each client read and answer
them at `https://echobeat.localsplash.com/<their 11-digit tracking number>`.

It runs five containers: `echobeat-web`, `echobeat-service`, `echobeat-media`,
its own `echobeat-mysql`, and two one-shot database jobs from AidaPlatformDB.
There is no NocoDB and no Identity. Every name is `echobeat-*`, so it can share
a Docker host and proxy network with a standard Echo stack.

## Deploy

1. Lay out the folder (any path; `/opt/local/echobeat` below):

   ```sh
   mkdir -p /opt/local/echobeat && cd /opt/local/echobeat
   git clone -b EchoBeat https://github.com/localsplash/EchoWeb
   git clone -b EchoBeat https://github.com/localsplash/EchoService
   git clone -b EchoBeat https://github.com/localsplash/EchoMedia
   [ -d ../AidaPlatformDB ] || git clone https://github.com/localsplash/AidaPlatformDB ../AidaPlatformDB
   cp EchoWeb/deploy/echobeat/{compose.yaml,web.host.yaml,service.host.yaml,db.host.yaml,deploy.sh} .
   cp EchoWeb/deploy/echobeat/.env.example .env && chmod 600 .env
   ```

2. Fill in `.env`: the admin password and three MySQL passwords (generate
   these) are required. The Tychron webhook user/password and API token are
   starting values only and may be left blank: all three are entered and
   corrected at `/admin` → **Tychron setup**, which wins over `.env`. Check `ECHO_PROXY_NETWORK` names the reverse proxy's network and
   that `ECHO_TRUSTED_CIDR` does not overlap it.

3. `./deploy.sh` — creates the network and volumes, builds, starts, and waits
   for all four long-running containers to be healthy.

4. Reverse proxy (Nginx Proxy Manager): one host, `echobeat.localsplash.com`,
   with TLS, forwarding to `echobeat-web:3160`, with
   `client_max_body_size 40m;`. Tychron keeps posting to the legacy address
   `https://mobileapi.localsplash.com/Messaging/WebhookHandlers/MobileMessages`
   (one address for SMS and MMS), so that exact path on that hostname must be
   forwarded, unchanged and with the same body limit, to
   `echobeat-service:8080` — wherever `mobileapi.localsplash.com` is served
   today. Leave the rest of that hostname alone. (`/v1/tychron/sms` and `/mms`
   on `echobeat.localsplash.com` still work if forwarded, but are not needed.) [`echobeat.nginx.conf`](echobeat.nginx.conf)
   is the equivalent plain nginx. Do not expose any other EchoService path.

5. Load the client list: sign in at `/admin`, choose **Replace client list**
   and upload the CSV (`business_name, ct_tychron_number, forward_to_number`;
   comma- or tab-separated). The file is validated as a whole and kept on the
   `echobeat-web-data` volume. It is not in any repository.

6. Set up Tychron at `/admin` → **Tychron setup**. The page shows the
   callback address (the legacy one above, which Tychron already uses) and
   holds the callback user/password and the API token used to send replies.
   The user/password must match whatever Tychron presents to the legacy
   address today; if it presents none, leave both blank. Values saved there are stored in the database (one carrier
   application row named `EchoBeat`), apply without a restart, and can be
   corrected at any time. While the callback user and password are both blank
   the callbacks accept anyone, so set them before pointing Tychron here.

## Check it

```sh
curl -fsS https://echobeat.localsplash.com/healthz
CB=https://mobileapi.localsplash.com/Messaging/WebhookHandlers/MobileMessages
# 204: reached EchoService (an empty payload is journalled as "ignored").
# With a callback user/password set this is 401 without them, 204 with -u.
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$CB" -d '{}'
```

Then text one of the client numbers and open its link. `/admin` shows when
Tychron last called, how many messages are waiting to be stored, and any that
were received but could not be stored.

## How messages are kept

EchoService appends every Tychron request to
`/var/log/echo/inbound/journal-YYYY-MM-DD.ndjson` on the
`echobeat-service-logs` volume, fsynced, before authentication, parsing or the
database. If the database write fails it answers `503` (Tychron redelivers) and
retries from the journal every minute and at start. **Retry unprocessed** in
`/admin` does the same on demand. Messages to numbers outside the client list
are stored like any other and appear under **Unlisted numbers**.

Nothing is deleted from the browser: the delete actions are hidden and refused.

Back up, or at least do not remove, the volumes `echobeat-mysql-data`,
`echobeat-media-data`, `echobeat-service-logs` and `echobeat-web-data`.

## Access model

Deliberately minimal, for a short-lived system:

- A client link is the tracking number itself. Anyone who knows or guesses a
  listed number can read and send as that client. Unlisted numbers answer 404.
- `/admin` is one shared password (12-hour sign-in). A signed-in admin can open
  any number, listed or not, and does not clear a client's unread marks.

## Not built yet

Forwarding inbound messages to `forward_to_number` is intentionally left out
until receiving is confirmed. The column is loaded and shown in `/admin`.

## Update

`git -C EchoWeb pull` (and the other two), re-copy the files in step 1 if
`deploy/echobeat` changed, then `./deploy.sh`, or `./deploy.sh echobeat-web`
for one service. Changing a value in `.env` also needs `./deploy.sh`.
