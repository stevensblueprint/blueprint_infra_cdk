import email
import html
import json
import logging
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request

import boto3

logger = logging.getLogger()
logger.setLevel(logging.INFO)

EMAIL_DISCORD_MAPPINGS: dict[str, dict] = json.loads(os.environ["EMAIL_DISCORD_MAPPINGS"])
EMAIL_BUCKET = os.environ["EMAIL_BUCKET"]
FORWARD_SENDER = os.environ.get("FORWARD_SENDER", "no-reply@example.com")
# Optional "Open email" button linking to Blueprint Mail. Both must be set.
MAIL_WEB_BASE_URL = os.environ.get("MAIL_WEB_BASE_URL", "").strip().rstrip("/")
MAIL_LINK_MAILBOXES = frozenset(
    local.strip().lower()
    for local in os.environ.get("MAIL_LINK_MAILBOXES", "").split(",")
    if local.strip()
)
# Discord rejects link buttons whose URL is longer than this.
MAX_BUTTON_URL = 512
# Bound each webhook call and any rate-limit wait to leave time for the remaining receipt work.
WEBHOOK_TIMEOUT_SECONDS = 5
# Longest rate-limit wait honoured; a longer one posts without the button instead of waiting.
MAX_RETRY_AFTER_SECONDS = 5.0

s3_client = boto3.client("s3")
ses_client = boto3.client("ses")


def strip_html(html_content: str) -> str:
    text = re.sub(r"<[^>]+>", " ", html_content)
    text = html.unescape(text)
    return re.sub(r"\s+", " ", text).strip()


def extract_body(msg) -> str:
    if msg.is_multipart():
        for part in msg.walk():
            if part.get_content_type() == "text/plain":
                payload = part.get_payload(decode=True)
                if payload:
                    return payload.decode("utf-8", errors="replace")
        for part in msg.walk():
            if part.get_content_type() == "text/html":
                payload = part.get_payload(decode=True)
                if payload:
                    return strip_html(payload.decode("utf-8", errors="replace"))
    else:
        payload = msg.get_payload(decode=True)
        if payload:
            body = payload.decode("utf-8", errors="replace")
            return strip_html(body) if msg.get_content_type() == "text/html" else body
    return "(no body)"


def resolve_mapping(recipients: list[str]) -> tuple[str, dict] | None:
    """Returns the matched (lowercased) local part and its mapping."""
    for recipient in recipients:
        local = recipient.split("@")[0].lower()
        if local in EMAIL_DISCORD_MAPPINGS:
            return local, EMAIL_DISCORD_MAPPINGS[local]
    return None


def open_email_url(local: str, message_id: str) -> str | None:
    """Blueprint Mail link for this message, or None when the mailbox has no link."""
    if not MAIL_WEB_BASE_URL or local not in MAIL_LINK_MAILBOXES:
        return None
    # Blueprint Mail finds SES message IDs in any case; lowercase matches the web app's route.
    url = f"{MAIL_WEB_BASE_URL}/m/{local}/ses/{urllib.parse.quote(message_id.lower(), safe='')}"
    if len(url) > MAX_BUTTON_URL:
        logger.warning("Open email link is longer than %d characters; posting without it", MAX_BUTTON_URL)
        return None
    return url


def with_components_url(webhook_url: str) -> str:
    """Webhooks not owned by an application send components only with with_components=true."""
    parts = urllib.parse.urlsplit(webhook_url)
    query = f"{parts.query}&with_components=true" if parts.query else "with_components=true"
    return urllib.parse.urlunsplit(parts._replace(query=query))


def send_webhook(webhook_url: str, payload: dict) -> None:
    req = urllib.request.Request(
        webhook_url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"User-Agent": "AWS-Lambda", "Content-Type": "application/json"},
        method="POST",
    )
    urllib.request.urlopen(req, timeout=WEBHOOK_TIMEOUT_SECONDS)


def retry_after_seconds(error: urllib.error.HTTPError) -> float | None:
    """Discord's wait for a 429: retry_after in the JSON body, else the Retry-After header."""
    value = None
    try:
        body = json.loads(error.read() or b"{}")
        if isinstance(body, dict):
            value = body.get("retry_after")
    except (ValueError, OSError):
        pass
    if value is None and error.headers is not None:
        value = error.headers.get("Retry-After")
    try:
        seconds = float(value)
    except (TypeError, ValueError):
        return None
    return seconds if 0 <= seconds <= MAX_RETRY_AFTER_SECONDS else None


def post_to_discord(
    from_addr: str, subject: str, body: str, webhook_url: str, open_url: str | None = None
) -> None:
    MAX_BODY = 3900
    truncated = body[:MAX_BODY] + "\n*(truncated)*" if len(body) > MAX_BODY else body

    payload = {
        "embeds": [
            {
                "title": subject[:256],
                "description": f"**From:** {from_addr}\n\n{truncated}",
                "color": 0x5865F2,
            }
        ]
    }

    if open_url:
        button = {"type": 2, "style": 5, "label": "Open email", "url": open_url}
        button_url = with_components_url(webhook_url)
        button_payload = {**payload, "components": [{"type": 1, "components": [button]}]}
        try:
            send_webhook(button_url, button_payload)
            logger.info("Sent email to Discord")
            return
        except urllib.error.HTTPError as e:
            if not 400 <= e.code < 500:
                raise
            failure = e
        # Rate limited: wait as Discord asks, once, and keep the button.
        wait = retry_after_seconds(failure) if failure.code == 429 else None
        if wait is not None:
            time.sleep(wait)
            try:
                send_webhook(button_url, button_payload)
                logger.info("Sent email to Discord")
                return
            except urllib.error.HTTPError as e:
                if not 400 <= e.code < 500:
                    raise
                failure = e
        # If Discord rejected the button request with a client error, try the plain notification once.
        logger.warning("Discord refused the post with the Open email button (HTTP %d); posting without it", failure.code)

    send_webhook(webhook_url, payload)
    logger.info("Sent email to Discord")


def forward_email(from_addr: str, subject: str, body: str, forward_emails: list[str]) -> None:
    fwd_body = f"---------- Forwarded message ----------\nFrom: {from_addr}\nSubject: {subject}\n\n{body}"
    
    # Logs carry counts and outcomes only: addresses, subjects and exception text stay out of them.
    for number, recipient in enumerate(forward_emails, start=1):
        try:
            ses_client.send_email(
                Source=FORWARD_SENDER,
                Destination={"ToAddresses": [recipient]},
                Message={
                    "Subject": {"Data": f"Fwd: {subject}"},
                    "Body": {
                        "Text": {"Data": fwd_body}
                    },
                },
                ReplyToAddresses=[from_addr]
            )
            logger.info("Forwarded email (recipient %d of %d)", number, len(forward_emails))
        except Exception as e:
            logger.error("Failed to forward email (recipient %d of %d, %s)", number, len(forward_emails), type(e).__name__)


def handler(event, _context):
    for record in event["Records"]:
        ses_mail = record["ses"]["mail"]
        message_id = ses_mail["messageId"]
        common_headers = ses_mail.get("commonHeaders", {})
        subject = common_headers.get("subject", "No Subject")
        from_list = common_headers.get("from", ["Unknown"])
        from_addr = from_list[0] if from_list else "Unknown"
        recipients = record["ses"]["receipt"].get("recipients", [])

        resolved = resolve_mapping(recipients)
        if not resolved:
            logger.warning("No Discord mapping for email %s (%d recipients), skipping", message_id, len(recipients))
            continue
        local, mapping = resolved

        sender_domain = from_addr.split("@")[-1].rstrip(">").lower()
        allowed = [d.lower() for d in mapping.get("allowedSenderDomains", [])]
        if allowed and sender_domain not in allowed:
            logger.warning("Rejected email %s: sender domain not in the allowed list", message_id)
            continue

        webhook_url = mapping["webhookUrl"]
        forward_emails = mapping.get("forwardEmails", [])

        logger.info("Processing email %s", message_id)

        try:
            response = s3_client.get_object(Bucket=EMAIL_BUCKET, Key=f"emails/{message_id}")
            raw_email = response["Body"].read()
        except Exception as e:
            logger.error("Failed to read email %s from S3 (%s)", message_id, type(e).__name__)
            continue

        msg = email.message_from_bytes(raw_email)
        body = extract_body(msg)

        # Exception text and tracebacks can quote the webhook URL, which contains its token, so log
        # only the HTTP status or the exception class.
        try:
            post_to_discord(from_addr, subject, body, webhook_url, open_email_url(local, message_id))
        except urllib.error.HTTPError as e:
            logger.error("Failed to post to Discord (HTTP %d)", e.code)
        except Exception as e:
            logger.error("Failed to post to Discord (%s)", type(e).__name__)

        # Forward to registered emails
        if forward_emails:
            forward_email(from_addr, subject, body, forward_emails)

    return {"disposition": "CONTINUE"}
