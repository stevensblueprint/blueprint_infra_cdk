# Blueprint Mail

Shared inbox for the E-Board of [Stevens Blueprint](https://github.com/stevensblueprint). The web app is in [blueprint_mail](https://github.com/stevensblueprint/blueprint_mail); this repository holds its backend and infrastructure. E-Board members read mail received by SES, reply or write new mail from a `@sitblueprint.com` address in a rich text editor, use personal signatures and team templates, and mark conversations waiting or resolved. Every reply records who sent it. Gmail and Stevens mailboxes use the same model once their provider access is approved.

Discord keeps the existing webhook posts. When Blueprint Mail is configured, each post gains one **Open email** link button to that email in the web app; there is no Discord bot and no replying from Discord. Blueprint Mail's other resources sit beside the legacy path in `blueprint-email-stack`.

## Layout

| Path | Contents |
| --- | --- |
| `lambda/mail-function/` | TypeScript package (own `package.json` and lock file): domain service, DynamoDB store, MIME parsing and building, SES transport, Lambda handlers, local dev server, tests |
| `lambda/mail-function/src/api-types.ts` | Wire contract for the web inbox (copied into the `blueprint_mail` frontend) |
| `lambda/mail-function/src/mime/attributions.ts` | Reply attribution patterns ("On …, … wrote:" and its translations) for list excerpts, also copied into `blueprint_mail`, which folds quoted history with them |
| `lib/constructs/mail-construct.ts` | Table, app bucket, queues, Lambdas, HTTP API, Cognito group and app client, SES configuration set, receipt rule, alarms |
| `lib/constructs/mail-login/` | Mail's managed login style: Cognito's settings document (`settings.json`), the form logo, the favicon and the animated page background |
| `scripts/mail-login-background/` | Builds that page background (`build.py`) and the traced duck it uses (`vectorize_duck.py`, `duck.svgfrag`) |
| `lib/constructs/mail-web-construct.ts` | Web app hosting: private bucket, CloudFront distribution with `/api/*` routing and the SPA rewrite, DNS aliases, deploy role |
| `lib/constructs/email-to-discord-construct.ts` | Legacy forwarding to Discord webhooks; with Blueprint Mail it also adds the "Open email" button variables |
| `lib/stacks/email-stack.ts` | Validates the `MAIL_*` configuration, then instantiates `MailConstruct` when it is present, passing the existing inbound bucket, rule set and rule |
| `bin/mail-config.ts` | Parses and validates the `MAIL_*` variables |

## Lambda handlers

Each entry is `lambda/mail-function/src/handlers/<name>.ts` exporting `handler`, bundled with `NodejsFunction` for Node.js 24 (`nodejs24.x` and esbuild target `node24`, both from `MAIL_FUNCTION_RUNTIME`) on ARM64 as ESM, with `depsLockFilePath` set to `lambda/mail-function/package-lock.json`. There are no other mail functions.

| Name | Trigger | Purpose |
| --- | --- | --- |
| `api` | HTTP API `GET`, `POST`, `PUT` and `DELETE /api/{proxy+}`, Cognito JWT authorizer | Web inbox API (`api-types.ts`). These are the only routes |
| `receipt` | New SES receipt rule, Lambda action, Event invocation | Copies envelope metadata (SES message ID, envelope recipients, verdicts, timestamp) to the ingest queue. Never reads mail content |
| `ingest-worker` | SQS ingest queue, batch 5, partial batch failures | Reads raw MIME from the inbound bucket, parses, stores, threads |
| `ses-events` | EventBridge rule on SES events for the configuration set | Updates send attempts on delivery, bounce, complaint, reject, delay, and records sends whose API call ended before it could (see "Failure handling" and "Delivery status") |
| `purge-trash` | EventBridge schedule, daily at 08:00 UTC, 2 retries | Deletes conversations that have been in Trash for 30 days (see "Trash") |

## Why a second receipt rule

SES allows one active receipt rule set per region, and `inbound-invoice-rules` is it. Blueprint Mail adds its own rule to that set instead of editing the existing rule, so the existing rule's CloudFormation resource does not change. The new rule is placed `after` the existing rule, whose S3 action writes `emails/<messageId>`. SES applies rules in order, so the object exists before the receipt Lambda queues work, and the ingest worker still retries a missing object through SQS. The receipt event is the only reliable source of envelope recipients (Bcc and multi-recipient mail), so the visible `To` header is never used to pick the mailbox.

## Environment

| Variable | Used by | Meaning |
| --- | --- | --- |
| `TABLE_NAME` | api, ingest-worker, ses-events, purge-trash | Single table: `pk`/`sk` strings and three list indexes, below |
| `MAILBOXES_JSON` | api, ingest-worker, ses-events, purge-trash | Mailbox config, below |
| `APP_BUCKET` | api, ingest-worker, ses-events, purge-trash | Private bucket: parsed bodies, sent MIME, attachment downloads (`attachments/` expires after 1 day) and member photos (`photos/`). Signatures, templates and profiles live in the table, not here |
| `INBOUND_BUCKET` | api, ingest-worker, ses-events, purge-trash | Existing inbound bucket; only `api` and `ingest-worker` can read it |
| `INBOUND_PREFIX` | api, ingest-worker, ses-events, purge-trash | `emails/` |
| `WEB_BASE_URL` | api, ingest-worker, ses-events, purge-trash | e.g. `https://mail.sitblueprint.com`, https, no trailing slash |
| `SEND_QUOTA_PER_USER_HOUR` | api | Default 30 |
| `SEND_QUOTA_GLOBAL_DAY` | api | Default 300. SES enforces its own account and region quotas |
| `SES_CONFIGURATION_SET` | api | `blueprint-mail`, used for every send |
| `INGEST_QUEUE_URL` | receipt | Ingest queue |
| `MAILBOX_ADDRESSES` | receipt | Comma-separated SES mailbox addresses accepted by the receipt handler |
| `ACCESS_GROUP` | api | Cognito group whose members may use Mail (`MAIL_ACCESS_GROUP`, default `eboard-mail`) |
| `SENDER_ORGANIZATION` | api | Organisation name in the From line of sent mail (`MAIL_SENDER_ORGANIZATION`, default `Stevens Blueprint`) |

`api`, `ingest-worker`, `ses-events` and `purge-trash` load the same service config, so they all get the first six variables. A variable is not a permission: what each function can reach is set in IAM below. The synth tests assert each function's variable names exactly.

### Mailbox config (`MAILBOXES_JSON`)

The stack copies `MAIL_MAILBOXES` into `MAILBOXES_JSON`. The production value connects hello@, npo@ and sponsor@:

```json
[
  { "id": "hello", "provider": "ses", "address": "hello@sitblueprint.com", "displayName": "Stevens Blueprint" },
  { "id": "npo", "provider": "ses", "address": "npo@sitblueprint.com", "displayName": "Stevens Blueprint" },
  { "id": "sponsor", "provider": "ses", "address": "sponsor@sitblueprint.com", "displayName": "Stevens Blueprint" }
]
```

design@ is not in Blueprint Mail. It only receives the design team's Canva sign-in codes, which keep going to Discord through the existing forwarding.

Fields are exactly `id`, `provider` (`ses`, `gmail` or `graph`), `address` (lowercase), `displayName`, optional `statusDetail` and optional `inboundStatus`; any other key fails synth. Ids match `^[a-z0-9-]{1,32}$` and are unique, as are addresses. There is no per-mailbox access list: every member of the access group can use every mailbox.

- `statusDetail` is shown for a Gmail or Graph mailbox until its provider connection exists, for example `"Not connected yet"`.
- `inboundStatus` is `needs_response` (the default when it is left out) or `resolved`. With `resolved`, mail nobody needs to answer stays out of Needs response: a conversation that inbound mail starts is resolved and unread, so it shows in All, Unread and Resolved but not in Needs response or its count. Inbound mail on an existing conversation keeps that conversation's status (one a member moved to Needs response stays there) and marks it unread. With `needs_response`, new mail moves its conversation to Needs response, except an automatic reply (below). Any other value, including different capitalisation or spaces, fails synth, and the mail functions refuse to start with it.

To connect design@ later, add it with `inboundStatus` set to `resolved`, since nobody replies to sign-in codes:

```json
{ "id": "design", "provider": "ses", "address": "design@sitblueprint.com", "displayName": "Stevens Blueprint Design", "inboundStatus": "resolved" }
```

For an SES mailbox:

- the address must be on `DOMAIN_NAME`;
- the `id` must equal the address's local part (`hello`, `npo`, `sponsor`), because the Discord "Open email" link uses the local part as the mailbox id;
- the address must also be a recipient of the existing receipt rule, because that rule's S3 action is what writes the raw mail. Synth fails when an SES mailbox is missing from `EMAIL_DISCORD_MAPPINGS`.

At least one mailbox must be SES, since a receipt rule with no recipients would match the whole domain.

## Cognito

Mail signs in with the shared `blueprint-users` pool from `blueprint-auth-stack`, through its managed login domain (`https://auth.<DOMAIN_NAME>`). That pool sets sign-in and MFA for every app that uses it: no self sign-up, email sign-in, TOTP MFA required. Mail does not change it.

Mail adds two things to the pool, both created in `blueprint-email-stack` so that no resource in `blueprint-auth-stack` changes (the auth stack only gains the export of the pool ID):

- The group `eboard-mail` (`MAIL_ACCESS_GROUP` overrides the name; letters, digits, `-` and `_` only). Members of the group can use every mailbox. A signed-in user outside the group gets 403 `forbidden` from every API call. Access is granted or removed by adding a user to the group or removing them from it.
- The public SPA client `blueprint-mail-spa`, without a secret: authorization code with PKCE through managed login, scopes `openid email profile`, only `ALLOW_REFRESH_TOKEN_AUTH` as a direct auth flow, callback and sign-out URLs from `MAIL_CALLBACK_URLS` and `MAIL_LOGOUT_URLS`, token revocation on. ID and access tokens last 1 hour. The refresh token lasts 30 days, as it does for the other Blueprint sites on the pool, so the pool's required MFA code comes up about once a month per browser. Signing out revokes it, and `aws cognito-idp admin-user-global-sign-out` revokes every refresh token a member has. Either way, an ID token already issued keeps passing the API's JWT authorizer until it expires, within the hour. The client has its own managed login branding (`lib/constructs/mail-login/`): a white form with the "blueprint | Mail" lockup, centred on Mail's blue field with a faint drafting grid and the duck walking its island under the form, plus Mail's colours and favicon. The background is an animated SVG (`background.svg`) built by `python3 scripts/mail-login-background/build.py` from the web app's `mascots.css` timings, read from a sibling `blueprint_mail` checkout (`MAIL_WEB_DIR` points elsewhere); Cognito refuses `<image>` in an SVG, so the duck is traced into polygons (`duck.svgfrag`, from `vectorize_duck.py`). The island stands under the form and gets smaller on shorter windows so it never reaches the form or the bottom edge; it hides on windows 860px wide or narrower, or 742px tall or shorter. The walk and the float stop when the browser asks for reduced motion. `settings.json` there is Cognito's full settings document, as returned by `describe-managed-login-branding-by-client --return-merged-resources`, edited; the other sites' clients keep their own styles.

The HTTP API JWT authorizer checks the token's issuer (the shared pool) and audience (the Mail client). The `api` function then requires an ID token (`token_use` = `id`) whose `cognito:groups` claim contains `ACCESS_GROUP`. The authorizer passes that claim to Lambda as one string such as `[eboard-mail admins]`; a JSON array is accepted too.

## Web app hosting

`MailWebConstruct` serves the web app at `MAIL_WEB_BASE_URL`, which must be `https://<subdomain>.<DOMAIN_NAME>` (one subdomain level, no path or port). It is created only when Mail is configured.

- **Bucket.** Private (all public access blocked, objects owned by the bucket owner), TLS only, S3-managed encryption, versioned, and retained when removed from the stack. Noncurrent versions expire after 30 days.
- **Distribution.** One CloudFront distribution with the host as its alias, the shared `CERTIFICATE_ARN` (it must cover the host, for example `*.sitblueprint.com`), and A and AAAA alias records in the `DOMAIN_NAME` hosted zone. Do not also list the same subdomain in `WEBSITES`.
- **Default behavior (the app).** The bucket is the origin, read through Origin Access Control (read and list, so a missing file is a 404 rather than a 403). A viewer-request CloudFront Function (`cloudfront-js-2.0`) rewrites any path whose last segment has no `.` to `/index.html`, so deep links such as `/m/hello/ses/<id>`, `/callback` and `/logout` load the app with 200, while a missing `/assets/x.js` is still a 404. It never rewrites `/api` paths. A response headers policy adds HSTS, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin` and a Content-Security-Policy (`mailWebContentSecurityPolicy` in the construct) that allows connections only to the app's own origin, the shared managed login domain and `cognito-idp`.
- **`/api/*` behavior.** Proxied to the HTTP API on the same origin, so the browser needs no CORS: all methods, caching disabled, and the `AllViewerExceptHostHeader` origin request policy, which forwards `Authorization`, query strings and bodies. The distribution has custom error responses only to set a 0-second error caching TTL; none has a response page, so API error bodies reach the app unchanged.
- **CORS.** `MAIL_ALLOWED_ORIGINS` is optional. Without it the HTTP API has no CORS configuration. Set it only for a frontend on another origin. Local development uses the Vite proxy.
- **Photo uploads.** The browser uploads a member's photo straight to the app bucket with a presigned POST, so the CSP's `connect-src` also lists the bucket's regional endpoint (`https://<app bucket>.s3.<region>.amazonaws.com`), and the app bucket has one CORS rule: `POST` from the `MAIL_WEB_BASE_URL` origin and any `MAIL_ALLOWED_ORIGINS`. Photos are shown through presigned links, which `img-src https:` already allows.
- **Deploy role.** `github-deployer-blueprint_mail` trusts only GitHub Actions jobs on `main` of `<GITHUB_OWNER>/blueprint_mail` (GitHub's immutable OIDC subject `repo:<GITHUB_OWNER>@<ownerId>/blueprint_mail@<repoId>:ref:refs/heads/main`, with the IDs pinned in `mail-web-construct.ts`). It can list the bucket, get, put and delete objects in it, and create invalidations on the distribution, nothing else. A job that sets a GitHub `environment:` gets a different subject and is refused.
- **Deploying the app.** Build, assume the role, `aws s3 sync dist/ s3://<MailWebBucketName> --delete --exclude index.html`, upload `index.html` with `--cache-control no-cache`, then invalidate `/*` on `<MailWebDistributionId>`.

Stack outputs the frontend and its workflow need: `MailUserPoolId`, `MailUserPoolClientId` and `MailCognitoDomain` (the shared login URL) for sign-in, and `MailWebBucketName`, `MailWebDistributionId` and `MailWebDeployRoleArn` for deploys. The app calls `/api` on its own origin, so it needs no API URL; `MailApiUrl` remains for direct testing.

## IAM

- `api`: `ses:SendEmail` and `ses:SendRawEmail` only on the domain identity and the configuration set, with `ses:FromAddress` limited to the SES mailbox addresses. No other mail function can send.
- `api`, `ingest-worker`: `s3:GetObject` on `<inbound bucket>/emails/*` only, plus `kms:Decrypt` when the deployed bucket uses a KMS key.
- App bucket: `api` gets `s3:GetObject` and `s3:PutObject` on `bodies/*`, `sent/*` and `attachments/*`, and `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `photos/*` only (it removes refused uploads and replaced or removed photos); `ingest-worker` gets `s3:PutObject` on `bodies/*`. `purge-trash` gets `s3:DeleteObject` on `bodies/*` and `sent/*` only, for the conversations it purges. `receipt` and `ses-events` have no app bucket access. No other mail role can delete from the app bucket, and none can delete object versions.
- `api`, `ingest-worker`, `ses-events`, `purge-trash`: read and write on the table and its index.
- No mail handler can write to or delete from the inbound bucket.
- `receipt`: only `sqs:SendMessage` on the ingest queue (plus Lambda's own access to its failure destination queue).
- Web deploy role: see "Web app hosting". It cannot reach the app bucket, the inbound bucket or the table.
- No mail function has Secrets Manager or Cognito admin permissions.
- The legacy forwarding function's IAM is unchanged.

## Failure handling

- The ingest queue has a dead-letter queue after 5 receives.
- `receipt` and `ses-events` are invoked asynchronously. Each gets 2 Lambda retries within 6 hours, then an on-failure destination queue. The EventBridge target for `ses-events` also has its own dead-letter queue and 8 retries.
- Every dead-letter queue (ingest, receipt failures, SES events) has an alarm on any visible message (`ApproximateNumberOfMessagesVisible`, maximum over 5 minutes), sent to the alert topic. Missing data is treated as not breaching: an empty, idle queue stops reporting, while a queue holding a message keeps reporting, so the alarm stays in ALARM until the queue is drained. `NumberOfMessagesSent` would not work, because SQS does not count messages moved by a redrive policy. Other alarms: ingest queue age over 15 minutes, `api`, `receipt` or `purge-trash` function errors, and any HTTP API 5xx response in 5 minutes (this includes 503 `mailbox_unavailable` and integration timeouts, which the function error alarm does not see).
- Every HTTP body and query string, SQS message and EventBridge event is parsed with Zod (`src/schemas.ts`) before it reaches the service. An invalid request gets 422 `invalid` with one plain message naming the field. Product limits (recipient count, sizes, quotas) stay in `service.ts`. An SQS or EventBridge message with an unexpected shape is logged by field path only and fails, so it ends in that queue's dead-letter queue.

### Sends that end mid-flight

A send claims its idempotency key, then writes the prepared message (`draft` on the attempt) and an outbox pointer (`OUTBOX#<messageId>`) before calling SES. The SES call carries the message tag `blueprint-message=<messageId>`, and our Message-ID header is `<messageId@<mailbox domain>>`.

- If the function ends after SES accepted the message (timeout, crash), or its writes fail, the SES event for that message finds the attempt through the provider index, the tag, or our Message-ID header (SES keeps the caller's header in `mail.headers`) plus the outbox pointer. It then records the sent message, its index rows and the "who replied" audit, and moves the conversation to waiting as a normal send would.
- Once SES has accepted a message, the API answers with the accepted send even when its own writes fail; it writes nothing piecemeal and leaves recording to the SES event. The event handler throws when a write fails, so Lambda retries it and, after the retries, the event lands in the alarmed dead-letter queue. It never acknowledges an event while the message is unrecorded.
- A repeat of the same request while the attempt is pending and less than 2 minutes old gets 409 `send_in_progress` and sends nothing. After 2 minutes the attempt reads as `unknown`; the next SES event still records it. A retry for the same member and key does not call SES again after an accepted or uncertain send.
- An SES event that matches no recorded send fails and goes to the SES events dead-letter queue, with a warning log that holds only metadata (event type, SES message ID, mailbox id, whether a tag and a Message-ID header were present). Events for mail not sent by Blueprint Mail are ignored.

### Delivery status

SES events move a send's status forward, never back, in this order: `accepted`, `delayed`, `delivered`, `rejected`, `bounced`, `complained`. `DeliveryDelay` sets `delayed` (the recipient's server deferred the message and SES keeps trying); a later `Delivery` or `Bounce` replaces it. Every SES bounce is final for that message: a `Permanent` one adds "Delivery bounced" to the history, a `Transient` or `Undetermined` one says that sending again later may work. A status change, its provider index row and its history entry are one write, so a retried event never finds half of them. The message's own status is then set with one write conditional on its stored status being earlier, so events handled at the same time (a delay finishing after a bounce) cannot move it back.

### Threading

- After a send, the stored Message-ID is the one SES puts on the message (`<SES message ID@email.amazonses.com>` in us-east-1), and follow-ups use it in `In-Reply-To` and `References`. Our original ID is indexed as well. The region comes from `AWS_REGION`. For other regions the code uses `<id@<region>.amazonses.com>`, which AWS does not document; inbound threading also matches any `*.amazonses.com` reference by its SES message ID, so a wrong domain guess does not break threads.
- Inbound mail is placed by `In-Reply-To`, then by `References` (newest first). Every reference the parser keeps is looked up (at most 50, below), so an older known ancestor still threads the message when the newer ones are unknown. Up to 10 of a message's references (the parent and the most recent) are indexed as "ref" rows, so a later message that only references the same thread (someone added in Cc midway, or mail arriving out of order) joins it. A real message always replaces a ref row with the same Message-ID.
- A repeated receipt (same SES message ID and mailbox) is stored once. Another receipt with a Message-ID already stored in the mailbox is skipped when it is our own sent copy or has the same content (sender, subject, body and attachment list); a sender that reuses a Message-ID for a changed message gets it stored in the same conversation.
- An automatic reply that joins an existing conversation keeps that conversation's status and marks it unread, so an out-of-office answer never reopens a Resolved conversation or turns Waiting into Needs response. It counts as automatic when it carries `Auto-Submitted: auto-replied` (RFC 3834, parameters and comments allowed), `X-Autoreply` or `X-Autorespond` with any value but `no`, `false` or `0`, or `Precedence: auto_reply`. The subject is never read. `Auto-Submitted: auto-generated` (form and calendar notices), `auto-notified` and `no` are ordinary mail, and an automatic reply that starts a conversation is filed like any new mail.
- A calendar part repeated byte for byte (a platform invitation's `text/calendar` alternative and its identical `invite.ics`) is listed once, as the part the sender named. Listed attachments keep their parse-order index, so the hidden part leaves a gap and every download still reads its own part.
- Parsed headers are bounded so one message's record stays far below DynamoDB's item and key limits: 50 addresses per field (each at most 320 characters, names cut to 200), 50 references (the first and the most recent), metadata for the first 100 attachments, and no Message-ID longer than RFC 5322's 998-byte line (a longer one is treated as missing). The original stays whole in the inbound bucket. A cut is logged with the field names only.
- SES message IDs are matched case-insensitively (lowercased when stored and looked up), and the Discord link uses the lowercase form.

## Discord

Blueprint Mail has no Discord bot. Discord gets one addition, in the existing webhook forwarding (`lambda/email-to-discord-function/main.py`): an **Open email** link button on posts for SES mailboxes that are in Blueprint Mail.

- With Mail configured, the stack sets two variables on the legacy function: `MAIL_WEB_BASE_URL` (no trailing slash) and `MAIL_LINK_MAILBOXES` (comma-separated local parts of the SES mailboxes). Without Mail, the stack adds nothing to the function's environment or IAM.
- When the matched mapping key (lowercased local part) is in `MAIL_LINK_MAILBOXES`, the post adds an action row with a link button to `${MAIL_WEB_BASE_URL}/m/<local part>/ses/<SES message ID>`, and the webhook URL gets `with_components=true` (appended with `&` when it already has a query such as `?thread_id=`). Discord accepts components from webhooks not owned by an application only with that parameter, and only non-interactive ones such as link buttons.
- If the link would be longer than 512 characters, the post is sent without the button.
- If Discord rejects the button request with a client error, the forwarder makes one plain-post attempt, without the button or the `with_components` parameter. A rate-limit response (429) whose `retry_after` (body) or `Retry-After` (header) is at most 5 seconds allows one button retry first, after that wait. Server or network errors are logged and get no plain-post attempt, and the final request can still fail. Every webhook call has a 5-second timeout.
- The link uses the SES message ID in lowercase, which the web app's route accepts.
- With several Blueprint mailboxes among an email's recipients, the function posts only for the first matching mapping. That is the legacy behaviour and is unchanged.
- Mailboxes not in the list, and every post when the variables are unset, send the plain embed to the configured webhook URL. Mail doesn't change `allowedSenderDomains` or `forwardEmails`. The function logs metadata only: SES message IDs, counts, outcomes, HTTP status codes and exception class names, never subjects, bodies, addresses or webhook URLs.
- The web app must handle `/m/<mailboxId>/ses/<messageId>`.

## Consistency guarantees

These hold whatever transient write failures occur, given that SQS and Lambda redeliver a failed message or event (at-least-once) until it succeeds or reaches its dead-letter queue. `test/service-integrity.test.ts` checks each one against both stores; each check failed before its fix.

- **Sent mail is filed once.** A sent message, its index rows, its conversation change and its "who replied" entry are one transaction, so a message is never stored without being counted. The SES event handler throws when that write fails and never acknowledges the event with the message unrecorded. Once SES has accepted a send and its event is delivered, the send appears exactly once in Sent; the API path and redelivered events find it recorded and change nothing.
- **Send status only moves forward.** Both the attempt's status and the message's status change only by conditional writes to a later status in the order under "Delivery status". However events interleave, neither moves back from `delivered`, `bounced` or `complained` to `delayed` or `accepted`.
- **Threading uses every retained reference.** In-Reply-To and up to 50 References are looked up, not only the newest ten.
- **Conversation reads are bounded.** A response or page holds at most 50 messages and about 5 MB, and reads at most 50 message bodies.

### Known limitations

Accepted for a few E-Board members on a low-volume inbox; none loses mail that SES stored in the inbound bucket.

- **A Message-ID reused for different content in one mailbox: two such receipts processed at the same moment (R2-02), or a second one that changes only an attachment's bytes (R2-03).** The second receipt is skipped as a duplicate of the first; in the concurrent case its **Open email** link also never resolves. Only a broken sender reuses a Message-ID for different mail, and the raw message stays in the inbound bucket.
- **One member deleting a signature in one session while making another the default in a second session at the same moment (R2-06).** A deleted signature can come back as a non-default one; the member deletes it again.
- **A photo confirmation whose storage read fails after the copy (R2-07).** The retry says the upload is not there; the member uploads the photo again. An unused copy can stay in `photos/<sub>/`.
- **A failed "ref" index write after a message is stored (R2-09).** A redelivery does not rewrite it, so a later message that only references that ID can start its own conversation.
- **The dev server's data directory (R2-12).** It is reset before DynamoDB Local is known to start. It only ever empties a directory it marked itself.

## Known limits

- Search is a case-insensitive text match over subject, latest snippet, mailbox and participant names and addresses, not message bodies.
- An **Open email** link clicked before the receipt Lambda has filed the message shows "This email isn't in Blueprint Mail yet"; it works once ingestion finishes, normally within seconds.
- Replies quote the answered message from its plain text only (when the editor's "include previous message" is on), so the original's formatting is not repeated.
- Reply conflicts: a reply that supplies `expectedLatestMessageId` (the newest message the sender saw) can receive 409 `conflict` with `current` when the conversation has advanced, and nothing is sent. Refresh the conversation and review it before sending. This is a stale-view check, so two replies submitted at the same moment can both go out. A reply without the field skips the check.
- A filtered list reads batches of up to 100 conversations from one index partition and stops when the page fills, the partition is exhausted or the scan reaches its 2,000-conversation budget. The page can then come back short or empty. Continue with `nextCursor` when present.
- If a send is accepted by SES but its writes fail, the API still returns the accepted attempt, and nothing of it is stored yet. The next SES event for that message (Send, normally within seconds) records the message, its "who replied" entry and its conversation change together, so it appears in Sent. Until then it is missing from the conversation; if SES events stop arriving, it stays missing.
- A sent message updates the conversation's snippet, direction, read state and status only while it is the newest message: a reply that finishes after newer inbound mail arrived is counted and shows in Sent, and the conversation stays unread and in Needs response.
- Opening a conversation marks it read only if nothing changed it since it was read for that response; a message that arrives meanwhile keeps it unread.
- A conversation response holds the newest messages that fit about 5 MB (Lambda's limit is 6 MB), at most 50 of them, and `olderMessagesCursor` for the rest, which `GET .../messages?before=<cursor>` returns page by page. A single message over 1 MB comes with `truncated: true`, without its HTML and with its text cut; `GET .../messages/{id}/original` returns a download link to the original email (refused for spam, like attachments). History holds the newest 200 entries. A page reads at most 50 message bodies (8 at a time), but each response still reads the conversation's whole item partition from DynamoDB; that is one query for threads of a few hundred messages.

## Implementation choices

- The SES invoke permission is scoped to this account and to the rule `blueprint-mail-receipt` by `sourceArn`.
- The SPA client allows only `ALLOW_REFRESH_TOKEN_AUTH` (sign-in goes through managed login).
- `MAIL_*` variables are validated strictly at synth; a partial set fails instead of silently disabling mail.
- Functions bundle their own AWS SDK (`bundleAwsSDK`) so versions follow the lockfile.
- Logs and API access logs are kept 3 months.
- Editor HTML, signatures and templates pass one allow-list (`src/mime/compose.ts`) before they are stored or sent; the plain-text part is derived from the cleaned HTML. Embedded `data:` images (PNG, JPEG, GIF, WebP only) are sent as inline `cid:` parts, since many clients do not show data URLs. Links get `rel="noopener noreferrer"`.
- Incoming HTML (`src/mime/parse.ts`): links get `rel="noopener noreferrer nofollow"`; `data:` images are kept only for raster types, never SVG; remote images are removed and flagged as blocked remote content. Inline `cid:` images are removed from the display too, but they are not remote content: they stay downloadable as inline attachments.
- The Mail handlers log with Powertools Logger (`src/log.ts`, service `blueprint-mail`) and record metadata only: IDs, counts, event types, error names and, for AWS SDK errors, the numeric HTTP status. They never log addresses, subjects, bodies or error messages.
- Templates are shared and edited with optimistic versions (a stale save returns 409 with the newer template); signatures are per member, and setting a default clears the previous default in the same write. Every signature write also bumps the member's signature version (`SIGVER#<sub>`), conditional on the version it read, so two changes made at the same time cannot leave two defaults: the later one is decided again.
- The HTTP API uses payload format 2.0.
- Sent mail is From the mailbox address with the member's name and the organisation in front: `"Rosa Diaz (Stevens Blueprint)" <hello@sitblueprint.com>`. The organisation is `MAIL_SENDER_ORGANIZATION` (default `Stevens Blueprint`), not the mailbox's `displayName`. It is 1-64 characters, with none of the control characters, quotes, angle brackets, parentheses, backslash or `@,;:[]` that could break the header, and is checked at synth and again when the function starts. The member's name comes from the sign-in token, has those characters turned into spaces and is capped at 64 characters. Without a member, or when the name is blank or already contains the organisation's name, the From name is the organisation alone. There is no Reply-To, so answers go back to the mailbox and thread onto the same conversation.
- A reply's quoted history is wrapped in `div.gmail_quote`, so Gmail folds it. Incoming quoted history (Gmail, Yahoo, Proton, `blockquote type=cite`) is marked `data-quoted="true"` by the display sanitizer, so the app can fold it under "···"; Outlook's From/Sent header block (`div#divRplyFwdMsg`) is marked `data-quoted="rest"`, because the earlier message follows it rather than sitting inside it. Any `data-quoted` the sender set is removed first. The app shows a forwarded message (a quote that opens with a "Forwarded message" header) in place, and never folds a body down to nothing. A conversation's list excerpt is made from the same visible part: quoted history, "On …, … wrote:" attributions (also wrapped over lines), Outlook's From/Sent block and `>` lines that run to the end are left out; a message with nothing new above its forward or quote keeps its whole text. The document `<title>` is not shown.

## Profiles, photos and the team list

`GET /api/me` also returns `senderOrganization`, the configured `MAIL_SENDER_ORGANIZATION`, so the web app's "Sent as" line matches the From header.

Each member has a profile row (`PROFILES` / `PROFILE#<sub>`), created on their first `GET /api/me`. Its name comes from the sign-in token (given and family name) and is refreshed on every `GET /api/me`; members can't edit it. They can set a role of 1-60 characters (control characters and bidirectional overrides are removed first), mark themselves onboarded, once, and set a booking link, which the web app puts into `[link]` in booking templates. The booking link is trimmed and must be an absolute `https://` URL of up to 300 characters with no user name or password and no spaces or control characters; `null` removes it. It is returned only in the member's own profile (`GET /api/me`, `PUT /api/me/profile`), never in the team list. `GET /api/team` lists every member who has signed in, by name, with role and photo link; the web app matches sent messages to it by `sentBy.sub`. All of these routes sit behind the same group check as the rest of the API.

Photos are PNG, JPEG or WebP of at most 1 MB:

1. `POST /api/me/photo/upload` with the type and size returns a presigned POST to `photos/<sub>/<random id>`, valid for 5 minutes. The key is chosen by the server; the POST policy pins the key, the declared Content-Type and a size of 1 byte to 1 MB, so S3 refuses anything else. A newer ticket replaces an older one, and the older object is deleted.
2. The browser POSTs the file straight to the app bucket.
3. `POST /api/me/photo/confirm` with the upload id copies the uploaded object to a new server-made key (`photos/<sub>/<random id>`, which no upload form can write) and deletes the upload. It then reads the copy's size and type and its first bytes. Unless the bytes are a PNG, JPEG or WebP signature matching the declared type (so no SVG, HTML or polyglot labelled as an image), the copy is deleted and the call returns 422. Otherwise the copy replaces the member's previous photo, which is deleted. Because the profile points at the copy, posting the still-valid form again cannot change a confirmed photo; such a post leaves an object that nothing uses at the upload key until the member's next upload (the copy uses `s3:GetObject` and `s3:PutObject` on `photos/*`).

Photo links are presigned GETs valid for 1 hour that serve the stored type with `Content-Disposition: inline`. `DELETE /api/me/photo` removes the photo. Deleting makes the object a noncurrent version, which the bucket's `photos/` lifecycle rule removes after a day; a current photo never expires.

Removing a member from the access group does not delete their profile or photo: nothing tells Mail when that happens, and Mail has no Cognito admin rights. Members still in the group keep seeing the removed member in the team list. To remove one, delete their `PROFILE#<sub>` item from the table and the objects under `photos/<sub>/` from the app bucket (the lifecycle rule clears the old versions). An upload that was never confirmed stays in place until the member starts another upload, so each member has at most one such object.

## Starter templates

The first `GET /api/templates` in a deployment adds the shared starter templates in `lambda/mail-function/src/starter-templates.ts`, stored as the same cleaned HTML as any template. A marker item (`SEED#starter-templates`) is written in the same conditional transaction as the templates, so they are added once: a starter that is deleted stays deleted, and concurrent first requests do not create duplicates. Starters carry `starter: true` until they are first edited. Changing the wording in `starter-templates.ts` affects only deployments that have not seeded yet; edit existing templates in the app.

## Conversation list indexes

Lists query one index partition, newest activity first, and may read several batches for a filtered page. The conditional conversation write updates the index attributes together. DynamoDB propagates those changes to global secondary indexes asynchronously.

| Index | Partition key | Holds | Serves |
| --- | --- | --- | --- |
| `gsi1` | `gsi1pk` = `MB#<mailboxId>` | One mailbox, every status | A single mailbox's views (view and search filters applied while reading) |
| `gsi2` | `gsi2pk` = `ALL` | Every mailbox, every status | All mailboxes: All, Unread, Sent |
| `gsi3` | `gsi3pk` = `ALL#<status>` | Every mailbox, one status | All mailboxes: Needs response, Resolved |

A conversation in Trash moves to other partitions of the same indexes: `gsi1pk` = `TRASH#MB#<mailboxId>` (one mailbox's Trash), `gsi2pk` = `TRASH` (Trash for all mailboxes) and `gsi3pk` = `TRASH#<status>`, which nothing lists. So no inbox view ever reads a trashed conversation, and Trash is read like any other view. A conversation being purged has only `gsi2pk` = `PURGING`, and a purged one is in no index (see "Trash").

All three sort on `activityKey` = `<lastActivityAt>#<conversationId>#<mailboxId>`, so ties break by conversation ID, then mailbox. `lambda/mail-function/table-indexes.json` is the shared definition: DynamoDB Local is created from it and `test/email-stack.test.ts` checks the CDK table against it. `ALL` and `ALL#<status>` are single partitions on purpose: a few SES mailboxes and a small E-Board write far below one conversation per second, and one partition takes 1,000 writes and 3,000 reads per second. Revisit if a high-volume mailbox (a busy Gmail account) is ever added.

When a view or search is narrower than its partition, the API filters while reading and stops when the scan reaches its 2,000-conversation budget, checked between batches; only then can a page come back short (even empty) with a `nextCursor`, which continues where it stopped. The cursor is opaque (base64url JSON of the partition and the last examined sort key) and is refused with 422 when it comes from a different partition.

## Trash

A member can move a conversation to Trash (`POST .../trash`). It leaves every inbox view and shows only in the Trash view, where anyone can open it and restore it (`POST .../restore`) with the status it had. Both need the conversation's current `version` and add an entry to its history. New inbound mail restores a trashed conversation (it lands in Needs response as usual), and so does replying from Trash; mail copied in by the historical import does not.

`purge-trash` runs daily and deletes every conversation trashed more than 30 days before the run. Each step can be repeated, so a run that stops halfway is finished by the next one:

1. The conversation row becomes a tombstone: its content (subject, participants, snippet, search text) is removed and it moves to the `PURGING` index partition. This write is conditional on the version the purge read, so a conversation restored or changed in between is kept. From then on the API answers 404 for it, and no write can change it: new mail that threads to it starts a new conversation.
2. Its other rows (messages, history) are deleted, with its parsed bodies and sent copies in the app bucket, its Message-ID index rows, and the content kept on its send attempts (the draft and recipients; the attempt keeps its key and status, so a late SES event still finds it but records nothing). The partition is read again until it is empty, which catches a row written while the tombstone went in.
3. The tombstone leaves `PURGING`. It stays in the table for good, holding only IDs and dates, so the conversation ID is never reused.

Each run first finishes the conversations left in `PURGING`. One conversation failing does not stop the others; the run then fails, which alarms (`purge-trash` errors). What it does not delete:

- The received email in the inbound bucket. Mail only reads that bucket; it is the archive the email forwarder writes and the import reads.
- The ingest marker, so a redelivery or a rerun of the import does not bring the conversation back, and the provider index and outbox rows of its sends (IDs only).
- Older object versions: the app bucket is versioned, and the `expire-noncurrent-versions` lifecycle rule removes a deleted body 30 days later. Point-in-time recovery keeps table backups for 35 days.

## Local development

Use Node 22.12 or later, 24, or 26 and later, but not 23 or 25 (the floor of Vitest and `sanitize-html` in the lock file). The root `npm ci` installs `lambda/mail-function` too (or run `npm ci` there); see [deployment](deployment.md#step-1-install-dependencies) for what it does on older Node or when Mail is not configured. `MAIL_STORE=memory npm run dev` needs no Java. For the DynamoDB checks, install Java 17 and run `sh scripts/fetch-dynamodb-local.sh` once, then `npm test` or `npm run dev`. To run the web app against this API, clone [blueprint_mail](https://github.com/stevensblueprint/blueprint_mail) next to this repository and follow its README. Tests set `POWERTOOLS_LOG_LEVEL=SILENT`; the dev server sets `POWERTOOLS_DEV=true`, so logs print as indented JSON.

There are two `MailStore` implementations: `DynamoMailStore` (`src/dynamo-store.ts`, deployed and DynamoDB Local) and `MemoryMailStore` (`src/memory-store.ts`, in process, for tests and dev without Java). Both write the same items under the same keys, built in `src/store.ts`. `npm test` runs three Vitest projects: `units`, and the service and store contract suites (`test/service.test.ts`, `test/store-contract.test.ts`) once as `memory` and once as `dynamodb`, so neither store can drift. The `dynamodb` project fails, rather than skips, without Java and DynamoDB Local; `npx vitest run --project units --project memory` runs without them.

The Discord forwarder's tests live outside its asset directory (the whole directory is zipped into the Lambda) and mock every webhook call: from the repo root, `python3 -I -B -m unittest discover -s test/python -v` (Python 3.12, standard library only).

`npm run dev` serves the API at `http://127.0.0.1:8787/api`, reseeded with fictional mail on every start, and prints which store it uses. Nothing leaves the machine:

- `MAIL_STORE=dynamodb` uses DynamoDB Local (in memory); `MAIL_STORE=memory` uses `MemoryMailStore`. Unset, it uses DynamoDB Local when Java and the jar are present, else the memory store. An explicit choice that cannot start is an error.
- `PORT` changes the port (default 8787). `MAIL_DEV_DATA_DIR` (default `.local/dev-data`) holds blobs and the outbox and is emptied on start, so give a second copy its own directory. The server checks its settings first. It creates a missing directory and adopts an empty one, writing a `.blueprint-mail-dev-data` marker that names the directory's real path and a random token. Later it empties the directory only when that marker is a regular file in this format naming this same directory. Any other directory is refused with an error and left as it was: one with other content, one holding only `blobs` and `outbox`, or one whose marker was copied from elsewhere. The earlier default, `.local/dev`, has no such marker and is left alone; delete it yourself.

- Auth is `Authorization: Bearer local-dev:<id>`. `GET /api/local-dev/users` lists the fictional users. `alice`, `bob` and `dana` are in the `eboard-mail` group and see every mailbox; `erin` is signed in but not in the group, so the API answers 403 for her. The server runs the same claim check as the deployed API. Alice has a default signature and there is one shared template, plus the starter templates once templates are first listed.
- Sends are written to `<data dir>/outbox/*.eml`. A subject containing `[simulate:unknown]`, `[simulate:rejected]` or `[simulate:throttled]` returns that outcome instead.
- `POST /api/local-dev/inbound` with `{ mailboxId, from, subject, text, inReplyTo? }` delivers a new inbound message and returns its `sesMessageId`, so the **Open email** route `/m/{mailboxId}/ses/{sesMessageId}` can be tried.
- `POST /api/local-dev/inbound-shape` with `{ mailboxId, shape, tag? }` delivers one of the fictional mail shapes in `src/local/shapes.ts` (replies above Gmail, Outlook and plain-text quoted history, forwards, invitations, a newsletter, attachments, awkward subjects, Spanish and Japanese mail, a Spanish plain-text reply, a form notice) and returns the subjects; `noticeBatch` takes `count` (1-20), and `outOfOffice` takes `inReplyTo` and `originalSubject`. Some of these shapes are part of the seed, as is a batch of three identical notices.
- Photo uploads go to `POST /local-dev/upload` and photos are served from `GET /local-dev/view`, both signed like the deployed presigned URLs; the upload route checks the same policy (key, type and size) as S3.
- It listens on 127.0.0.1 only and is not part of any Lambda bundle; deployed functions read identity only from the API Gateway JWT authorizer.

## Deploying

Install from the repository root with `npm ci`. Its `postinstall` script (`scripts/install-mail-function.mjs`) runs `npm ci --prefix lambda/mail-function`, the functions' own locked dependency tree, which synthesis bundles (`depsLockFilePath`). On Node older than 22.12 it installs only the runtime packages, and it never fails the root install when Mail is not configured; [deployment](deployment.md#step-1-install-dependencies) has the details. With `--ignore-scripts`, run that second command yourself.

Before deploying an existing stack, back up the inbound bucket, verify the deployed forwarding configuration, and review the CloudFormation change set for legacy function updates or resource replacement. Provision the shared Cognito and GitHub OIDC dependencies before the email stack: `blueprint-email-stack` imports the shared pool from `blueprint-auth-stack` and the GitHub OIDC provider from `blueprint-github-stack`.

The change set should show only these changes to existing resources. Stop and investigate any other change:

- The legacy forwarding function gets new code (the **Open email** button) even without any `MAIL_*` setting. With Mail configured it also gets `MAIL_WEB_BASE_URL` and `MAIL_LINK_MAILBOXES`. Its asset leaves out generated files (`__pycache__`, `*.pyc`, `.DS_Store` and similar, `LEGACY_ASSET_EXCLUDE`), so the code hash depends only on the source: running the Python tests before a deploy does not change it.
- aws-cdk-lib's own provider functions (S3 auto-delete objects, and the `AwsCustomResource` that activates the rule set) update in place when the installed aws-cdk-lib builds them with a different runtime or handler code. The synth tests pin them (`CDK_PROVIDER_FUNCTIONS`).
- The inbound bucket's deletion policies change (Stage 1 below).

The synth tests compare every legacy resource against `test/fixtures/email-to-discord-resources.json`, so any other difference fails `npx jest`.

The Mail table has time to live on the `ttl` attribute, which only the send-quota counters set (three days after their window starts).

The Mail table is created with its three list indexes in one deploy. CloudFormation adds or removes at most one global secondary index per table update, so once the table exists, each index change needs its own deploy.

### Inbound bucket retention

The inbound raw-mail bucket was `RemovalPolicy.DESTROY` with `autoDeleteObjects`. Its custom resource empties the bucket when the custom resource is deleted, if the bucket still has the tag `aws-cdk:auto-delete-objects=true`. The move to `Retain` takes two deploys, and Stage 2 must not ship until Stage 1 has deployed successfully. Don't delete the stack while Stage 1 is active: the custom resource can still empty the tagged bucket.

**Stage 1: retain the bucket resource.** The bucket gets `DeletionPolicy` and `UpdateReplacePolicy` `Retain`, set as raw template overrides on the `CfnBucket`. aws-cdk-lib refuses `autoDeleteObjects` unless the bucket's own removal policy is `DESTROY`, so the L2 prop stays `DESTROY`. `autoDeleteObjects`, its tag, bucket policy statement and custom resource stay. The provider function is the installed CDK's handler, which checks the tag before deleting anything and never deletes on update. The bucket's logical ID stays `EmailToDiscordConstructInboundEmailBucket0AA51E5C`. If the bucket appears in the change set, it must show **Replacement: False**.

**Stage 2: retire automatic object deletion.** In `email-to-discord-construct.ts`, replace `removalPolicy: RemovalPolicy.DESTROY, autoDeleteObjects: true` with `removalPolicy: RemovalPolicy.RETAIN`, delete the two `addOverride` lines and their `cfnEmailBucket` constant, and update the Stage 1 test. CloudFormation removes the tag and the bucket policy statement while it updates the bucket, then deletes the custom resource during cleanup. By then the bucket has no tag and the handler has no access, so nothing is emptied. Back up the bucket again first. The change set must show the bucket as **Modify** (tags) with **Replacement: False**, the bucket policy as **Modify**, and only the auto-delete custom resource, its provider function and role as **Remove**. If cleanup reports the custom resource as `DELETE_FAILED` (the handler can no longer read the bucket's tags), the update still completes and the objects stay.

### Importing older mail

Mail only ingests mail that arrives after it is deployed. `lambda/mail-function/scripts/import-history.ts` copies older mail from the inbound bucket. For each stored message it reads only the headers, builds the envelope the receipt handler would have queued (envelope recipients from SES's `Received: ... for` headers, spam/virus/SPF/DKIM/DMARC from the headers SES adds, timestamp from when the object was stored), and sends it to the ingest queue with `backfill: true`.

- Imported mail starts **resolved and read**, so it doesn't fill Needs response. Imported mail never reopens or marks unread a conversation that already exists. Later live mail on an imported conversation behaves as usual.
- Mail addressed only to mailboxes outside `--mailboxes` (for example design@) is skipped. Spam and failed-authentication flags and virus quarantine apply as for live mail.
- Ingest skips a message it already has, so the import can be rerun, and mail that arrived after the deploy is not duplicated.
- It prints counts only. Without `--send` it is a dry run.

From `lambda/mail-function`, with AWS credentials for the stack's account and region:

```
npx tsx scripts/import-history.ts --bucket <inbound bucket> --queue-url <IngestQueue URL> \
  --mailboxes hello@sitblueprint.com,npo@sitblueprint.com,sponsor@sitblueprint.com
```

Check the counts, then rerun with `--send`. Deploy the `backfill` handling first: an older ingest function treats imported mail as new.
