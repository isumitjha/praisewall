import {
    type Ctx,
    type P,
    type SpaceRow,
    space,
    spaceBySlug,
    type Viewer,
} from "./core/context.ts";
import { logoUrl } from "./core/spaces.ts";
import { PUBLISHED, publicJson, type TestimonialRow } from "./core/testimonials.ts";
import { notFound } from "./errors.ts";
import { Html, html } from "./html.ts";
import { ipKey } from "./limits.ts";

// Walls: the hosted page, the iframe embed and the static export all draw published
// testimonials (approved, with permission) with the same markup and the same stylesheet.
// Nothing in them runs script except the embed's own height reporter.

export const LAYOUTS = ["grid", "carousel", "single"] as const;
export const THEMES = ["auto", "light", "dark"] as const;
export type Layout = (typeof LAYOUTS)[number];
export type Theme = (typeof THEMES)[number];

type Item = ReturnType<typeof publicJson>;

export interface WallData {
    space: { slug: string; name: string; accent: string; logoUrl: string | null };
    testimonials: Item[];
    rating: { average: number | null; count: number };
}

/**
 * Published testimonials of a space, featured first, newest first. The rating is the product's:
 * every published testimonial with stars counts, whichever of them this wall lists.
 */
export function wallData(ctx: Ctx, s: SpaceRow, p: P): WallData {
    const rows = ctx.db.all<TestimonialRow>(
        `SELECT t.* FROM testimonials t WHERE t.space_id = $s AND ${PUBLISHED}
           AND ($featured IS NULL OR t.featured = $featured)
           AND ($tag IS NULL OR EXISTS (SELECT 1 FROM testimonial_tags tt JOIN tags g ON g.id = tt.tag_id
                WHERE tt.testimonial_id = t.id AND g.name = $tag))
         ORDER BY t.featured DESC, t.given_at DESC, t.id DESC LIMIT $limit`,
        {
            s: s.id,
            featured: p.featured === true ? 1 : null,
            tag: typeof p.tag === "string" && p.tag !== "" ? p.tag.toLowerCase() : null,
            limit: (p.limit as number | undefined) ?? 50,
        },
    );
    const rated = ctx.db.get<{ average: number | null; count: number }>(
        `SELECT AVG(t.rating) AS average, COUNT(t.rating) AS count FROM testimonials t
         WHERE t.space_id = $s AND ${PUBLISHED}`,
        { s: s.id },
    ) as { average: number | null; count: number };
    return {
        space: { slug: s.slug, name: s.name, accent: s.accent, logoUrl: logoUrl(ctx, s) },
        testimonials: rows.map((t) => publicJson(ctx, t)),
        rating: {
            average: rated.average === null ? null : Math.round(rated.average * 10) / 10,
            count: rated.count,
        },
    };
}

/** The public wall of a space that has one. Anyone may read it. */
export function publicWall(ctx: Ctx, ip: string, slug: unknown, p: P): WallData {
    ctx.limiter.take("publicIp", ipKey(ip));
    const s = spaceBySlug(ctx, slug);
    if (s === undefined || s.public_wall !== 1) throw notFound("no such wall");
    return wallData(ctx, s, p);
}

export function getWall(ctx: Ctx, v: Viewer, p: P) {
    return publicWall(ctx, v.ip, p.space, p);
}

/** schema.org Product with its Reviews, as JSON-LD. */
export function jsonLd(d: WallData): Record<string, unknown> {
    const rating = (value: number) => ({
        "@type": "Rating",
        ratingValue: value,
        bestRating: 5,
        worstRating: 1,
    });
    return {
        "@context": "https://schema.org",
        "@type": "Product",
        name: d.space.name,
        ...(d.rating.count > 0
            ? {
                  aggregateRating: {
                      "@type": "AggregateRating",
                      ratingValue: d.rating.average,
                      ratingCount: d.rating.count,
                      bestRating: 5,
                      worstRating: 1,
                  },
              }
            : {}),
        review: d.testimonials.map((t) => ({
            "@type": "Review",
            author: { "@type": "Person", name: t.name },
            reviewBody: t.text,
            ...(t.givenAt ? { datePublished: t.givenAt.slice(0, 10) } : {}),
            ...(t.rating !== null ? { reviewRating: rating(t.rating) } : {}),
        })),
    };
}

/**
 * JSON inside a script element: "<", ">" and "&" are written as escapes, so no value can end
 * the element or start a comment, and line separators can't break older parsers.
 */
export function scriptJson(value: unknown): Html {
    return new Html(
        JSON.stringify(value)
            .replace(/</g, "\\u003c")
            .replace(/>/g, "\\u003e")
            .replace(/&/g, "\\u0026")
            .replace(/\u2028/g, "\\u2028")
            .replace(/\u2029/g, "\\u2029"),
    );
}

const stars = (n: number) => "★".repeat(n) + "☆".repeat(5 - n);

/** Only http and https links reach a page, whatever is stored. */
const safeLink = (url: string | null) => (url !== null && /^https?:\/\//i.test(url) ? url : null);

function card(t: Item): Html {
    const role = [t.title, t.company].filter(Boolean).join(", ");
    const source = safeLink(t.sourceUrl);
    return html`<li class="pw-card${t.featured ? " pw-featured" : ""}">
<div class="pw-head">${t.photo ? html`<img class="pw-photo" src="${t.photo.url}" alt="" width="48" height="48" loading="lazy">` : ""}<div><div class="pw-name">${t.name}</div>${role ? html`<div class="pw-role">${role}</div>` : ""}</div></div>
${t.rating !== null ? html`<p class="pw-stars" role="img" aria-label="Rated ${t.rating} out of 5">${stars(t.rating)}</p>` : ""}
${t.text ? html`<blockquote class="pw-text">${t.text}</blockquote>` : ""}
${t.video ? html`<video class="pw-video" src="${t.video.url}" controls preload="metadata" playsinline></video>` : ""}
${source ? html`<a class="pw-source" href="${source}" target="_blank" rel="nofollow noopener noreferrer ugc">See the original</a>` : ""}
</li>`;
}

export interface WallOptions {
    layout: Layout;
    theme: Theme;
    /** For a static export: the accent colour inline, since the page has no stylesheet of ours. */
    inlineAccent?: boolean;
}

export function wallMarkup(d: WallData, o: WallOptions): Html {
    const items = o.layout === "single" ? d.testimonials.slice(0, 1) : d.testimonials;
    const accent = /^#[0-9a-f]{6}$/.test(d.space.accent) ? d.space.accent : "#2b5fd9";
    return html`<section class="pw-wall pw-${o.layout}" data-theme="${o.theme}"${o.inlineAccent ? html` style="--pw-accent:${accent}"` : ""} aria-label="What customers say about ${d.space.name}">
${items.length === 0 ? html`<p class="pw-empty">No testimonials yet.</p>` : html`<ul class="pw-list"${o.layout === "carousel" ? html` tabindex="0"` : ""}>${items.map(card)}</ul>`}
</section>`;
}

const DARK =
    "--pw-fg:#ebe8e1;--pw-muted:#a29d92;--pw-line:#2e2c28;--pw-card:#1c1b18;--pw-star:#f2c14e";

/** The walls' only stylesheet: served by this server, and inlined into static exports. */
export const WALL_CSS = `.pw-wall{--pw-fg:#1d1c19;--pw-muted:#66615a;--pw-line:#e4dfd5;--pw-card:#fffefb;--pw-star:#c98a00;color:var(--pw-fg);font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;line-height:1.5;font-size:15px}
.pw-wall[data-theme=dark]{${DARK}}
@media (prefers-color-scheme:dark){.pw-wall[data-theme=auto]{${DARK}}}
.pw-wall *{box-sizing:border-box}
.pw-list{list-style:none;margin:0;padding:0}
.pw-grid .pw-list{columns:17rem;column-gap:1rem}
.pw-grid .pw-card{break-inside:avoid;margin:0 0 1rem}
.pw-carousel .pw-list{display:flex;gap:1rem;overflow-x:auto;scroll-snap-type:x mandatory;padding:0 0 .6rem}
.pw-carousel .pw-card{flex:0 0 min(22rem,85%);scroll-snap-align:start}
.pw-single .pw-card{max-width:40rem;margin:0 auto;font-size:1.08rem}
.pw-card{background:var(--pw-card);color:var(--pw-fg);border:1px solid var(--pw-line);border-top:3px solid var(--pw-accent,#2b5fd9);border-radius:14px;padding:1rem 1.1rem}
.pw-head{display:flex;gap:.7rem;align-items:center}
.pw-photo{width:48px;height:48px;border-radius:50%;object-fit:cover;flex:none}
.pw-name{font-weight:650;overflow-wrap:anywhere}
.pw-role{color:var(--pw-muted);font-size:.85rem;overflow-wrap:anywhere}
.pw-stars{color:var(--pw-star);letter-spacing:.12em;margin:.55rem 0 0}
.pw-text{margin:.5rem 0 0;white-space:pre-line;overflow-wrap:anywhere}
.pw-video{display:block;width:100%;border-radius:10px;margin-top:.6rem;background:#000}
.pw-source{display:inline-block;margin-top:.5rem;font-size:.8rem;color:var(--pw-muted)}
.pw-empty{color:var(--pw-muted)}
`;

/** A self-contained fragment for a static site: styles, the wall, and its schema.org data. */
export function staticHtml(d: WallData, o: Omit<WallOptions, "inlineAccent">): string {
    return `${html`<!-- What customers say about ${d.space.name}: exported from praisewall. Paste it into your page. -->
<style>
${new Html(WALL_CSS)}</style>
${wallMarkup(d, { ...o, inlineAccent: true })}
<script type="application/ld+json">${scriptJson(jsonLd(d))}</script>`}\n`;
}

/** The static export: the data as JSON, and the same as a fragment of HTML with JSON-LD. */
export function exportSpace(ctx: Ctx, v: Viewer, p: P) {
    const s = space(ctx, v, p.space, "viewer");
    const d = wallData(ctx, s, { ...p, limit: p.limit ?? 500 });
    const o = {
        layout: (p.layout as Layout | undefined) ?? "grid",
        theme: (p.theme as Theme | undefined) ?? "auto",
    };
    return { ...d, html: staticHtml(d, o), jsonLd: jsonLd(d) };
}
