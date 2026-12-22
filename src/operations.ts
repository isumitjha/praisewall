// Every API operation, in one table. The HTTP router, openapi.json, the CLI's commands and the
// MCP server's tools are all built from it, so none of them can drift from the others.

export type Method = "GET" | "POST" | "PATCH" | "DELETE";
export type ParamType = "string" | "integer" | "boolean";

export interface Param {
    name: string;
    in: "path" | "query" | "body";
    type: ParamType;
    required: boolean;
    description: string;
    enum?: readonly string[];
    /** Longest string, or largest integer. */
    max?: number;
    min?: number;
}

/**
 * Who may call it: everyone; any signed-in person (each handler then checks their role in the
 * space concerned); admins; or only the CLI on the server.
 */
export type Access = "public" | "user" | "admin" | "operator";

export interface Operation<N extends string = string> {
    name: N;
    method: Method;
    path: string;
    summary: string;
    access: Access;
    params: Param[];
    /** The schema in openapi.json that describes a successful answer. */
    result: string;
    /** Left out of the MCP server: it returns secrets or manages accounts. */
    secret?: true;
    /** Left out of the MCP server: only a person should do it (deleting, emailing customers). */
    people?: true;
    /** Takes a file as the request body (photo, video or logo). */
    upload?: true;
    /** Takes a multipart form with files: the public submission. */
    form?: true;
    /**
     * Creates or raises an account, a role or a credential: a person signed in to the app (or
     * the CLI on the server) only, never an API token, so a leaked token can't make access that
     * outlives revoking it.
     */
    sessionOnly?: true;
}

const param =
    (where: Param["in"], required: boolean) =>
    (name: string, type: ParamType, description: string, extra: Partial<Param> = {}): Param => ({
        name,
        in: where,
        type,
        required,
        description,
        ...extra,
    });
const p = param("path", true);
const q = param("query", false);
const b = param("body", false);
const req = { required: true };

function op<const N extends string>(
    name: N,
    method: Method,
    path: string,
    summary: string,
    access: Access,
    params: Param[],
    result: string,
    extra: { secret?: true; people?: true; upload?: true; form?: true; sessionOnly?: true } = {},
): Operation<N> {
    return { name, method, path, summary, access, params, result, ...extra };
}

export const ROLE = ["owner", "editor", "viewer"] as const;
export const STATUS = ["unconfirmed", "pending", "approved", "rejected"] as const;
export const LAYOUT = ["grid", "carousel", "single"] as const;
export const THEME = ["auto", "light", "dark"] as const;
export const SOURCE = ["senja", "testimonialto", "csv"] as const;
export const MEDIA = ["photo", "video"] as const;

const SPACE = p("space", "string", "Space slug", { max: 40 });
const ID = p("testimonial", "integer", "Testimonial ID", { min: 1 });
const PAGE = [
    q("limit", "integer", "At most this many", { min: 1, max: 500 }),
    q("offset", "integer", "Skip this many", { min: 0, max: 1_000_000 }),
];
const WALL_FILTERS = [
    q("tag", "string", "Only testimonials with this tag", { max: 40 }),
    q("featured", "boolean", "Only featured testimonials"),
    q("limit", "integer", "At most this many", { min: 1, max: 500 }),
];

export const OPERATIONS = [
    op("health", "GET", "/api/health", "Server health and version", "public", [], "Health"),
    op("me", "GET", "/api/me", "Who you are signed in as", "user", [], "MeResult"),

    // The public side: the collection form, submissions and walls
    op(
        "getCollectionForm",
        "GET",
        "/api/spaces/{space}/form",
        "What the collection form shows, the consent wording, the limits and a fresh form token",
        "public",
        [SPACE],
        "CollectionForm",
    ),
    op(
        "submitTestimonial",
        "POST",
        "/api/spaces/{space}/submissions",
        "Send a testimonial, as the collection form does (multipart/form-data; photo and video files are optional)",
        "public",
        [
            SPACE,
            b("formToken", "string", "From getCollectionForm, at least 3 seconds old", {
                ...req,
                max: 200,
            }),
            b("name", "string", "Your name", { ...req, max: 120 }),
            b("email", "string", "Your email (required when the space confirms addresses)", {
                max: 254,
            }),
            b("title", "string", "Your job title", { max: 120 }),
            b("company", "string", "Your company", { max: 120 }),
            b("rating", "integer", "Stars, 1 to 5", { min: 1, max: 5 }),
            b("text", "string", "What you'd like to say", { max: 5000 }),
            b("consent", "boolean", "You agree to the consent wording", req),
            b("website", "string", "Leave empty", { max: 500 }),
        ],
        "Received",
        { form: true },
    ),
    op(
        "getWall",
        "GET",
        "/api/spaces/{space}/wall",
        "A space's published testimonials, for anyone, when its public wall is on",
        "public",
        [SPACE, ...WALL_FILTERS],
        "Wall",
    ),
    op(
        "requestPermissionLinks",
        "POST",
        "/api/spaces/{space}/permission-links",
        "Email a customer a link to each testimonial they sent from an address, to say whether it may be shown; the answer is the same whether there are any",
        "public",
        [
            SPACE,
            b("email", "string", "The address given with the testimonials", { ...req, max: 254 }),
        ],
        "Sent",
    ),

    // Spaces and members
    op(
        "listSpaces",
        "GET",
        "/api/spaces",
        "The spaces you are a member of",
        "user",
        [],
        "SpaceList",
    ),
    op(
        "getSpace",
        "GET",
        "/api/spaces/{space}",
        "A space and its settings",
        "user",
        [SPACE],
        "SpaceResult",
    ),
    op(
        "createSpace",
        "POST",
        "/api/spaces",
        "Create a space for a product (admins); you become its owner",
        "user",
        [
            b("name", "string", "Product name", { ...req, max: 80 }),
            b("slug", "string", "Address: lower-case letters, digits and hyphens", { max: 40 }),
        ],
        "SpaceResult",
    ),
    op(
        "updateSpace",
        "PATCH",
        "/api/spaces/{space}",
        "Change a space's branding and settings (owners)",
        "user",
        [
            SPACE,
            b("name", "string", "Product name", { max: 80 }),
            b("headline", "string", "The collection page's heading", { max: 160 }),
            b("prompt", "string", "Questions shown on the collection page, plain text", {
                max: 2000,
            }),
            b("thanks", "string", "Shown after sending", { max: 1000 }),
            b("accent", "string", "Accent colour, such as #2b5fd9", { max: 7 }),
            b("collectPhoto", "boolean", "Ask for a photo"),
            b("collectVideo", "boolean", "Allow a video, recorded or uploaded"),
            b("confirmEmail", "boolean", "Ask for an email address and confirm it before review"),
            b("publicWall", "boolean", "Serve the hosted wall, its JSON and the embeds"),
            b(
                "embedOrigins",
                "string",
                "Sites that may embed the wall, such as https://www.example.com, separated by commas or spaces",
                { max: 3000 },
            ),
        ],
        "SpaceResult",
    ),
    op(
        "deleteSpace",
        "DELETE",
        "/api/spaces/{space}",
        "Delete a space with every testimonial, photo and video in it (owners)",
        "user",
        [SPACE],
        "SpaceDeleted",
        { people: true },
    ),
    op(
        "uploadLogo",
        "POST",
        "/api/spaces/{space}/logo",
        "Set the space's logo: send a JPEG, PNG or WebP file as the body (owners)",
        "user",
        [SPACE],
        "SpaceResult",
        { upload: true },
    ),
    op(
        "removeLogo",
        "DELETE",
        "/api/spaces/{space}/logo",
        "Remove the space's logo (owners)",
        "user",
        [SPACE],
        "SpaceResult",
    ),
    op(
        "listMembers",
        "GET",
        "/api/spaces/{space}/members",
        "Members of a space",
        "user",
        [SPACE],
        "MemberList",
    ),
    op(
        "setMember",
        "POST",
        "/api/spaces/{space}/members",
        "Add a member or change their role (owners); new people get an email invitation",
        "user",
        [
            SPACE,
            b("email", "string", "Email address", { ...req, max: 254 }),
            b("role", "string", "Role", { ...req, enum: ROLE }),
        ],
        "MemberSet",
        { secret: true, sessionOnly: true },
    ),
    op(
        "removeMember",
        "DELETE",
        "/api/spaces/{space}/members/{user}",
        "Remove a member (owners)",
        "user",
        [SPACE, p("user", "integer", "Account ID", { min: 1 })],
        "Removed",
        { secret: true, sessionOnly: true },
    ),
    op(
        "updateMembership",
        "PATCH",
        "/api/spaces/{space}/membership",
        "Turn your own emails about new testimonials in a space on or off (owners and editors)",
        "user",
        [
            SPACE,
            b(
                "inboxEmails",
                "boolean",
                "Email me when a testimonial reaches the inbox, at most one an hour",
                req,
            ),
        ],
        "SpaceResult",
        // Whether a person is told about new testimonials is theirs to decide, not an agent's.
        { people: true },
    ),

    // Testimonials: the inbox
    op(
        "listTestimonials",
        "GET",
        "/api/spaces/{space}/testimonials",
        "Testimonials in a space, featured first, newest first; unconfirmed ones only when asked",
        "user",
        [
            SPACE,
            q("status", "string", "Only this status", { enum: STATUS }),
            q("tag", "string", "Only with this tag", { max: 40 }),
            q("featured", "boolean", "Only featured ones"),
            q("q", "string", "Words in the name, company or text", { max: 200 }),
            ...PAGE,
        ],
        "TestimonialList",
    ),
    op(
        "getTestimonial",
        "GET",
        "/api/testimonials/{testimonial}",
        "One testimonial, with the customer's original words and the consent record",
        "user",
        [ID],
        "TestimonialResult",
    ),
    op(
        "createTestimonial",
        "POST",
        "/api/spaces/{space}/testimonials",
        "Add a testimonial by hand, such as praise from an email or a post, with a link to it (editors)",
        "user",
        [
            SPACE,
            b("name", "string", "Who said it", { ...req, max: 120 }),
            b("text", "string", "What they said", { ...req, max: 5000 }),
            b("title", "string", "Their job title", { max: 120 }),
            b("company", "string", "Their company", { max: 120 }),
            b("email", "string", "Their email, to ask for permission", { max: 254 }),
            b("rating", "integer", "Stars, 1 to 5", { min: 1, max: 5 }),
            b("givenAt", "string", "When they said it, such as 2026-03-01", { max: 40 }),
            b("sourceUrl", "string", "Where they said it: an http or https link", { max: 2000 }),
            b("tags", "string", "Tags, comma-separated", { max: 1000 }),
            b("consentNote", "string", "How you have permission to publish it", { max: 500 }),
            b("approve", "boolean", "Approve it at once (needs consentNote)"),
        ],
        "TestimonialResult",
    ),
    op(
        "updateTestimonial",
        "PATCH",
        "/api/testimonials/{testimonial}",
        "Edit the text walls show (the original is kept), tags, featured, or the source link (editors)",
        "user",
        [
            ID,
            b("displayText", "string", "Text for walls; empty to show the original again", {
                max: 5000,
            }),
            b("tags", "string", "Tags, comma-separated; replaces the current ones", { max: 1000 }),
            b("featured", "boolean", "Show it first"),
            b("sourceUrl", "string", "An http or https link to where it was said", { max: 2000 }),
        ],
        "TestimonialResult",
    ),
    op(
        "approveTestimonial",
        "POST",
        "/api/testimonials/{testimonial}/approve",
        "Approve: it appears on walls, embeds and exports (editors; needs permission to publish)",
        "user",
        [ID],
        "TestimonialResult",
    ),
    op(
        "rejectTestimonial",
        "POST",
        "/api/testimonials/{testimonial}/reject",
        "Reject: it leaves walls, embeds and exports (editors)",
        "user",
        [ID],
        "TestimonialResult",
    ),
    op(
        "recordConsent",
        "POST",
        "/api/testimonials/{testimonial}/consent",
        "Record permission to publish that you got another way, and how (editors)",
        "user",
        [
            ID,
            b("note", "string", "How you got permission, such as 'Reply by email, 2 March'", {
                ...req,
                max: 500,
            }),
        ],
        "TestimonialResult",
    ),
    op(
        "requestPermission",
        "POST",
        "/api/testimonials/{testimonial}/permission",
        "Email the customer a link to read it as it would appear and say yes or no (editors)",
        "user",
        [ID],
        "TestimonialResult",
        { people: true },
    ),
    op(
        "uploadMedia",
        "POST",
        "/api/testimonials/{testimonial}/media",
        "Add or replace the photo or video: send the file as the body (editors)",
        "user",
        [ID, q("kind", "string", "photo or video", { ...req, enum: MEDIA })],
        "TestimonialResult",
        { upload: true },
    ),
    op(
        "removeMedia",
        "DELETE",
        "/api/testimonials/{testimonial}/media/{kind}",
        "Delete the photo or video, file included (editors)",
        "user",
        [ID, p("kind", "string", "photo or video", { enum: MEDIA })],
        "TestimonialResult",
        { people: true },
    ),
    op(
        "deleteTestimonial",
        "DELETE",
        "/api/testimonials/{testimonial}",
        "Delete a testimonial with its photo, video, tags, links and unsent emails (editors)",
        "user",
        [ID],
        "TestimonialDeleted",
        { people: true },
    ),
    op(
        "listTags",
        "GET",
        "/api/spaces/{space}/tags",
        "Tags in a space",
        "user",
        [SPACE],
        "TagList",
    ),

    // Moving in and out
    op(
        "importCsv",
        "POST",
        "/api/spaces/{space}/import",
        "Import testimonials from a CSV file exported from Senja, Testimonial.to or a spreadsheet (editors)",
        "user",
        [
            SPACE,
            b("csv", "string", "The file's contents", { ...req, max: 5_000_000 }),
            b("source", "string", "Where it came from; picks the column names", { enum: SOURCE }),
            b("map", "string", "Columns for fields, such as name=Full name,text=Review", {
                max: 2000,
            }),
            b("consentNote", "string", "How you have permission to publish them", { max: 500 }),
            b("approve", "boolean", "Approve them at once (needs consentNote)"),
        ],
        "ImportResult",
    ),
    op(
        "exportSpace",
        "GET",
        "/api/spaces/{space}/export",
        "Published testimonials as JSON and as HTML with schema.org markup, for a static site",
        "user",
        [
            SPACE,
            q("layout", "string", "Layout of the HTML", { enum: LAYOUT }),
            q("theme", "string", "Colours of the HTML", { enum: THEME }),
            ...WALL_FILTERS,
        ],
        "Export",
    ),

    // Accounts
    op(
        "requestSignInLink",
        "POST",
        "/api/login/link",
        "Email a one-time sign-in link (for accounts without a password)",
        "public",
        [b("email", "string", "Email address", { ...req, max: 254 })],
        "Sent",
        { secret: true },
    ),
    op(
        "beginTotp",
        "POST",
        "/api/me/totp",
        "Start setting a password and an authenticator app: returns a new TOTP secret",
        "user",
        [],
        "TotpSecret",
        { secret: true, sessionOnly: true },
    ),
    op(
        "finishTotp",
        "POST",
        "/api/me/totp/confirm",
        "Finish: a new password and a current code; email sign-in links stop working",
        "user",
        [
            b("password", "string", "New password, at least 12 characters", { ...req, max: 1000 }),
            b("code", "string", "Current code from the authenticator app", { ...req, max: 6 }),
            b("currentPassword", "string", "Your current password, if you have one", {
                max: 1000,
            }),
        ],
        "MeResult",
        { secret: true, sessionOnly: true },
    ),
    op("listApiTokens", "GET", "/api/tokens", "Your API tokens", "user", [], "TokenList", {
        secret: true,
    }),
    op(
        "createApiToken",
        "POST",
        "/api/tokens",
        "Create an API token, shown once (the CLI on the server names the account by email)",
        "user",
        [
            b("label", "string", "What it is for", { ...req, max: 80 }),
            b("email", "string", "Account (CLI on the server only)", { max: 254 }),
        ],
        "TokenResult",
        { secret: true, sessionOnly: true },
    ),
    op(
        "revokeApiToken",
        "DELETE",
        "/api/tokens/{token}",
        "Revoke one of your API tokens",
        "user",
        [p("token", "integer", "Token ID", { min: 1 })],
        "Removed",
        { secret: true },
    ),
    op("listUsers", "GET", "/api/users", "Every account (admins)", "admin", [], "UserList", {
        secret: true,
    }),
    op(
        "createUser",
        "POST",
        "/api/users",
        "Create an account (admins): invited by email, or with a password and TOTP secret from the CLI",
        "admin",
        [
            b("email", "string", "Email address", { ...req, max: 254 }),
            b("name", "string", "Name", { max: 120 }),
            b("admin", "boolean", "Can create spaces and manage accounts"),
        ],
        "UserCreated",
        { secret: true, sessionOnly: true },
    ),
    op(
        "updateUser",
        "PATCH",
        "/api/users/{user}",
        "Change an account (admins); disabling signs them out everywhere",
        "admin",
        [
            p("user", "integer", "Account ID", { min: 1 }),
            b("name", "string", "Name", { max: 120 }),
            b("admin", "boolean", "Admin"),
            b("disabled", "boolean", "Disabled"),
        ],
        "UserResult",
        { secret: true, sessionOnly: true },
    ),
    op(
        "resetUser",
        "POST",
        "/api/users/reset",
        "New password and TOTP secret for an account (CLI on the server only)",
        "operator",
        [b("email", "string", "Email address", { ...req, max: 254 })],
        "Credentials",
        { secret: true, sessionOnly: true },
    ),
    op(
        "listAudit",
        "GET",
        "/api/audit",
        "The audit log, newest first (admins)",
        "admin",
        [
            q("action", "string", "Only actions starting with this, such as testimonial.", {
                max: 60,
            }),
            ...PAGE,
        ],
        "AuditList",
    ),
];

export type OpName = (typeof OPERATIONS)[number]["name"];

export const BY_NAME = new Map<string, Operation>(OPERATIONS.map((o) => [o.name, o]));

/** Operations that change something run as dry runs on request (`dryRun`). */
export const isChange = (o: Operation) => o.method !== "GET";
