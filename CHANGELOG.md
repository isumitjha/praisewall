# Changelog

Notable changes to this project. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0]

### Added

- Owners and editors get an email when a testimonial reaches the inbox, from the collection page or once its sender confirms their address: at most one an hour for each person and space, with a link to the testimonial and how many are waiting, and nothing the customer wrote. Each can turn it off on the space's Members page or with `updateMembership`. It starts on for every owner and editor, in existing spaces too.
- Customers can take back their permission without waiting to be asked. "Changed your mind?" on the collection page and its thank-you page (`/c/SLUG/withdraw`, or `requestPermissionLinks` in the API) emails a link to each testimonial in the space sent from the address they give, where they read it as it appears and say yes or no. The answer is the same whether or not the address sent any, testimonials already withdrawn or still unconfirmed get no link, and requests are limited per address and per email address.

### Fixed

- A wall's average rating, and the `aggregateRating` in its schema.org markup, count every published testimonial with stars in the space. They counted only the testimonials the wall listed, so a wall of featured or tagged testimonials, or one with a `limit`, showed a different average for the same product.

## [0.1.0]

### Added

- Spaces, one per product, each with its own collection page, inbox, wall and embeds, and members with owner, editor and viewer roles.
- A public collection page per space with its name, logo, accent colour, heading, questions and thank-you message. Customers give a star rating, their name, job title, company, an optional photo, words, and a short video recorded in the browser (MediaRecorder) or uploaded, and tick a consent box whose exact wording is stored with the time.
- Spam protection: a honeypot field, signed form tokens that work once and must be at least 3 seconds and at most a day old, rate limits per address and per space, and optional email confirmation before a testimonial reaches the inbox. Unconfirmed submissions are deleted after 7 days.
- Uploads streamed to disk within size limits, identified by their bytes (JPEG, PNG and WebP photos; WebM, MP4 and QuickTime videos), with video length read from the file and checked against a limit.
- The inbox: approve, reject, feature, tag, edit the text walls show while the customer's original words are kept, record how you got permission, or email the customer a link to read the testimonial as it would appear and say yes or no.
- A hosted wall per space, an iframe embed that sizes itself, and a static HTML and JSON export, in grid, carousel and single layouts with light, dark and automatic colours, all with schema.org Product and Review markup.
- Manual entry with a link to where the praise was given, and CSV import from Senja and Testimonial.to exports or any spreadsheet, with column mapping and a dry run.
- A JSON API described in `openapi.json`, built from the same table of operations as the pages, the `praisewall` CLI and the MCP server. Every change can run as a dry run.
- Sign-in with a password and a TOTP code, or with one-time email links; API tokens; an audit log; `praisewall backup` and `praisewall restore`; a health endpoint, a Dockerfile and a compose example.

### Security

- Walls, embeds, exports and public file links carry only approved testimonials with permission to publish; withdrawing permission takes a testimonial off them at once.
- Uploads are only ever served as the image or video type found in their bytes, with `nosniff` and a sandboxing content security policy, never as a page. Photos with HTML or SVG markup anywhere in them (before or after their metadata is removed) are refused, as are videos with it at their start, and photos that don't parse.
- Photos lose their location and other camera metadata before they are stored (JPEGs keep only their orientation, and anything after the image's end goes); MP4 and QuickTime videos lose their metadata boxes at every level, and videos whose boxes don't fit together are refused.
- The form token, rate limits, a per-space budget for files waiting for review and a free-disk floor are checked before any file in a submission is read, holding room for files still arriving, and checked again when the files are recorded; the video parsers stop after a fixed number of elements or boxes.
- API tokens can't create or change accounts, members, passwords, authenticators or tokens.
- Embeds may be framed only by the sites the owner lists, post their height only to the site the embed code names, and the embed code accepts heights only from this server's own iframe.
- Deleting a testimonial removes its row, photo and video files, tags, customer links and unsent emails, and overwrites its text in the database file; a restore from an older backup deletes it again.
- The MCP server is read-only by default, offers nothing that deletes, emails customers or manages accounts, never lets an agent state that a customer gave permission, and can't change the words a customer is quoted as saying.
- The CLI and MCP server refuse path values that would reach another endpoint (empty, `.`, `..`, or containing `/`, `\` or `%`) and arguments an operation doesn't declare.
- Cross-site requests are refused, the public submission API included. Changing a password needs the current one, is rate limited, and signs the account out everywhere else; a restore keeps customers' refusals and removed photos and videos removed.
- CSRF tokens on every form and session API call, `__Host-` cookies, a content security policy that allows only this server's own scripts and styles, and no third-party scripts, styles or fonts anywhere.
