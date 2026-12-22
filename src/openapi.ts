import { isChange, OPERATIONS, type Param } from "./operations.ts";

// openapi.json is generated from the operations table (`praisewall openapi`), and a test checks
// that the committed file matches.

type Schema = Record<string, unknown>;

const str = { type: "string" };
const int = { type: "integer" };
const bool = { type: "boolean" };
const nullable = (s: Schema) => ({ ...s, nullable: true });
const time = { type: "string", format: "date-time" };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const obj = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
    type: "object",
    properties,
    required,
});
const arr = (item: Schema) => ({ type: "array", items: item });
const list = (key: string, item: Schema) => obj({ [key]: arr(item) });

const FILE = obj({
    url: str,
    mime: str,
    size: int,
    width: nullable(int),
    height: nullable(int),
    durationMs: nullable(int),
});
const TESTIMONIAL = obj({
    id: int,
    space: str,
    status: { type: "string", enum: ["unconfirmed", "pending", "approved", "rejected"] },
    published: { type: "boolean", description: "Approved with permission: shown on walls" },
    featured: bool,
    rating: nullable(int),
    name: str,
    title: str,
    company: str,
    email: nullable(str),
    text: { type: "string", description: "What walls show" },
    originalText: { type: "string", description: "What the customer wrote, never changed" },
    edited: bool,
    photo: nullable(FILE),
    video: nullable(FILE),
    consent: obj({
        state: { type: "string", enum: ["none", "given", "withdrawn"] },
        at: nullable(time),
        text: {
            ...nullable(str),
            description: "The exact words agreed to, or how permission was got",
        },
    }),
    permissionRequestedAt: nullable(time),
    source: str,
    sourceUrl: nullable(str),
    tags: arr(str),
    givenAt: time,
    createdAt: time,
    updatedAt: time,
    link: str,
});
const PUBLIC_TESTIMONIAL = obj({
    id: int,
    rating: nullable(int),
    name: str,
    title: str,
    company: str,
    text: str,
    featured: bool,
    tags: arr(str),
    photo: nullable(obj({ url: str, width: nullable(int), height: nullable(int) })),
    video: nullable(obj({ url: str, mime: str })),
    sourceUrl: nullable(str),
    givenAt: time,
});
const WALL = {
    space: obj({ slug: str, name: str, accent: str, logoUrl: nullable(str) }),
    testimonials: arr(PUBLIC_TESTIMONIAL),
    rating: {
        ...obj({ average: nullable({ type: "number" }), count: int }),
        description: "Every published testimonial with stars in the space, whatever the filters",
    },
};
const SPACE = obj({
    slug: str,
    name: str,
    headline: str,
    prompt: str,
    thanks: str,
    accent: str,
    logoUrl: nullable(str),
    collectPhoto: bool,
    collectVideo: bool,
    confirmEmail: bool,
    publicWall: bool,
    embedOrigins: arr(str),
    role: str,
    inboxEmails: {
        ...bool,
        description: "Whether you get an email when a testimonial reaches the inbox",
    },
    counts: obj({ unconfirmed: int, pending: int, approved: int, rejected: int }),
    links: obj({ collect: str, wall: str, embed: str, inbox: str }),
    createdAt: time,
});
const USER = obj({
    id: int,
    email: str,
    name: str,
    admin: bool,
    disabled: bool,
    signIn: str,
    createdAt: time,
});
const MEMBER = obj({ userId: int, email: str, name: str, role: str, signIn: str, since: time });
const PROBLEM = obj({ row: int, error: str });

const SCHEMAS: Record<string, Schema> = {
    Error: obj({ error: str }),
    Health: obj({ status: str, name: str, version: str }),
    MeResult: obj({ user: USER, pendingTotp: bool }, ["user"]),
    CollectionForm: obj({
        space: obj({
            slug: str,
            name: str,
            headline: str,
            prompt: str,
            thanks: str,
            accent: str,
            logoUrl: nullable(str),
            collectPhoto: bool,
            collectVideo: bool,
            confirmEmail: bool,
        }),
        consentText: { type: "string", description: "Stored with each testimonial, as shown" },
        limits: obj({ textCharacters: int, photoBytes: int, videoBytes: int, videoSeconds: int }),
        formToken: str,
    }),
    Received: obj({ received: bool, confirmEmail: bool, thanks: str }),
    Wall: obj(WALL),
    Export: obj({
        ...WALL,
        html: { type: "string", description: "Styles, markup and JSON-LD, without script" },
        jsonLd: { type: "object", description: "schema.org Product with Reviews" },
    }),
    SpaceList: list("spaces", SPACE),
    SpaceResult: obj({ space: SPACE }),
    SpaceDeleted: obj({ deleted: obj({ space: str, testimonials: int, files: int }) }),
    MemberList: list("members", MEMBER),
    MemberSet: obj({ members: arr(MEMBER), invited: bool }),
    Removed: obj({ removed: int }),
    TestimonialList: list("testimonials", TESTIMONIAL),
    TestimonialResult: obj({ testimonial: TESTIMONIAL }),
    TestimonialDeleted: obj({
        deleted: obj({ testimonials: int, files: int, unsentEmails: int }),
    }),
    TagList: list("tags", obj({ name: str, testimonials: int })),
    ImportResult: obj({
        import: obj({
            source: str,
            rows: int,
            created: int,
            skipped: { type: "integer", description: "Imported before" },
            invalid: arr(PROBLEM),
            warnings: arr(PROBLEM),
            columns: { type: "object", description: "The column each field came from, or null" },
            unmappedColumns: arr(str),
            notImported: obj({ videos: int, photos: int }),
        }),
    }),
    Sent: obj({ sent: bool, message: str }),
    TotpSecret: obj({ totpSecret: str, otpauth: str }),
    TokenList: list(
        "tokens",
        obj({ id: int, label: str, createdAt: time, lastUsedAt: nullable(time) }),
    ),
    TokenResult: obj({ id: int, label: str, token: { type: "string", description: "Shown once" } }),
    UserList: list("users", USER),
    UserResult: obj({ user: USER }),
    UserCreated: obj({ user: USER, invited: bool, password: str, totpSecret: str, otpauth: str }, [
        "user",
    ]),
    Credentials: obj({ email: str, password: str, totpSecret: str, otpauth: str }),
    AuditList: list(
        "entries",
        obj({ id: int, at: time, actor: str, action: str, subject: str, detail: str }),
    ),
};

const ERRORS: Record<string, string> = {
    "400": "Invalid parameters",
    "401": "Not signed in",
    "403": "Not allowed (role, CSRF or origin)",
    "404": "Not found, or not in a space you belong to",
    "409": "Conflicts with the current state",
    "429": "Too many requests",
};

function schemaOf(p: Param): Schema {
    const s: Schema = { type: p.type, description: p.description };
    if (p.enum) s.enum = [...p.enum];
    if (p.type === "string" && p.max !== undefined) s.maxLength = p.max;
    if (p.type === "integer" && p.max !== undefined) s.maximum = p.max;
    if (p.min !== undefined) s.minimum = p.min;
    return s;
}

export function buildOpenApi(serverUrl = "http://localhost:8080"): Record<string, unknown> {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const op of OPERATIONS) {
        const parameters = op.params
            .filter((p) => p.in !== "body")
            .map((p) => ({ name: p.name, in: p.in, required: p.required, schema: schemaOf(p) }));
        const body = op.params.filter((p) => p.in === "body");
        if (isChange(op) && !op.form)
            parameters.push({
                name: "dryRun",
                in: "query",
                required: false,
                schema: {
                    type: "boolean",
                    description: "Validate and show the result without changing anything",
                },
            });
        const entry: Record<string, unknown> = {
            operationId: op.name,
            summary: op.summary,
            tags: [op.path.split("/")[2] ?? "api"],
            parameters,
            responses: {
                [(isChange(op) && op.name.startsWith("create")) || op.form ? "201" : "200"]: {
                    description: "Done",
                    content: { "application/json": { schema: ref(op.result) } },
                },
                ...Object.fromEntries(
                    Object.entries(ERRORS).map(([code, description]) => [
                        code,
                        { description, content: { "application/json": { schema: ref("Error") } } },
                    ]),
                ),
                ...(op.upload || op.form
                    ? {
                          "413": { description: "Larger or longer than the limit" },
                          "415": { description: "Not a supported kind of file" },
                      }
                    : {}),
            },
            security:
                op.access === "public"
                    ? []
                    : op.sessionOnly
                      ? [{ session: [] }]
                      : [{ bearer: [] }, { session: [] }],
        };
        if (op.upload)
            entry.requestBody = {
                required: true,
                content: {
                    "application/octet-stream": { schema: { type: "string", format: "binary" } },
                },
            };
        else if (body.length > 0) {
            const properties: Record<string, Schema> = Object.fromEntries(
                body.map((p) => [p.name, schemaOf(p)]),
            );
            if (op.form) {
                properties.photo = {
                    type: "string",
                    format: "binary",
                    description: "JPEG, PNG or WebP",
                };
                properties.video = {
                    type: "string",
                    format: "binary",
                    description: "WebM, MP4 or QuickTime",
                };
            }
            entry.requestBody = {
                required: body.some((p) => p.required),
                content: {
                    [op.form ? "multipart/form-data" : "application/json"]: {
                        schema: {
                            type: "object",
                            properties,
                            required: body.filter((p) => p.required).map((p) => p.name),
                            additionalProperties: false,
                        },
                    },
                },
            };
        }
        paths[op.path] = { ...paths[op.path], [op.method.toLowerCase()]: entry };
    }
    return {
        openapi: "3.0.3",
        info: {
            title: "praisewall API",
            // The API contract's own version, separate from the package's.
            version: "1",
            description:
                "The API behind every praisewall page, the CLI and the MCP server. Send an API token as `Authorization: Bearer pw_…`. Every change except a submission accepts `dryRun`. Walls, embeds and exports carry only approved testimonials with permission to publish.",
            license: { name: "AGPL-3.0-only" },
        },
        servers: [{ url: serverUrl }],
        paths,
        components: {
            schemas: SCHEMAS,
            securitySchemes: {
                bearer: { type: "http", scheme: "bearer", description: "An API token (pw_…)" },
                session: {
                    type: "apiKey",
                    in: "header",
                    name: "x-csrf-token",
                    description: "A browser session cookie plus the page's CSRF token",
                },
            },
        },
    };
}
