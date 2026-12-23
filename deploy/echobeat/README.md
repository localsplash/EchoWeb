# EchoBeat environment

A temporary, self-contained deployment that receives Tychron SMS/MMS for a
fixed list of client tracking numbers, and Bandwidth SMS/MMS for two more
(8776356225 and 9512214111), and lets each client read and answer
them at `https://echobeat.localsplash.com/<their tracking number>` (10 digits,
or 11 with the leading 1).

It runs four long-running containers — `echobeat-web`, `echobeat-service`,
`echobeat-media` and its own `echobeat-mysql` — and three one-shot database
jobs: `echo-migrate` and `echo-db-users` from AidaPlatformDB, and
`echobeat-migrate`, which adds EchoBeat's own tables from
`EchoService/db/echobeat`.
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

   Bandwidth keeps posting to the legacy addresses
   `https://mobileapi.localsplash.com/Messaging/WebhookHandlers/BandwidthMessages`
   (inbound) and `/BandwidthDeliveryReceipts` (status): forward those two
   exact paths on that hostname to `echobeat-service:8080` too, the same way.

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

## Spam check

Each inbound message with text is judged once by Gemini against the spam
prompt (`EchoService/src/spamPrompt.js`), after it is stored. A message judged
spam flags its sender for that client number: the conversation is hidden from
the client's list unless they check **Spam** (under the search bar, next to
"Messages"), where it is listed with a spam flag. That sender's later messages
are treated as spam without another check. Clients and admins can mark a conversation **Mark as
spam** or **Not spam**; "Not spam" exempts that sender for that number from
future checks. Messages show in the inbox until judged; one that cannot be
judged (Gemini down, after five tries) stays in the inbox.

`/admin` → **Spam** lists every spam message across all numbers in one place,
newest first, with the client, sender, text and whether the spam check or a
person flagged the sender; **Not spam** there clears that sender for that
client number.

Set the Gemini API key at `/admin` → **Spam settings** (or `GEMINI_API_KEY` in
`.env`). Without a key nothing is checked. Only the message text is sent to
Google, never phone numbers. Use a paid-tier key: on Google's free tier,
submitted content may be used to improve their products.

## Bandwidth numbers

`ECHOBEAT_BANDWIDTH_NUMBERS` (default `18776356225,19512214111`) names the
client numbers on Bandwidth. Each has its page at
`https://echobeat.localsplash.com/<number>`, with or without a client-list
row, and receives, replies and sends forwards through Bandwidth with the
`BANDWIDTH_*` account in `.env`; every other number uses Tychron. Their
forwarding needs a client-list row with a `forward_to_number`, as for any
client. `/admin` → **Bandwidth** shows the numbers, the two callback
addresses, which settings are set (never the values) and when Bandwidth last
called. These settings are only in `.env`: change them there and run
`./deploy.sh`.

### Protected pages

The pages in `ECHOBEAT_PROTECTED_NUMBERS` (by default the two Bandwidth
numbers) ask for `ECHOBEAT_PAGE_PASSWORD` before anything under them
answers: the page, its messages, sending and media. There is no default
password; while it is blank nobody can sign in. A sign-in
lasts 12 hours and is for that page only; changing the password signs everyone
out. After 10 wrong attempts in 15 minutes a page stops checking until the 15
minutes are up. An admin signed in at `/admin` opens these pages without it.
Sign-ins appear in `/admin` → Activity.

Check the callbacks after the proxy change: with a callback user/password set,
an unauthenticated POST answers 401.

```sh
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
  https://mobileapi.localsplash.com/Messaging/WebhookHandlers/BandwidthMessages -d '[]'
```

## Activity log

`/admin` → **Activity** lists, newest first, every client page opened, every
link tried for a number that is not on the list, messages sent and spam
decisions made from client pages, admin sign-ins (including failed ones) and
every change made in `/admin` (which fields changed, never their values). Each
entry has the time, the visitor's IP address and their device and browser. An
admin opening a client page is recorded as the admin, not the client. The
Clients tab's **Last opened** column shows when each client last opened their
page. Refreshes of an open page are not recorded.

The log is one file per month, `activity/activity-YYYY-MM.ndjson`, on the
`echobeat-web-data` volume, kept indefinitely. Visitor addresses come from the
reverse proxy's `X-Forwarded-For`, trusted only from private networks.

## How messages are kept

EchoService appends every Tychron and Bandwidth request to
`/var/log/echo/inbound/journal-YYYY-MM-DD.ndjson` on the
`echobeat-service-logs` volume, fsynced, before authentication, parsing or the
database. If the database write fails it answers `503` (the carrier redelivers) and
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

## Forwarding

Each message a lead sends to a client number is announced to that client's
`forward_to_number` by one SMS from the tracking number:

    Local Splash lead: View or reply at https://echobeat.localsplash.com/8022036436

The message itself is not sent on; the client opens the link. Every message
gets its own alert, once (a Tychron redelivery or a replay does not repeat it).
Nothing is sent when:

- the sender is flagged as spam for that number, or the spam check judged the
  message spam. While the spam check is running, each message waits for its
  verdict before anything is sent; one that cannot be judged after five tries
  is treated as not spam, as the inbox does. **Not spam** on a sender releases
  their messages from the last 24 hours;
- the number is not on the client list, or the text came from the client's
  own `forward_to_number` (a client list where a forward-to number is also a
  tracking number is refused on upload, since it would loop);
- the message is more than 24 hours old, or arrived while forwarding was Off.

`/admin` → **Forwarding** switches it Off (the default), **Dry run** (records
what would be sent, sends nothing) or On, and lists recent alerts with
Tychron's delivery result. A send Tychron refused is retried automatically a
few times; one with no answer or a server error is marked Failed and waits for
**Retry**, rather than risk a duplicate. Alerts go out through the Tychron API
token in **Tychron setup**, and are not added to any client's inbox.

EchoService reads the client list from `clients.json`, which EchoWeb writes
beside the uploaded CSV on the `echobeat-web-data` volume; `service.host.yaml`
mounts that volume into `echobeat-service` read-only. The forwarding table is
created by the `echobeat-migrate` job (`EchoService/db/echobeat`).

## Website form fills (Duda)

Duda's form-submission webhook posts to
`https://echobeat.localsplash.com/v1/duda/form-submissions/<DUDA_WEBHOOK_SECRET>`.
Forward that path, and only that path, on `echobeat.localsplash.com` to
`echobeat-service:8080` (see [`echobeat.nginx.conf`](echobeat.nginx.conf)), and set
`DUDA_WEBHOOK_SECRET`, `DUDA_API_USER` and `DUDA_API_PASSWORD` in `.env`.

Each submission is matched by the site's own contact number (from the site in
Duda, not the number the visitor typed) to a tracking number on the client
list. A lead that the spam check passes is texted once to that client's
forward-to number:

    Local Splash: You have a new lead from your website:
    Name: Jane Doe
    Phone: (555) 555-0100
    Email: jane@example.com
    Message: I need a new roof.

Lines with no value are left out; a submission with none of the four is not
texted. `/admin` → **Form fills** lists every submission received (site,
site number, client, lead, spam verdict, what was sent, and Duda's raw
payload), switches it Off (the default), **Dry run** or On, and retries a
failed text. It has its own table and mode, and does not affect SMS
forwarding or the carrier webhooks.

## Website form fills (VibeSite)

`vibesite-lead-submit`, the lead service behind every VibeSite, posts each lead
it accepts to `https://echobeat.localsplash.com/v1/vibesite/form-submissions/`,
signed with a key only the two servers hold: `VIBESITE_WEBHOOK_SECRET` in
`.env`, `ECHOBEAT_WEBHOOK_SECRET` there. Create it once with
`openssl rand -hex 32`. Forward that path, and only that path, on
`echobeat.localsplash.com` to EchoService: the rule for Apache is in
[`echobeat.apache.conf`](echobeat.apache.conf).

Each submission carries the site's call tracking number. It is matched to the
client list, and the client's own number comes from that list and nowhere else:
the lead service never knows it, and `/admin` and the logs show its last four
digits only.

`/admin` → **VibeSite form fills** has its own list, counts and Off (the
default) / **Dry run** / On switch, apart from Duda's. The text, the spam check
and the once-only sending are the same. **Retry** is offered only for a text
whose outcome is unknown, never for one the carrier refused.

The first deployment needs a full `./deploy.sh`, which creates the table;
`./deploy.sh echobeat-service` alone does not run the database job.

### Roll back

Set **VibeSite form fills** to Off: that stops texts at once, and submissions
are still kept. To go back to earlier versions, check out the commits that were
running before and deploy them:

```sh
git -C EchoService checkout <previous commit>
git -C EchoWeb checkout <previous commit>
./deploy.sh
```

Leave `echobeat_tbl_VibeSiteFormFill` and its line in the migration ledger in
place: earlier versions do not use them, and deploying forward again picks up
where it left off.

## Update

`git -C EchoWeb pull` (and the other two), re-copy the files in step 1 if
`deploy/echobeat` changed (it did for the spam check: `compose.yaml` and
`web.host.yaml`; and for forwarding: `service.host.yaml` and `deploy.sh`), then `./deploy.sh`, or `./deploy.sh echobeat-web`
for one service. Changing a value in `.env` also needs `./deploy.sh`.
