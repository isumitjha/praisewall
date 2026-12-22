import { createHash } from "node:crypto";
import {
    actor,
    audit,
    type Ctx,
    line,
    type P,
    space,
    tagNames,
    text,
    type Viewer,
    webLink,
} from "../core/context.ts";
import { ApiError, badRequest } from "../errors.ts";
import { normalizeEmail } from "../text.ts";

// Imports testimonials from a CSV file: an export from Senja or Testimonial.to, or any sheet.
// Column names are matched loosely (case, spaces and underscores don't matter) because neither
// tool documents its export's columns one by one; `map` names a column for any field, and the
// report says which column each field came from and which columns were left out.

/** Parses CSV (RFC 4180): quoted fields, doubled quotes, commas and line breaks inside quotes. */
export function parseCsv(input: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = "";
    let quoted = false;
    let fieldStarted = false;
    const s = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
    const endRow = () => {
        row.push(field);
        if (row.some((f) => f !== "")) rows.push(row);
        row = [];
        field = "";
        fieldStarted = false;
    };
    for (let i = 0; i < s.length; i++) {
        const c = s[i] as string;
        if (quoted) {
            if (c === '"') {
                if (s[i + 1] === '"') {
                    field += '"';
                    i++;
                } else quoted = false;
            } else field += c;
        } else if (c === '"' && !fieldStarted) {
            quoted = true;
            fieldStarted = true;
        } else if (c === ",") {
            row.push(field);
            field = "";
            fieldStarted = false;
        } else if (c === "\n" || c === "\r") {
            if (c === "\r" && s[i + 1] === "\n") i++;
            endRow();
        } else {
            field += c;
            fieldStarted = true;
        }
    }
    if (field !== "" || row.length > 0) endRow();
    return rows;
}

export const SOURCES = ["senja", "testimonialto", "csv"] as const;
export type Source = (typeof SOURCES)[number];

export const FIELDS = [
    "name",
    "text",
    "email",
    "title",
    "company",
    "rating",
    "date",
    "sourceUrl",
    "tags",
    "id",
    "video",
    "photo",
] as const;
type Field = (typeof FIELDS)[number];

const key = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, "");

// The first column whose name matches wins. Generic names come last.
const ALIASES: Record<Source, Partial<Record<Field, string[]>>> = {
    senja: {
        name: ["customer name", "customername", "author name", "name"],
        text: ["text", "testimonial", "content", "review"],
        email: ["customer email", "email"],
        title: ["customer tagline", "tagline", "job title", "role"],
        company: ["customer company", "company", "company name"],
        rating: ["rating", "stars"],
        date: ["date", "created at", "createdat", "submitted at"],
        sourceUrl: ["url", "link", "source url", "integration url"],
        tags: ["tags", "tag"],
        id: ["id", "testimonial id"],
        video: ["video", "video url"],
        photo: ["customer avatar", "avatar", "photo"],
    },
    testimonialto: {
        name: ["name", "full name"],
        text: ["testimonial", "text", "feedback", "message"],
        email: ["email", "email address"],
        title: ["job title", "title and company", "position", "role"],
        company: ["company", "company name"],
        rating: ["rating", "stars", "star rating"],
        date: ["date", "submitted at", "created at", "submitted"],
        sourceUrl: ["link", "url", "source url"],
        tags: ["tags"],
        id: ["id", "testimonial id"],
        video: ["video", "video url", "video link"],
        photo: ["avatar", "photo", "image"],
    },
    csv: {
        name: ["name", "author", "customer"],
        text: ["text", "testimonial", "quote", "review", "body"],
        email: ["email"],
        title: ["title", "job title", "role", "position"],
        company: ["company", "organization", "organisation"],
        rating: ["rating", "stars"],
        date: ["date", "given at", "created at"],
        sourceUrl: ["source url", "source", "url", "link"],
        tags: ["tags"],
        id: ["id"],
        video: ["video", "video url"],
        photo: ["photo", "avatar", "image"],
    },
};

/** "name=Full name, text=What they said" as field-to-column choices. */
function parseMap(value: unknown): Partial<Record<Field, string>> {
    const out: Partial<Record<Field, string>> = {};
    for (const part of String(value ?? "").split(/[,;]/)) {
        if (part.trim() === "") continue;
        const at = part.indexOf("=");
        const field = part.slice(0, at).trim() as Field;
        if (at < 1 || !FIELDS.includes(field))
            throw badRequest(
                `map: "${part.trim().slice(0, 60)}" is not field=column (fields: ${FIELDS.join(", ")})`,
            );
        out[field] = part.slice(at + 1).trim();
    }
    return out;
}

/** A rating from 1 to 5: "4", "4.6", "4/5" or "★★★★". */
export function parseRating(value: string): number | null {
    const v = value.trim();
    if (v === "") return null;
    if (/^★+☆*$/.test(v)) return Math.min(5, [...v].filter((c) => c === "★").length);
    const m = /^(\d+(?:\.\d+)?)(?:\s*\/\s*(\d+))?$/.exec(v);
    if (!m) return null;
    const out = Number(m[2]) ? (Number(m[1]) / Number(m[2])) * 5 : Number(m[1]);
    const n = Math.round(out);
    return n >= 1 && n <= 5 ? n : null;
}

/**
 * A date: ISO (2026-03-02, with or without a time) or written with a month name ("March 2,
 * 2026"). Numeric dates such as 03/02/2026 mean different days in different countries, so
 * they are not guessed.
 */
export function parseDate(value: string): number | null {
    const v = value.trim();
    const iso =
        /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/.exec(
            v,
        );
    if (iso) {
        // A time without a zone is read as UTC, so the result doesn't depend on the server.
        const ms = Date.parse(iso[2] ? `${iso[1]}T${iso[2]}${iso[3] ?? "Z"}` : (iso[1] as string));
        return Number.isFinite(ms) ? ms : null;
    }
    if (!/[a-z]{3}/i.test(v)) return null;
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : null;
}

interface Problem {
    row: number;
    error: string;
}

/**
 * Imports the rows of a CSV file into a space as pending testimonials (or approved ones, when
 * the caller says how they have permission). A dry run reads, checks and counts everything, and
 * changes nothing. Running it again skips rows imported before.
 */
export function importCsv(ctx: Ctx, v: Viewer, p: P) {
    const s = space(ctx, v, p.space, "editor");
    const source = ((p.source as string | undefined) ?? "csv") as Source;
    const rows = parseCsv(String(p.csv ?? ""));
    const header = rows.shift();
    if (header === undefined) throw badRequest("the CSV file is empty");
    if (rows.length > 10_000) throw badRequest("import at most 10,000 rows at a time");
    if (header.length > 200) throw badRequest("the CSV file has more than 200 columns");
    const chosen = parseMap(p.map);
    const columns: Partial<Record<Field, string | null>> = {};
    const index: Partial<Record<Field, number>> = {};
    for (const field of FIELDS) {
        const wanted =
            chosen[field] !== undefined ? [chosen[field]] : (ALIASES[source][field] ?? []);
        let found = -1;
        for (const name of wanted) {
            found = header.findIndex((h) => key(h) === key(name as string));
            if (found >= 0) break;
        }
        if (chosen[field] !== undefined && found < 0)
            throw badRequest(`map: there is no column called "${chosen[field]}"`);
        columns[field] = found >= 0 ? (header[found] as string) : null;
        if (found >= 0) index[field] = found;
    }
    if (index.name === undefined || index.text === undefined)
        throw badRequest(
            `couldn't find the name and text columns; name them with map, such as name=Full name,text=Testimonial (columns: ${header.join(", ").slice(0, 300)})`,
        );
    const used = new Set(Object.values(index));
    const consentNote =
        p.consentNote === undefined ? "" : line(p.consentNote, "consentNote", 0, 500);
    if (p.approve === true && consentNote === "")
        throw badRequest(
            "say how you have permission to publish them (consentNote) to approve them",
        );
    const status = p.approve === true ? "approved" : "pending";
    const label = { senja: "Senja", testimonialto: "Testimonial.to", csv: "a CSV file" }[source];
    const report = {
        source,
        rows: rows.length,
        created: 0,
        skipped: 0,
        invalid: [] as Problem[],
        warnings: [] as Problem[],
        columns,
        unmappedColumns: header.filter((_h, i) => !used.has(i)),
        notImported: { videos: 0, photos: 0 },
    };
    const now = ctx.now();
    rows.forEach((cells, i) => {
        const rowNumber = i + 2;
        const cell = (f: Field) => (index[f] === undefined ? "" : (cells[index[f]] ?? "").trim());
        try {
            const name = line(cell("name"), "name", 1, 120);
            const words = text(cell("text"), "text", 5000);
            if (words === "") throw badRequest("text is empty");
            const rating = parseRating(cell("rating"));
            if (cell("rating") !== "" && rating === null)
                report.warnings.push({
                    row: rowNumber,
                    error: `rating "${cell("rating").slice(0, 20)}" not understood; left out`,
                });
            const given = parseDate(cell("date"));
            if (cell("date") !== "" && given === null)
                report.warnings.push({
                    row: rowNumber,
                    error: `date "${cell("date").slice(0, 30)}" not understood; the import date is used`,
                });
            let url: string | null = null;
            try {
                url = webLink(cell("sourceUrl"), "sourceUrl");
            } catch {
                report.warnings.push({
                    row: rowNumber,
                    error: "source link is not an http or https link; left out",
                });
            }
            const address = cell("email") === "" ? null : normalizeEmail(cell("email"));
            if (cell("email") !== "" && address === null)
                report.warnings.push({
                    row: rowNumber,
                    error: "email is not a valid address; left out",
                });
            const tags = (() => {
                try {
                    return tagNames(cell("tags"));
                } catch {
                    report.warnings.push({
                        row: rowNumber,
                        error: "too many or too long tags; left out",
                    });
                    return [];
                }
            })();
            // Without an ID column, the same name, text and date count as the same testimonial.
            const external =
                cell("id") !== ""
                    ? cell("id").slice(0, 200)
                    : `sha256:${createHash("sha256")
                          .update(`${name}\u0000${words}\u0000${cell("date")}`)
                          .digest("hex")
                          .slice(0, 32)}`;
            if (
                ctx.db.get(
                    "SELECT 1 FROM testimonials WHERE space_id = $s AND source = $src AND external_id = $e",
                    { s: s.id, src: `import:${source}`, e: external },
                )
            ) {
                report.skipped++;
                return;
            }
            const id = ctx.db.run(
                `INSERT INTO testimonials (space_id, status, rating, name, title, company, email, text, consent, consent_at,
                    consent_text, source, source_url, external_id, given_at, created_at, updated_at)
                 VALUES ($s, $status, $rating, $name, $title, $company, $email, $text, $consent, $consentAt, $consentText,
                    $src, $url, $external, $given, $now, $now)`,
                {
                    s: s.id,
                    status,
                    rating,
                    name,
                    title: line(cell("title"), "title", 0, 120),
                    company: line(cell("company"), "company", 0, 120),
                    email: address,
                    text: words,
                    consent: consentNote === "" ? "none" : "given",
                    consentAt: consentNote === "" ? null : now,
                    consentText:
                        consentNote === ""
                            ? null
                            : `Imported from ${label} by ${actor(v).replace(/^user:/, "")}: ${consentNote}`,
                    src: `import:${source}`,
                    url,
                    external,
                    given: given ?? now,
                    now,
                },
            ).id;
            for (const tag of tags) {
                ctx.db.run("INSERT OR IGNORE INTO tags (space_id, name) VALUES ($s, $n)", {
                    s: s.id,
                    n: tag,
                });
                ctx.db.run(
                    "INSERT INTO testimonial_tags (testimonial_id, tag_id) SELECT $t, id FROM tags WHERE space_id = $s AND name = $n",
                    { t: id, s: s.id, n: tag },
                );
            }
            if (cell("video") !== "") report.notImported.videos++;
            if (cell("photo") !== "") report.notImported.photos++;
            report.created++;
        } catch (err) {
            if (!(err instanceof ApiError)) throw err;
            report.invalid.push({ row: rowNumber, error: err.message });
        }
    });
    if (report.invalid.length > 200) report.invalid.length = 200;
    if (report.warnings.length > 200) report.warnings.length = 200;
    audit(ctx, actor(v), "import.csv", s.id, {
        source,
        created: report.created,
        skipped: report.skipped,
        invalid: report.invalid.length,
    });
    return { import: report };
}
