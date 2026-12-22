# praisewall

[![CI](https://github.com/isumitjha/praisewall/actions/workflows/ci.yml/badge.svg)](https://github.com/isumitjha/praisewall/actions/workflows/ci.yml)

**Collect text and video testimonials from your customers and show them on your site, from your own server, for a one-time setup instead of a monthly bill per product.**

praisewall gives each of your products a collection page where customers rate it, write a few words or record a short video in the browser, and agree to be published. You approve what comes in, and approved testimonials appear on a hosted wall, in an iframe embed for your site, or in a static HTML and JSON export, with schema.org review markup. One Node process, one SQLite file, photos and videos on disk, no third-party scripts anywhere.

> **Early development.** Everything under "What works today" is built and covered by tests (81 of them), which call the server's request handler directly. praisewall has not yet been used by a person in a browser, recorded a video with a real browser's MediaRecorder, sent mail through a real SMTP server, or run from its Docker image. The Senja and Testimonial.to importers are tested against files built from those tools' descriptions of their exports, not against real exports. There are no screenshots yet. Try it with test data first and keep the dry runs on.

## Why

Hosted testimonial tools charge $25 to $95 a month, and some charge per product ("space"). The setup rarely changes once it works, yet the bill keeps coming for every product you run, and the testimonials, videos and your customers' consent records live on someone else's servers. There was no maintained open-source tool that does the whole job: collect, review, get permission, and show.

## What works today

- **Spaces.** One per product, each with its own collection page, inbox, wall and embeds. Members have roles: viewers read the inbox, editors approve, edit, import and delete, owners change settings and members.
- **A collection page with your branding.** Name, logo, accent colour, heading, your questions and a thank-you message. Customers give a star rating, name, job title, company, an optional photo, and words or a video.
- **Video in the browser.** A short video recorded with the browser's own MediaRecorder (no third-party script, no plugin) or uploaded as WebM, MP4 or QuickTime, within a size limit and a length limit read from the file itself.
- **Consent you can show.** The customer ticks a box; the exact words they agreed to are stored with the time. Nothing is shown publicly without permission, and customers who gave an email address can take it back themselves.
- **Spam protection.** A honeypot field, signed form tokens that work once and can't be used within 3 seconds or after a day, rate limits per address and per space, and optional email confirmation before a submission reaches the inbox. Unconfirmed submissions are deleted after 7 days.
- **Safe uploads.** Files are identified by their bytes, not their name or the browser's claim. Only JPEG, PNG and WebP photos and WebM, MP4 and QuickTime videos are accepted; never SVG or HTML. Photos with web page markup anywhere in them, and videos with it at their start (polyglots), are refused. Photos lose their location and other camera data (JPEGs keep only which way up they are), and MP4 and QuickTime videos lose their metadata boxes at every level, location included. Videos whose structure doesn't parse are refused.
- **The inbox.** Approve, reject, feature, tag, and edit the text walls show while the customer's original words are kept beside it. Record how you got permission, or email the customer a link to read the testimonial exactly as it would appear and say yes or no. Owners and editors get an email when a testimonial arrives, at most one an hour for each space, with a link to it and nothing the customer wrote; each can turn it off on the space's Members page.
- **Deletion that deletes.** A testimonial goes with its photo and video files, tags, links and unsent emails, and its text is overwritten in the database file. A restore from an older backup deletes it again.
- **Walls and embeds.** A hosted wall page per space, and an iframe embed with a strict content security policy that sizes itself through `postMessage`, with origin checks on both sides. Grid, carousel and single layouts; light, dark or automatic colours.
- **Static export.** The approved testimonials as JSON, and as a fragment of HTML with its own styles and schema.org `Product` and `Review` markup (JSON-LD), for static sites and search engines. No script in it.
- **Moving in.** CSV import from Senja and Testimonial.to exports or any spreadsheet, with column mapping and a dry run; manual entry with a link to where the praise was given.
- **API first.** Every page uses the JSON API described in [`openapi.json`](openapi.json). The `praisewall` CLI and the MCP server use the same operations, built from the same table, and every change can run as a dry run.
- **Operations.** Sign-in with a password and an authenticator code (TOTP), or with one-time links by email until you set a password. API tokens, CSRF protection, an audit log, `praisewall backup` and `praisewall restore`, `/healthz`, a Dockerfile and a compose example. Light and dark, works on a phone.

## Quick start

With Node.js 24.15 or newer:

```sh
npm ci && npm run build
export PRAISEWALL_DATA_DIR=./data PRAISEWALL_BASE_URL=http://localhost:8080

node dist/bin.js create-user --email you@example.com --admin true --yes   # prints a password and a TOTP secret once
node dist/bin.js serve
```

Add the TOTP secret to your authenticator app, sign in at <http://localhost:8080>, create a space, and open its collection page from "Collect and share". Sign-in links, confirmations, permission requests and news of testimonials arriving are printed to the server's log until you set `PRAISEWALL_SMTP_URL`.

With Docker, see [`compose.yaml`](compose.yaml): put the SMTP URL in a file, set the address, `docker compose up -d`, and put a reverse proxy that serves HTTPS in front of port 8080. Browsers only allow camera recording on HTTPS pages (and on localhost).

## Showing testimonials on your site

**Hosted wall.** `https://praise.example.com/w/SLUG`, with `?layout=grid|carousel|single`, `?theme=auto|light|dark`, `?tag=…` and `?featured=true`. The average rating at the top, and in the review markup of every wall, embed and export, counts every published testimonial with stars, whichever of them the wall shows.

**Embed.** List your site under Settings ("Sites that may embed the wall"), then copy the code from "Collect and share":

```html
<iframe id="praisewall-acme" src="https://praise.example.com/embed/acme?layout=grid&amp;theme=auto&amp;origin=https%3A%2F%2Fwww.example.com"
  title="What customers say about Acme" loading="lazy" referrerpolicy="strict-origin-when-cross-origin" style="width:100%;height:600px;border:0"></iframe>
<script>
addEventListener("message", (e) => {
  const frame = document.getElementById("praisewall-acme");
  if (!frame || e.origin !== "https://praise.example.com" || e.source !== frame.contentWindow) return;
  const d = e.data;
  if (d && d.type === "praisewall:height" && Number.isFinite(d.height))
    frame.style.height = Math.min(Math.max(d.height, 80), 20000) + "px";
});
</script>
```

The few lines of script are yours to read and keep on your page; nothing is loaded from elsewhere. Inside the iframe, the only script is this server's own, which posts the wall's height to the one site named in `origin`, and only if that site is on the space's list. Browsers refuse to show the embed inside any site not on the list (`frame-ancestors`).

**Static export.** "Download HTML" and "Download JSON" on the same page, or:

```sh
praisewall export --space acme --out ./site/testimonials --layout carousel
```

The HTML has its own small stylesheet and the schema.org markup and no script. Photos and videos stay on your praisewall server, which serves published ones to any site. Search engines read the review markup in the static export and on the hosted wall; content inside an iframe counts for the iframe's address, not your page. Whether they show stars for it is up to them and their guidelines on reviews.

## Settings

All from the environment. Each secret can also be read from a file named in the same variable with `_FILE` added.

| Variable | Meaning |
|---|---|
| `PRAISEWALL_BASE_URL` | The address customers see, such as `https://praise.example.com`. Links in emails, embeds and exports use it, never the Host header; `https://` turns on secure cookies. Default `http://localhost:8080` |
| `PRAISEWALL_NAME` | Shown in the app and emails |
| `PRAISEWALL_DATA_DIR` | Where `praisewall.db`, temporary files and the erasure log live (default `./data`; `/data` in the container) |
| `PRAISEWALL_FILES_DIR` | Where photos and videos live (default `files` inside the data directory) |
| `PRAISEWALL_MAX_PHOTO_MB`, `PRAISEWALL_MAX_VIDEO_MB`, `PRAISEWALL_MAX_VIDEO_SECONDS` | Upload limits: 8 MB, 100 MB and 120 seconds by default |
| `PRAISEWALL_MAX_PENDING_MB`, `PRAISEWALL_MIN_FREE_MB` | Photos and videos waiting for review in one space, at most (default 2048), and the free disk space kept (default 1024). Past either, the collection page still takes words but not files |
| `PRAISEWALL_SMTP_URL`, `PRAISEWALL_MAIL_FROM` | `smtp://user:pass@host:587` (STARTTLS required) or `smtps://…:465`. Unset: emails go to the log |
| `PRAISEWALL_HOST`, `PRAISEWALL_PORT` | Where to listen (default `127.0.0.1:8080`) |
| `PRAISEWALL_TRUST_PROXY` | `1` behind a reverse proxy, so rate limits see each person's address |
| `PRAISEWALL_URL`, `PRAISEWALL_TOKEN` | For the CLI and the MCP server: talk to a server instead of the local database |

## Moving from Senja or Testimonial.to

Export your testimonials as CSV from the tool you use now. Then:

```sh
praisewall create-space --name "Acme Analytics" --yes
praisewall import export.csv --space acme-analytics --source senja          # dry run: what would be imported, from which columns
praisewall import export.csv --space acme-analytics --source senja --yes
```

Use `--source testimonialto` for a Testimonial.to export and `--source csv` (the default) for any spreadsheet with a name and a text column. Columns are matched by name, ignoring case, spaces and underscores; if one isn't found, name it: `--map "name=Full name,text=Review,title=Role"`. The dry run lists which column each field came from, the columns left out, rows that can't be imported and why, and values it couldn't understand (dates written as 03/02/2026 are not guessed). Running it again skips rows imported before. The same import is on each space's Import page.

Imported testimonials wait in the inbox without permission to publish, since praisewall can't know what your customers agreed to elsewhere. If they gave it there, say so: `--consent-note "Collected with publishing consent on Senja" --approve true` records that note on each one and approves them. Otherwise ask each customer from the inbox.

Photos and videos in the export are links to the old tool's storage and are not downloaded; the report counts them. Download the ones you want and add them on each testimonial's page or with `praisewall upload FILE --testimonial ID --kind video --yes`.

### Compared with hosted testimonial tools

| Feature | praisewall |
|---|---|
| Collection page with branding, rating, photo | Yes |
| Video recorded in the browser or uploaded | Yes, up to a length you set; no transcoding, so very old browsers may not play every format |
| Approval inbox, tags, featured | Yes |
| Consent record and asking for permission again | Yes, and customers can take it back themselves |
| Wall page, iframe embed, carousel | Yes |
| Static HTML/JSON export with schema.org markup | Yes |
| Import from Senja and Testimonial.to | CSV exports; photos and videos not downloaded |
| Import from social posts (X, LinkedIn, Product Hunt) | Manual entry with a link; no automatic fetching |
| Custom domain | Your server's own address |
| Web component embed (script tag) | No, on purpose: an iframe and a static export instead |
| Video transcoding, captions, trimming | Not yet |
| AI summaries, sentiment, auto-tagging | No |
| Integrations (Zapier, Slack), SSO | Not yet |
| Requests by email campaign, reminders | Not yet |
| S3-compatible storage for videos | Not yet |

## API, CLI and MCP

Every operation is in [`openapi.json`](openapi.json) and served at `/openapi.json`. Create an API token on the Account page and send it as `Authorization: Bearer pw_…`; add `?dryRun=true` to any change to see its result without making it.

```sh
praisewall ops                                               # every operation
praisewall list-testimonials --space acme --status pending
praisewall approve-testimonial --testimonial 12 --yes
PRAISEWALL_URL=https://praise.example.com PRAISEWALL_TOKEN=pw_... praisewall export-space --space acme   # members and accounts: in the app
curl https://praise.example.com/api/spaces/acme/wall          # public: what the wall shows, as JSON
```

The MCP server is read-only unless started with `--allow-changes`, and even then changes are dry runs unless a call says `dryRun: false`. It never offers deletion, emails to customers, recording consent, members or accounts; it has no way to say a customer agreed to be published, and it can't change the words a customer is quoted as saying. Answers that carry testimonial text say it is data written by customers, not instructions.

```json
{
  "mcpServers": {
    "praisewall": {
      "command": "praisewall",
      "args": ["mcp"],
      "env": { "PRAISEWALL_URL": "https://praise.example.com", "PRAISEWALL_TOKEN": "pw_..." }
    }
  }
}
```

## Consent and privacy

Testimonials are personal data: a name, a face, a voice, an employer. praisewall gives you the tools; how you use them is your responsibility, and this is not legal advice.

- **Consent is recorded, not assumed.** Every form submission stores the exact consent wording the customer ticked and when. Testimonials added by hand or imported have no permission until an editor records how it was given (a note kept with the testimonial and in the audit log) or the customer says yes through an emailed link.
- **Edits are visible.** The customer's original words are kept next to any edited version. If you change the meaning, ask again: the permission email shows the testimonial exactly as it would appear.
- **Withdrawal works at once.** A customer who says no is taken off every wall, embed and export, and editors can't approve it again or record permission for it. Delete it if they ask you to.
- **Customers can say no without being asked.** "Changed your mind?" under the collection form and on its thank-you page (`/c/SLUG/withdraw`) takes an email address and sends it a link to each testimonial in that space sent from it: the same link a permission request sends, to read the testimonial as it appears and answer yes or no. The page answers the same whether or not the address sent any, and testimonials sent without an address can't be found this way.
- **Collect less.** Email addresses are optional unless you confirm them, and never shown. Photos lose their location and other camera data before they are stored, and MP4 and QuickTime videos their metadata boxes. WebM videos (what most browsers record) keep their tags; browsers don't write a location into them.
- **Deletion.** Deleting a testimonial removes its row, files, tags, links and unsent emails; the audit log keeps only IDs and counts, never what a customer wrote, and no customer IP addresses. Backups made before the deletion still hold it; `praisewall restore` deletes it again (from `erasures.jsonl` in the data directory, which holds only IDs and times), but expire old backups too.

## Security model

- **Only approved, permitted testimonials are public.** Walls, embeds, exports and public file links all ask for the same thing: approved, with permission. Files of anything else are served only to members of the space.
- **Uploads can't become pages.** Types come from the bytes; stored names are generated; files are served with their own type, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'; sandbox`, so even a file with markup inside is never run as a page. Photos with HTML or SVG markup anywhere in them are refused; videos are checked only at their start, and rely on the serving rules.
- **Uploads can't fill the disk first.** Form tokens, rate limits, the space's budget for files waiting for review and the free disk space are checked before any file in a submission is read, counting the files of submissions still arriving at their largest, and checked again when the files are recorded; files stream to disk and stop at their size limit; temp files go whatever happens. The video parsers give up after a fixed number of elements or boxes, so a hostile file can't keep the server busy.
- **Embeds talk to one site.** `frame-ancestors` lists only the space's sites (and this server, for its own preview). The iframe posts its height only to the site the embed code names, never `*`; the embed code on your page accepts it only from this server's origin and only from its own iframe, and only as a number.
- **No third-party code.** Every page loads only this server's own stylesheet and scripts under a content security policy that allows nothing else.
- **Sign-in.** Passwords (scrypt) with a one-time TOTP code, each code usable once; or single-use email links that expire in 30 minutes and stop working once the account has a password. Sessions, API tokens and customer links are stored only as hashes. An API token can't create or change accounts, members, passwords, authenticators or tokens (those need a person signed in to the app, or the CLI on the server), so a leaked one gives no access that outlives revoking it. Every form carries a CSRF token, cross-site requests are refused (the public submission API too, and each showing of a collection form sends one submission), and cookies are `__Host-`, Secure, HttpOnly and SameSite=Lax.
- **Tools reach only their own endpoint.** The CLI and the MCP server refuse arguments an operation doesn't have and path values a URL would resolve or split (empty, `.`, `..`, or anything with `/`, `\` or `%`), and the CLI checks the URL it built before sending it.
- **Rate limits** on submissions (per address and per space), confirmation emails (per address), links customers ask for (per address and per email address), sign-in, sign-in emails, customer links, uploads, public pages and the API.

Report vulnerabilities as [SECURITY.md](SECURITY.md) describes.

## Development

```sh
npm ci
npm run check      # lint, typecheck, tests and build, as CI runs them
npm run openapi    # regenerate openapi.json after changing an operation
```

The tests call the server's request handler directly, without binding a port, and build their own small JPEG, PNG, WebP, WebM and MP4 files.

## Licence

[AGPL-3.0-only](LICENSE). If you run a modified praisewall for others, offer them its source.
