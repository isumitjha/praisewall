import { Html, html } from "./html.ts";
import { jsonLd, type Layout, scriptJson, type Theme, type WallData, wallMarkup } from "./wall.ts";

// Server-rendered pages, drawn from JSON API answers. Every value goes through the escaping
// `html` tag. Forms post to /do, which runs one API operation; every page works without scripts.

// biome-ignore lint/suspicious/noExplicitAny: pages read API answers whose shapes the API tests pin down
type J = any;

export interface Chrome {
    name: string;
    csrf: string;
    user: { email: string; name: string; admin: boolean } | null;
    path: string;
    space?: { slug: string; name: string; role: string } | null;
}

const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : "");
const badge = (s: string, label = s) => html`<span class="badge s-${s}">${label}</span>`;
const csrfField = (c: Chrome) => html`<input type="hidden" name="_csrf" value="${c.csrf}">`;
const current = (on: boolean) => (on ? new Html('aria-current="page"') : "");
const can = (c: Chrome, role: "editor" | "owner") =>
    c.space ? (role === "editor" ? c.space.role !== "viewer" : c.space.role === "owner") : false;
const hidden = (name: string, value: unknown) =>
    html`<input type="hidden" name="${name}" value="${String(value)}">`;
const stars = (n: number | null) =>
    n === null
        ? ""
        : html`<span class="stars" role="img" aria-label="Rated ${n} out of 5">${"★".repeat(n)}${"☆".repeat(5 - n)}</span>`;
const safeLink = (url: string | null | undefined) =>
    typeof url === "string" && /^https?:\/\//i.test(url) ? url : null;
const role = (t: J) => [t.title, t.company].filter(Boolean).join(", ");
const size = (n: number) =>
    n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;
const checkbox = (name: string, on: boolean, label: string) =>
    html`<input type="hidden" name="${name}" value="false"><label class="check"><input type="checkbox" name="${name}" value="true" ${on ? new Html("checked") : ""}> ${label}</label>`;

/** A form that runs one API operation and comes back to `back`. */
export function opForm(
    c: Chrome,
    op: string,
    back: string,
    fields: Html | Html[] | string,
    button: string,
    cls = "",
) {
    return html`<form method="post" action="/do" class="${cls}">${csrfField(c)}${hidden("_op", op)}${hidden("_back", back)}${fields}<button type="submit" class="${cls.includes("inline") ? "small secondary" : ""}">${button}</button></form>`;
}

function document(
    title: string,
    siteName: string,
    body: Html,
    o: { theme?: string; script?: string; bodyClass?: string; head?: Html } = {},
): string {
    return `<!doctype html>${html`<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${title} · ${siteName}</title>
<link rel="stylesheet" href="/static/style.css">
${o.theme ? html`<link rel="stylesheet" href="/static/wall.css"><link rel="stylesheet" href="/theme/${o.theme}.css">` : ""}
${o.script ? html`<script src="/static/${o.script}" defer></script>` : ""}
${o.head ?? ""}
</head>
<body class="${o.bodyClass ?? ""}">
${body}
</body>
</html>`}`;
}

function layout(title: string, c: Chrome, body: Html, section = ""): string {
    const s = c.space;
    const nav = c.user
        ? html`<nav>
              <a href="/" ${current(section === "home")}>Spaces</a>
              <a href="/account" ${current(section === "account")}>Account</a>
              ${c.user.admin ? html`<a href="/admin" ${current(section === "admin")}>Admin</a>` : ""}
          </nav>
          <form method="post" action="/logout" class="inline">${csrfField(c)}<button class="secondary small" type="submit">Sign out</button></form>`
        : html`<nav></nav>`;
    const sub = s
        ? html`<nav class="sub card small" aria-label="${s.name}">
              <strong><a href="/s/${s.slug}">${s.name}</a></strong>
              ${[
                  ["inbox", "", "Inbox"],
                  ["new", "/new", "Add"],
                  ["import", "/import", "Import"],
                  ["share", "/share", "Collect and share"],
                  ["settings", "/settings", "Settings"],
                  ["members", "/members", "Members"],
              ]
                  .filter(([key]) => s.role !== "viewer" || (key !== "new" && key !== "import"))
                  .map(
                      ([key, path, label]) =>
                          html`<a href="/s/${s.slug}${path}" ${current(section === key)}>${label}</a>`,
                  )}
          </nav>`
        : "";
    return document(
        title,
        c.name,
        html`<header class="top"><div class="bar"><a class="brand" href="/">${c.name}</a>${nav}</div></header>
<main>${sub}${body}</main>
<footer>Self-hosted with praisewall. Testimonials, photos and videos stay on this server.</footer>`,
    );
}

export function messagePage(c: Chrome, title: string, message: string, back?: string): string {
    return layout(
        title,
        c,
        html`<div class="card narrow stack"><h1>${title}</h1><p>${message}</p>${back ? html`<p><a href="${back}">Back</a></p>` : ""}</div>`,
    );
}

// --- signing in -----------------------------------------------------------------------------------

export function loginPage(c: Chrome, error: string | null, sent: boolean): string {
    return layout(
        "Sign in",
        c,
        html`<div class="narrow stack">
            <h1>Sign in</h1>
            ${error ? html`<p class="error">${error}</p>` : ""}
            ${sent ? html`<p class="notice">If that address has an account that signs in by email, a link is on its way. It works once, within 30 minutes.</p>` : ""}
            <form method="post" action="/login" class="card">${csrfField(c)}
                <label for="email">Email</label><input id="email" type="email" name="email" autocomplete="username" required>
                <label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" required>
                <label for="code">Code from your authenticator app</label><input id="code" type="text" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" required>
                <button type="submit">Sign in</button>
            </form>
            <form method="post" action="/login/send" class="card">${csrfField(c)}
                <p class="muted small">Invited, or no password yet? Get a one-time sign-in link by email.</p>
                <label for="link-email">Email</label><input id="link-email" type="email" name="email" autocomplete="email" required>
                <button type="submit" class="secondary">Email me a link</button>
            </form>
        </div>`,
    );
}

/** The link from an email lands here and signs in only on a button press, so mail scanners that open links can't use it up. */
export function linkPage(c: Chrome, token: string, valid: boolean): string {
    return layout(
        "Sign in",
        c,
        valid
            ? html`<div class="card narrow"><h1>Sign in</h1><form method="post" action="/login/link">${csrfField(c)}${hidden("token", token)}<button type="submit">Continue to ${c.name}</button></form></div>`
            : html`<div class="card narrow"><h1>Link expired</h1><p>This sign-in link was used already or is older than 30 minutes.</p><p><a href="/login">Get a new one</a></p></div>`,
    );
}

// --- spaces ---------------------------------------------------------------------------------------

export function homePage(c: Chrome, spaces: J[]): string {
    return layout(
        "Spaces",
        c,
        html`<h1>Spaces</h1>
        <p class="muted">One space per product: its own collection page, inbox, wall and embeds.</p>
        ${spaces.length === 0 ? html`<p class="muted">You are not a member of any space yet.${c.user?.admin ? " Create one below." : " Ask an owner to add you."}</p>` : ""}
        <div class="grid">${spaces.map(
            (s) =>
                html`<a class="card" href="/s/${s.slug}"><strong>${s.name}</strong><br><span class="small muted">${s.counts.pending} waiting · ${s.counts.approved} approved · ${s.role}</span></a>`,
        )}</div>
        ${c.user?.admin ? html`<h2>New space</h2><div class="card narrow">${opForm(c, "createSpace", "/", html`<label for="space-name">Product name</label><input id="space-name" type="text" name="name" required maxlength="80"><label for="space-slug">Address (optional)</label><input id="space-slug" type="text" name="slug" maxlength="40" pattern="[a-z0-9-]+" placeholder="lower-case-letters">`, "Create space")}</div>` : ""}`,
        "home",
    );
}

function who(t: J) {
    return html`<div class="who">${t.photo ? html`<img class="photo" src="${t.photo.url}" alt="" width="56" height="56">` : ""}<div><strong>${t.name}</strong>${role(t) ? html`<br><span class="small muted">${role(t)}</span>` : ""}</div></div>`;
}

const consentLabel: Record<string, string> = {
    given: "permission given",
    none: "no permission yet",
    withdrawn: "permission declined",
};

function quickActions(c: Chrome, t: J, back: string) {
    if (!can(c, "editor")) return "";
    const id = hidden("testimonial", t.id);
    return html`<div class="actions">
        ${t.status !== "approved" && t.consent.state === "given" && t.status !== "unconfirmed" ? opForm(c, "approveTestimonial", back, id, "Approve", "inline") : ""}
        ${t.status !== "rejected" ? opForm(c, "rejectTestimonial", back, id, "Reject", "inline") : ""}
        ${opForm(c, "updateTestimonial", back, html`${id}${hidden("featured", t.featured ? "false" : "true")}`, t.featured ? "Unfeature" : "Feature", "inline")}
    </div>`;
}

export function inboxPage(c: Chrome, s: J, list: J[], q: URLSearchParams, tags: J[]): string {
    const status = q.get("status") ?? "pending";
    const tabs: [string, string][] = [
        ["pending", `Waiting (${s.counts.pending})`],
        ["approved", `Approved (${s.counts.approved})`],
        ["rejected", `Rejected (${s.counts.rejected})`],
        ["unconfirmed", `Unconfirmed (${s.counts.unconfirmed})`],
        ["all", "All"],
    ];
    const back = `/s/${s.slug}?status=${encodeURIComponent(status)}`;
    return layout(
        `${s.name}: inbox`,
        c,
        html`<h1>Inbox</h1>
        <div class="tabs">${tabs.map(([key, label]) => html`<a href="/s/${s.slug}?status=${key}" ${current(status === key)}>${label}</a>`)}</div>
        <form method="get" action="/s/${s.slug}" class="row card small">
          ${hidden("status", status)}
          <div><label for="q">Search</label><input id="q" type="search" name="q" value="${q.get("q") ?? ""}"></div>
          <div><label for="tag">Tag</label><select id="tag" name="tag"><option value="">Any</option>${tags.map((t) => html`<option ${t.name === q.get("tag") ? new Html("selected") : ""}>${t.name}</option>`)}</select></div>
          <div><button type="submit" class="secondary">Filter</button></div>
        </form>
        ${list.length === 0 ? html`<p class="muted gap">Nothing here.${status === "pending" ? html` Share your <a href="/s/${s.slug}/share">collection page</a> to get testimonials.` : ""}</p>` : ""}
        <div class="grid gap">${list.map(
            (t) => html`<article class="card">
            ${who(t)}
            <p class="small">${badge(t.status)} ${badge(t.consent.state, consentLabel[t.consent.state])} ${t.featured ? badge("approved", "featured") : ""} ${t.video ? badge("none", "video") : ""}</p>
            ${stars(t.rating)}
            <p class="quote">${t.text.length > 500 ? `${t.text.slice(0, 499)}…` : t.text}</p>
            <p class="small muted">${day(t.givenAt)} · ${t.source}${t.edited ? " · edited" : ""} ${t.tags.map((g: string) => html`<a class="tag" href="/s/${s.slug}?status=all&amp;tag=${encodeURIComponent(g)}">${g}</a>`)}</p>
            ${quickActions(c, t, back)}
            <p class="small"><a href="/s/${s.slug}/t/${t.id}">Open</a></p>
          </article>`,
        )}</div>`,
        "inbox",
    );
}

export function testimonialPage(c: Chrome, s: J, t: J): string {
    const back = `/s/${s.slug}/t/${t.id}`;
    const id = hidden("testimonial", t.id);
    const editor = can(c, "editor");
    const source = safeLink(t.sourceUrl);
    const mediaForm = (kind: "photo" | "video") =>
        html`<form method="post" action="/s/${s.slug}/t/${t.id}/media" enctype="multipart/form-data" class="gap">${csrfField(c)}${hidden("kind", kind)}<label for="${kind}-file">${t[kind] ? `Replace the ${kind}` : `Add a ${kind}`}</label><input id="${kind}-file" type="file" name="file" accept="${kind === "photo" ? "image/jpeg,image/png,image/webp" : "video/webm,video/mp4,video/quicktime"}" required><button type="submit" class="secondary">Upload</button></form>`;
    return layout(
        t.name,
        c,
        html`<div class="split">
        <div class="stack">
          <div class="card">
            ${who(t)}
            <p>${stars(t.rating)}</p>
            <p class="quote">${t.text}</p>
            ${t.video ? html`<video src="${t.video.url}" controls preload="metadata" playsinline></video><p class="small muted">${t.video.mime}, ${size(t.video.size)}${t.video.durationMs ? `, ${Math.round(t.video.durationMs / 1000)} s` : ""}</p>` : ""}
            ${t.edited ? html`<details><summary class="small">Original words</summary><p class="quote muted">${t.originalText}</p></details>` : ""}
            <p class="small muted">Given ${day(t.givenAt)} · ${t.source}${t.email ? ` · ${t.email}` : ""}${source ? html` · <a href="${source}" rel="noopener noreferrer nofollow" target="_blank">source</a>` : ""}</p>
          </div>
          ${
              editor
                  ? html`<div class="card"><h2>Text shown on walls</h2>
            ${opForm(c, "updateTestimonial", back, html`${id}<label for="display">Fix a typo or shorten it; the customer's original words are kept.</label><textarea id="display" name="displayText" maxlength="5000">${t.text}</textarea>`, "Save text")}
            ${t.edited ? opForm(c, "updateTestimonial", back, html`${id}${hidden("displayText", "")}`, "Show the original again", "inline") : ""}
            <p class="small muted">Edited text should still say what the customer meant. Ask them again (below) if you changed it a lot.</p></div>
          <div class="card"><h2>Tags, feature and link</h2>
            ${opForm(c, "updateTestimonial", back, html`${id}<label for="tags">Tags, comma-separated</label><input id="tags" type="text" name="tags" value="${t.tags.join(", ")}">${checkbox("featured", t.featured, "Featured: shown first")}<label for="source">Where it was said (http or https link)</label><input id="source" type="url" name="sourceUrl" value="${t.sourceUrl ?? ""}">`, "Save")}</div>
          <div class="card"><h2>Photo and video</h2>
            ${mediaForm("photo")}${t.photo ? opForm(c, "removeMedia", back, html`${id}${hidden("kind", "photo")}`, "Delete the photo", "inline") : ""}
            ${mediaForm("video")}${t.video ? opForm(c, "removeMedia", back, html`${id}${hidden("kind", "video")}`, "Delete the video", "inline") : ""}
          </div>`
                  : ""
          }
        </div>
        <div class="stack">
          <div class="card"><h2>Status</h2>
            <p>${badge(t.status)} ${t.published ? "Shown on walls, embeds and exports." : "Not shown anywhere public."}</p>
            ${quickActions(c, t, back)}
          </div>
          <div class="card"><h2>Permission to publish</h2>
            <p>${badge(t.consent.state, consentLabel[t.consent.state])}${t.consent.at ? html` <span class="small muted">${t.consent.at.slice(0, 16).replace("T", " ")} UTC</span>` : ""}</p>
            ${t.consent.text ? html`<p class="small quote">${t.consent.text}</p>` : ""}
            ${t.permissionRequestedAt ? html`<p class="small muted">Asked again by email on ${day(t.permissionRequestedAt)}.</p>` : ""}
            ${editor && t.email ? opForm(c, "requestPermission", back, id, "Ask the customer by email", "") : ""}
            ${editor && t.consent.state !== "withdrawn" ? opForm(c, "recordConsent", back, html`${id}<label for="note">Or record how you got permission</label><input id="note" type="text" name="note" maxlength="500" required placeholder="They said yes in a reply on 2 March">`, "Record permission", "") : ""}
          </div>
          ${editor ? html`<div class="card"><h2>Delete</h2><p class="small">Deletes the testimonial, its photo and video files, and any unsent emails about it.</p><p><a class="button secondary" href="/s/${s.slug}/t/${t.id}/delete">Delete…</a></p></div>` : ""}
        </div></div>`,
        "inbox",
    );
}

export function deletePreviewPage(
    c: Chrome,
    title: string,
    items: string[],
    op: string,
    params: Record<string, unknown>,
    back: string,
    done: string,
): string {
    return layout(
        title,
        c,
        html`<div class="narrow stack"><h1>${title}</h1>
        <div class="warning"><p>This can't be undone. These go for good, from the database and the disk:</p>
        <ul>${items.map((i) => html`<li>${i}</li>`)}</ul>
        <p class="small">Backups made before now still hold this data; a restore from one deletes it again.</p></div>
        ${opForm(
            c,
            op,
            done,
            Object.entries(params).map(([k, v]) => hidden(k, v)),
            "Delete permanently",
        )}
        <p><a href="${back}">Cancel</a></p></div>`,
    );
}

export function newTestimonialPage(c: Chrome, s: J): string {
    return layout(
        "Add a testimonial",
        c,
        html`<div class="narrow stack"><h1>Add a testimonial</h1>
        <p class="muted small">For praise that came another way: an email, a review, a post. Add its photo or video on the next page.</p>
        <div class="card">${opForm(
            c,
            "createTestimonial",
            `/s/${s.slug}`,
            html`${hidden("space", s.slug)}
            <label for="n">Name</label><input id="n" type="text" name="name" required maxlength="120">
            <div class="row"><div><label for="ti">Job title</label><input id="ti" type="text" name="title" maxlength="120"></div><div><label for="co">Company</label><input id="co" type="text" name="company" maxlength="120"></div></div>
            <label for="tx">What they said</label><textarea id="tx" name="text" required maxlength="5000"></textarea>
            <div class="row"><div><label for="ra">Stars (1 to 5)</label><input id="ra" type="number" name="rating" min="1" max="5"></div><div><label for="gi">When</label><input id="gi" type="date" name="givenAt"></div></div>
            <label for="em">Their email (to ask for permission)</label><input id="em" type="email" name="email" maxlength="254">
            <label for="su">Where they said it (link)</label><input id="su" type="url" name="sourceUrl" maxlength="2000" placeholder="https://">
            <label for="tg">Tags, comma-separated</label><input id="tg" type="text" name="tags">
            <label for="cn">How you have permission to publish it (leave empty to ask them later)</label><input id="cn" type="text" name="consentNote" maxlength="500">`,
            "Add",
        )}</div></div>`,
        "new",
    );
}

export function importPage(
    c: Chrome,
    s: J,
    o: { result?: J; error?: string; values?: Record<string, string>; dryRun?: boolean } = {},
): string {
    const v = o.values ?? {};
    const options = (confirm: boolean) => html`${csrfField(c)}
        <label for="source">Exported from</label><select id="source" name="source">${[
            ["senja", "Senja"],
            ["testimonialto", "Testimonial.to"],
            ["csv", "Another tool or a spreadsheet"],
        ].map(
            ([value, label]) =>
                html`<option value="${value}" ${v.source === value ? new Html("selected") : ""}>${label}</option>`,
        )}</select>
        <label for="map">Columns (optional), such as <code>name=Full name, text=Review</code></label><input id="map" type="text" name="map" value="${v.map ?? ""}">
        <label for="cn">How you have permission to publish them (optional)</label><input id="cn" type="text" name="consentNote" maxlength="500" value="${v.consentNote ?? ""}" placeholder="Collected with a publishing consent on Senja">
        ${checkbox("approve", v.approve === "true", "Approve them at once (needs the permission note)")}
        ${confirm ? html`${hidden("confirm", "1")}<textarea name="csv" hidden>${v.csv ?? ""}</textarea>` : ""}`;
    const r = o.result;
    return layout(
        "Import",
        c,
        html`<div class="narrow stack"><h1>Import testimonials</h1>
        <p class="muted small">From a CSV export of Senja or Testimonial.to, or any spreadsheet saved as CSV with a name and a text column. You see what would be imported before anything is.</p>
        ${o.error ? html`<p class="error">${o.error}</p>` : ""}
        ${
            r
                ? html`<div class="card"><h2>${o.dryRun ? "Dry run: nothing imported yet" : "Imported"}</h2>
            <p>${r.rows} row(s): ${r.created} ${o.dryRun ? "to import" : "imported"}, ${r.skipped} imported before, ${r.invalid.length} invalid.</p>
            <div class="table"><table><tr><th>Field</th><th>Column</th></tr>${Object.entries(r.columns).map(([field, column]) => html`<tr><td>${field}</td><td>${column ?? html`<span class="muted">none</span>`}</td></tr>`)}</table></div>
            ${r.unmappedColumns.length ? html`<p class="small">Columns left out: ${r.unmappedColumns.join(", ")}</p>` : ""}
            ${r.notImported.videos + r.notImported.photos > 0 ? html`<p class="small warning">${r.notImported.videos} video link(s) and ${r.notImported.photos} photo link(s) are not downloaded. Add those files on each testimonial's page.</p>` : ""}
            ${r.invalid.length ? html`<p class="small">Invalid rows:</p><ul class="small">${r.invalid.map((p: J) => html`<li>Row ${p.row}: ${p.error}</li>`)}</ul>` : ""}
            ${r.warnings.length ? html`<p class="small">Warnings:</p><ul class="small">${r.warnings.map((p: J) => html`<li>Row ${p.row}: ${p.error}</li>`)}</ul>` : ""}
            ${o.dryRun && r.created > 0 ? html`<form method="post" action="/s/${s.slug}/import" enctype="multipart/form-data">${options(true)}<button type="submit">Import ${r.created} testimonial(s)</button></form>` : ""}
            ${!o.dryRun ? html`<p><a href="/s/${s.slug}?status=${v.approve === "true" ? "approved" : "pending"}">See them in the inbox</a></p>` : ""}</div>`
                : ""
        }
        <form method="post" action="/s/${s.slug}/import" enctype="multipart/form-data" class="card">${options(false)}
          <label for="file">CSV file</label><input id="file" type="file" name="file" accept=".csv,text/csv" required>
          <button type="submit">Check the file</button></form></div>`,
        "import",
    );
}

/** The HTML a site pastes to show the wall in an iframe that sizes itself. */
export function embedSnippet(baseUrl: string, slug: string, src: string, title: string): string {
    const origin = new URL(baseUrl).origin;
    const id = `praisewall-${slug}`;
    return `<iframe id="${id}" src="${src.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}" title="${title.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}" loading="lazy" referrerpolicy="strict-origin-when-cross-origin" style="width:100%;height:600px;border:0"></iframe>
<script>
addEventListener("message", (e) => {
  const frame = document.getElementById(${JSON.stringify(id)});
  if (!frame || e.origin !== ${JSON.stringify(origin)} || e.source !== frame.contentWindow) return;
  const d = e.data;
  if (d && d.type === "praisewall:height" && Number.isFinite(d.height))
    frame.style.height = Math.min(Math.max(d.height, 80), 20000) + "px";
});
</script>`;
}

export function sharePage(
    c: Chrome,
    s: J,
    o: {
        layout: string;
        theme: string;
        tag: string;
        featured: boolean;
        origin: string;
        src: string;
        snippet: string;
    },
): string {
    const base = `/s/${s.slug}`;
    const exportQuery = `layout=${o.layout}&theme=${o.theme}${o.tag ? `&tag=${encodeURIComponent(o.tag)}` : ""}${o.featured ? "&featured=true" : ""}`;
    return layout(
        "Collect and share",
        c,
        html`<h1>Collect and share</h1>
        <div class="grid">
          <div class="card"><h2>Collection page</h2><p>Send this link to customers:</p><p><a class="key" href="${s.links.collect}">${s.links.collect}</a></p></div>
          <div class="card"><h2>Wall</h2>${s.publicWall ? html`<p>Every approved testimonial, on a page of its own:</p><p><a class="key" href="${s.links.wall}">${s.links.wall}</a></p>` : html`<p class="muted">The public wall and embeds are off (Settings).</p>`}</div>
        </div>
        <h2>Embed on your site</h2>
        <form method="get" action="${base}/share" class="row card small">
          <div><label for="layout">Layout</label><select id="layout" name="layout">${["grid", "carousel", "single"].map((l) => html`<option ${l === o.layout ? new Html("selected") : ""}>${l}</option>`)}</select></div>
          <div><label for="theme">Colours</label><select id="theme" name="theme">${["auto", "light", "dark"].map((t) => html`<option ${t === o.theme ? new Html("selected") : ""}>${t}</option>`)}</select></div>
          <div><label for="tag">Tag</label><input id="tag" type="text" name="tag" value="${o.tag}"></div>
          <div><label for="origin">Your site</label><select id="origin" name="origin">${s.embedOrigins.map((x: string) => html`<option ${x === o.origin ? new Html("selected") : ""}>${x}</option>`)}</select></div>
          <div>${checkbox("featured", o.featured, "Featured only")}</div>
          <div><button type="submit" class="secondary">Update</button></div>
        </form>
        ${
            s.embedOrigins.length === 0
                ? html`<p class="warning gap">No site may embed this space yet. Add your site's address (such as https://www.example.com) under <a href="${base}/settings">Settings</a>; browsers then refuse to show the wall inside any other site.</p>`
                : html`<p class="small muted gap">Paste this into your page. The iframe runs only this server's own script, which tells your page its height; the few lines after it set the height and accept messages only from this server.</p>
        <textarea class="code" readonly aria-label="Embed code">${o.snippet}</textarea>`
        }
        ${s.publicWall ? html`<h2>Preview</h2><iframe class="preview" src="${o.src}" title="Preview of the wall"></iframe>` : ""}
        <h2>Static export</h2>
        <p class="small muted">For a static site, or for search engines: the approved testimonials as HTML (with schema.org Review markup and its own styles, no script) or as JSON. Photos and videos stay on this server.</p>
        <p><a class="button secondary" href="${base}/export.html?${exportQuery}">Download HTML</a> <a class="button secondary" href="${base}/export.json?${exportQuery}">Download JSON</a></p>`,
        "share",
    );
}

export function settingsPage(c: Chrome, s: J): string {
    const back = `/s/${s.slug}/settings`;
    const owner = can(c, "owner");
    const f = (field: Html) => (owner ? field : html`<fieldset disabled>${field}</fieldset>`);
    return layout(
        "Settings",
        c,
        html`<div class="narrow stack"><h1>Settings</h1>${owner ? "" : html`<p class="muted">Only owners can change these.</p>`}
        <div class="card">${opForm(
            c,
            "updateSpace",
            back,
            f(html`${hidden("space", s.slug)}
            <label for="name">Product name</label><input id="name" type="text" name="name" required maxlength="80" value="${s.name}">
            <label for="headline">Collection page heading</label><input id="headline" type="text" name="headline" required maxlength="160" value="${s.headline}">
            <label for="prompt">Questions to answer</label><textarea id="prompt" name="prompt" maxlength="2000">${s.prompt}</textarea>
            <label for="thanks">Thank-you message</label><textarea id="thanks" name="thanks" maxlength="1000">${s.thanks}</textarea>
            <label for="accent">Accent colour</label><input id="accent" type="color" name="accent" value="${s.accent}">
            ${checkbox("collectPhoto", s.collectPhoto, "Ask for a photo")}
            ${checkbox("collectVideo", s.collectVideo, "Allow a video, recorded in the browser or uploaded")}
            ${checkbox("confirmEmail", s.confirmEmail, "Ask for an email address and confirm it before a testimonial reaches the inbox")}
            ${checkbox("publicWall", s.publicWall, "Public wall and embeds")}
            <label for="origins">Sites that may embed the wall, one per line</label><textarea id="origins" name="embedOrigins" placeholder="https://www.example.com">${s.embedOrigins.join("\n")}</textarea>`),
            "Save settings",
        )}</div>
        ${
            owner
                ? html`<div class="card"><h2>Logo</h2>${s.logoUrl ? html`<p><img class="logo" src="${s.logoUrl}" alt="Current logo"></p>${opForm(c, "removeLogo", back, hidden("space", s.slug), "Remove the logo", "inline")}` : ""}
        <form method="post" action="/s/${s.slug}/logo" enctype="multipart/form-data">${csrfField(c)}<label for="logo">JPEG, PNG or WebP</label><input id="logo" type="file" name="file" accept="image/jpeg,image/png,image/webp" required><button type="submit" class="secondary">Upload</button></form></div>
        <div class="card"><h2>Delete this space</h2><p class="small">With every testimonial, photo and video in it.</p><p><a class="button secondary" href="/s/${s.slug}/delete">Delete…</a></p></div>`
                : ""
        }</div>`,
        "settings",
    );
}

export function membersPage(c: Chrome, s: J, members: J[]): string {
    const back = `/s/${s.slug}/members`;
    const owner = can(c, "owner");
    return layout(
        "Members",
        c,
        html`<h1>Members</h1>
        <p class="muted small">Viewers read the inbox; editors also approve, edit, import and delete testimonials; owners also change settings and members.</p>
        <div class="table"><table><tr><th>Person</th><th>Role</th><th>Signs in with</th><th></th></tr>
        ${members.map((m) => html`<tr><td>${m.name ? `${m.name} · ` : ""}${m.email}</td><td>${owner ? opForm(c, "setMember", back, html`${hidden("space", s.slug)}${hidden("email", m.email)}<select name="role" aria-label="Role">${["owner", "editor", "viewer"].map((r) => html`<option ${r === m.role ? new Html("selected") : ""}>${r}</option>`)}</select>`, "Change", "inline") : m.role}</td><td>${m.signIn}</td><td>${owner ? opForm(c, "removeMember", back, html`${hidden("space", s.slug)}${hidden("user", m.userId)}`, "Remove", "inline") : ""}</td></tr>`)}
        </table></div>
        ${can(c, "editor") ? html`<h2>Your emails</h2><div class="card narrow">${opForm(c, "updateMembership", back, html`${hidden("space", s.slug)}${checkbox("inboxEmails", s.inboxEmails, "Email me when a testimonial arrives")}<p class="muted small">At most one email an hour for this space, with a link to the inbox. Nothing a customer wrote is in it.</p>`, "Save")}</div>` : ""}
        ${owner ? html`<h2>Add someone</h2><div class="card narrow">${opForm(c, "setMember", back, html`${hidden("space", s.slug)}<label for="m-email">Email</label><input id="m-email" type="email" name="email" required><label for="m-role">Role</label><select id="m-role" name="role"><option>viewer</option><option>editor</option><option>owner</option></select><p class="muted small">People without an account get an email with a one-time sign-in link.</p>`, "Add")}</div>` : ""}`,
        "members",
    );
}

// --- account and admin ---------------------------------------------------------------------------

export function accountPage(c: Chrome, me: J, tokens: J[]): string {
    return layout(
        "Account",
        c,
        html`<h1>Account</h1><p>${me.user.email}${me.user.name ? ` · ${me.user.name}` : ""} · signs in with ${me.user.signIn}</p>
        <h2>Password and authenticator app</h2>
        <div class="card narrow"><p class="small">${me.user.signIn === "email link" ? "Set a password and an authenticator app (TOTP). After that, email sign-in links stop working for you." : "Change your password and authenticator app."}</p>
        ${opForm(c, "beginTotp", "/account", "", "Start")}</div>
        <h2>API tokens</h2>
        <p class="muted small">For the praisewall CLI and the MCP server: <code>PRAISEWALL_URL</code> and <code>PRAISEWALL_TOKEN</code>. A token can do what you can do.</p>
        <div class="table"><table><tr><th>Label</th><th>Created</th><th>Last used</th><th></th></tr>
        ${tokens.map((t) => html`<tr><td>${t.label}</td><td>${day(t.createdAt)}</td><td>${day(t.lastUsedAt)}</td><td>${opForm(c, "revokeApiToken", "/account", hidden("token", t.id), "Revoke", "inline")}</td></tr>`)}
        </table></div>
        <div class="card narrow gap">${opForm(c, "createApiToken", "/account", html`<label for="label">Label</label><input id="label" type="text" name="label" required maxlength="80" placeholder="Laptop CLI">`, "Create token")}</div>`,
        "account",
    );
}

export function totpPage(
    c: Chrome,
    secret: string,
    otpauth: string,
    error: string | null,
    hasPassword: boolean,
): string {
    return layout(
        "Authenticator",
        c,
        html`<div class="narrow stack"><h1>Password and authenticator app</h1>${error ? html`<p class="error">${error}</p>` : ""}
        <p>Add this secret to your authenticator app (or open the otpauth link on the device that has it):</p>
        <p><span class="key">${secret}</span></p><p class="small"><a href="${otpauth}">${otpauth}</a></p>
        <form method="post" action="/do" class="card">${csrfField(c)}${hidden("_op", "finishTotp")}${hidden("_back", "/account")}${hidden("_secret", secret)}${hidden("_otpauth", otpauth)}
          ${hasPassword ? html`<label for="cur">Current password</label><input id="cur" type="password" name="currentPassword" autocomplete="current-password" required>` : ""}
          <label for="pw">New password (at least 12 characters)</label><input id="pw" type="password" name="password" autocomplete="new-password" minlength="12" required>
          <label for="cd">Code from the app</label><input id="cd" type="text" name="code" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code" required>
          <button type="submit">Save</button></form></div>`,
        "account",
    );
}

export function tokenPage(c: Chrome, token: string): string {
    return layout(
        "API token",
        c,
        html`<div class="narrow stack"><h1>API token</h1><p>Copy it now: it is not shown again.</p><p><span class="key">${token}</span></p><p><a href="/account">Back</a></p></div>`,
        "account",
    );
}

export function adminPage(c: Chrome, users: J[]): string {
    return layout(
        "Admin",
        c,
        html`<h1>Accounts</h1><p class="small"><a href="/admin/audit">Audit log</a></p>
        <div class="table"><table><tr><th>Person</th><th>Signs in with</th><th>Admin</th><th>Status</th><th></th></tr>
        ${users.map(
            (
                u,
            ) => html`<tr><td>${u.name ? `${u.name} · ` : ""}${u.email}</td><td>${u.signIn}</td><td>${u.admin ? "yes" : ""}</td><td>${u.disabled ? "disabled" : "active"}</td>
        <td>${c.user?.email === u.email ? "" : opForm(c, "updateUser", "/admin", html`${hidden("user", u.id)}${hidden("disabled", u.disabled ? "false" : "true")}`, u.disabled ? "Enable" : "Disable", "inline")}</td></tr>`,
        )}
        </table></div>
        <h2>Invite someone</h2><div class="card narrow">${opForm(c, "createUser", "/admin", html`<label for="u-email">Email</label><input id="u-email" type="email" name="email" required><label for="u-name">Name</label><input id="u-name" type="text" name="name">${checkbox("admin", false, "Admin (creates spaces, manages accounts)")}`, "Invite")}</div>`,
        "admin",
    );
}

export function auditPage(c: Chrome, entries: J[]): string {
    return layout(
        "Audit log",
        c,
        html`<h1>Audit log</h1><div class="table"><table><tr><th>When</th><th>Who</th><th>What</th><th>Subject</th><th>Detail</th></tr>
        ${entries.map((e) => html`<tr><td class="small">${e.at.replace("T", " ").slice(0, 19)}</td><td>${e.actor}</td><td>${e.action}</td><td>${e.subject}</td><td class="small"><code>${e.detail}</code></td></tr>`)}
        </table></div>`,
        "admin",
    );
}

// --- public pages: the collection form, links sent to customers, walls -----------------------------

function publicPage(
    title: string,
    siteName: string,
    space: J,
    body: Html,
    script?: string,
): string {
    return document(
        title,
        siteName,
        html`<main class="public">
        <header class="who gap">${space.logoUrl ? html`<img class="logo" src="${space.logoUrl}" alt="${space.name}">` : html`<strong>${space.name}</strong>`}</header>
        ${body}
        </main>`,
        { theme: space.slug, bodyClass: "brand-accent", ...(script ? { script } : {}) },
    );
}

export function collectPage(
    siteName: string,
    form: J,
    values: Record<string, string>,
    error: string | null,
): string {
    const s = form.space;
    const limits = form.limits;
    const v = (k: string) => values[k] ?? "";
    const mb = (n: number) => Math.floor(n / 1048576);
    return publicPage(
        s.headline,
        siteName,
        s,
        html`<h1>${s.headline}</h1>
        ${s.prompt ? html`<p class="pre muted">${s.prompt}</p>` : ""}
        ${error ? html`<p class="error" role="alert">${error}</p>` : ""}
        <form id="collect" method="post" action="/c/${s.slug}" enctype="multipart/form-data" class="card gap">
          ${hidden("formToken", form.formToken)}
          <div class="trap" aria-hidden="true"><label for="website">Leave this empty</label><input id="website" type="text" name="website" tabindex="-1" autocomplete="off"></div>
          <fieldset class="rating"><legend>How would you rate it?</legend><span class="star-row">${[5, 4, 3, 2, 1].map((n) => html`<input id="r${n}" type="radio" name="rating" value="${n}" ${v("rating") === String(n) ? new Html("checked") : ""}><label for="r${n}"><span aria-hidden="true">★</span><span class="vh">${n} star${n > 1 ? "s" : ""}</span></label>`)}</span></fieldset>
          <label for="text">Your testimonial${s.collectVideo ? " (or record a video below)" : ""}</label><textarea id="text" name="text" maxlength="${limits.textCharacters}">${v("text")}</textarea>
          ${
              s.collectVideo
                  ? html`<div class="gap"><div id="recorder" data-max-seconds="${limits.videoSeconds}" hidden>
              <button type="button" class="secondary" data-start>Record a video</button> <button type="button" class="danger" data-stop hidden>Stop</button>
              <p class="small muted" data-status aria-live="polite">Up to ${limits.videoSeconds} seconds, with your camera and microphone.</p>
              <video data-live muted playsinline autoplay hidden></video><video data-preview controls playsinline hidden></video>
            </div>
            <label for="video">${"Or choose a video file"} <span class="muted small">(MP4, WebM or MOV, up to ${limits.videoSeconds} seconds and ${mb(limits.videoBytes)} MB)</span></label><input id="video" type="file" name="video" accept="video/mp4,video/webm,video/quicktime"></div>`
                  : ""
          }
          <label for="name">Your name</label><input id="name" type="text" name="name" required maxlength="120" autocomplete="name" value="${v("name")}">
          <div class="row"><div><label for="title">Job title</label><input id="title" type="text" name="title" maxlength="120" autocomplete="organization-title" value="${v("title")}"></div>
          <div><label for="company">Company</label><input id="company" type="text" name="company" maxlength="120" autocomplete="organization" value="${v("company")}"></div></div>
          <label for="email">Email${s.confirmEmail ? " (we send a link to confirm it's you)" : " (optional, never shown)"}</label><input id="email" type="email" name="email" maxlength="254" autocomplete="email" ${s.confirmEmail ? new Html("required") : ""} value="${v("email")}">
          ${s.collectPhoto ? html`<label for="photo">Your photo <span class="muted small">(optional; JPEG, PNG or WebP up to ${mb(limits.photoBytes)} MB)</span></label><input id="photo" type="file" name="photo" accept="image/jpeg,image/png,image/webp">` : ""}
          <label class="check gap"><input type="checkbox" name="consent" value="true" required> <span>${form.consentText}</span></label>
          <button type="submit">Send</button>
        </form>
        ${changedMind(s)}`,
        s.collectVideo ? "collect.js" : undefined,
    );
}

const changedMind = (s: J) =>
    html`<p class="small muted gap">Sent a testimonial before and changed your mind? <a href="/c/${s.slug}/withdraw">Take it back</a>.</p>`;

/** Where a customer asks for a link to each testimonial they sent, to say no (or yes). */
export function withdrawPage(
    siteName: string,
    s: J,
    o: { sent?: string; email?: string; error?: string },
): string {
    return publicPage(
        "Changed your mind?",
        siteName,
        s,
        html`<div class="card gap stack"><h1>Changed your mind?</h1>
        ${
            o.sent !== undefined
                ? html`<p class="notice">${o.sent} Each link works for 30 days.</p>`
                : html`<p>Enter the email address you gave with your testimonial for ${s.name}. We email you a link to each testimonial sent from it, where you can read it as it appears and say whether ${s.name} may show it. If you say no, it comes off ${s.name}'s website at once.</p>
        <p class="small muted">Testimonials sent without an email address can't be found this way; ask ${s.name} instead.</p>
        ${o.error ? html`<p class="error" role="alert">${o.error}</p>` : ""}
        <form method="post" action="/c/${s.slug}/withdraw"><label for="email">Email</label><input id="email" type="email" name="email" required maxlength="254" autocomplete="email" value="${o.email ?? ""}"><button type="submit">Email me the links</button></form>`
        }</div>`,
    );
}

export function thanksPage(siteName: string, s: J, confirm: boolean): string {
    return publicPage(
        "Thank you",
        siteName,
        s,
        html`<div class="card gap"><h1>Thank you</h1><p class="pre">${s.thanks}</p>${confirm ? html`<p class="notice">We sent you an email: open the link in it to confirm it's you. Until then, nobody sees your testimonial.</p>` : ""}</div>
        ${changedMind(s)}`,
    );
}

export function customerLinkPage(siteName: string, s: J, o: { title: string; body: Html }): string {
    return publicPage(
        o.title,
        siteName,
        s,
        html`<div class="card gap stack"><h1>${o.title}</h1>${o.body}</div>`,
    );
}

export const plain = (text: string) => html`<p>${text}</p>`;

/** The confirmation link lands here and confirms only on a button press, so mail scanners can't. */
export function confirmBody(token: string): Html {
    return html`<p>Press the button to confirm that the testimonial is from you.</p><form method="post" action="/confirm">${hidden("token", token)}<button type="submit">Confirm it's from me</button></form>`;
}

/** What a customer sees when asked for permission: the testimonial exactly as it would appear. */
export function permissionBody(token: string, t: J, consentText: string): Html {
    return html`<p>Here is your testimonial as it would appear on the site and in marketing:</p>
    <blockquote class="card"><p class="quote">${t.text}</p><p class="small"><strong>${t.name}</strong>${role(t) ? `, ${role(t)}` : ""}${t.photo ? " · with your photo" : ""}${t.video ? " · with your video" : ""}</p></blockquote>
    <p class="small">${consentText}</p>
    <form method="post" action="/permission">${hidden("token", token)}${hidden("answer", "yes")}<button type="submit">Yes, you may publish it</button></form>
    <form method="post" action="/permission">${hidden("token", token)}${hidden("answer", "no")}<button type="submit" class="secondary">No, please don't</button></form>`;
}

export function wallPage(
    siteName: string,
    d: WallData,
    o: { layout: Layout; theme: Theme },
): string {
    return document(
        `What customers say about ${d.space.name}`,
        siteName,
        html`<main class="wide">
        <header class="who gap">${d.space.logoUrl ? html`<img class="logo" src="${d.space.logoUrl}" alt="">` : ""}<h1>What customers say about ${d.space.name}</h1></header>
        ${d.rating.count > 0 ? html`<p class="muted">${stars(Math.round(d.rating.average ?? 0))} ${d.rating.average} from ${d.rating.count} rating${d.rating.count === 1 ? "" : "s"}</p>` : ""}
        ${wallMarkup(d, o)}
        </main>`,
        {
            theme: d.space.slug,
            head: html`<script type="application/ld+json">${scriptJson(jsonLd(d))}</script>`,
        },
    );
}

/** The iframe embed: no app stylesheet chrome, a transparent page, and the height reporter. */
export function embedPage(
    d: WallData,
    o: { layout: Layout; theme: Theme; parentOrigin: string | null },
): string {
    return `<!doctype html>${html`<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>What customers say about ${d.space.name}</title>
<link rel="stylesheet" href="/static/wall.css"><link rel="stylesheet" href="/theme/${d.space.slug}.css">
<script src="/static/embed.js" defer></script>
<script type="application/ld+json">${scriptJson(jsonLd(d))}</script>
</head>
<body class="embed"${o.parentOrigin ? html` data-parent-origin="${o.parentOrigin}"` : ""}>
${wallMarkup(d, o)}
</body>
</html>`}`;
}
