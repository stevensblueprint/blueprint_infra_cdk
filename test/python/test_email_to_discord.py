"""Tests for lambda/email-to-discord-function/main.py (standard library only; nothing is sent).

Run from the repository root:
    python3 -I -B -m unittest discover -s test/python -v
"""

import email.message
import importlib.util
import io
import json
import os
import sys
import types
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

MAIN = Path(__file__).resolve().parents[2] / "lambda" / "email-to-discord-function" / "main.py"
WEBHOOK = "https://discord.example.com/api/webhooks/1/token"


def load_main():
    """Imports main.py with boto3 stubbed and fictional configuration."""
    boto3 = types.ModuleType("boto3")
    boto3.client = lambda *_a, **_k: mock.MagicMock()
    env = {
        "EMAIL_DISCORD_MAPPINGS": json.dumps(
            {
                "hello": {"webhookUrl": WEBHOOK, "allowedSenderDomains": []},
                "npo": {"webhookUrl": WEBHOOK + "?thread_id=7", "allowedSenderDomains": []},
                "legacy": {"webhookUrl": WEBHOOK, "allowedSenderDomains": []},
            }
        ),
        "EMAIL_BUCKET": "inbound-example",
        "MAIL_WEB_BASE_URL": "https://mail.example.org",
        "MAIL_LINK_MAILBOXES": "hello,npo",
    }
    with mock.patch.dict(sys.modules, {"boto3": boto3}), mock.patch.dict(os.environ, env, clear=False):
        spec = importlib.util.spec_from_file_location("email_to_discord_main", MAIN)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    return module


def http_error(code, body=b"", headers=None):
    hdrs = email.message.Message()
    for k, v in (headers or {}).items():
        hdrs[k] = v
    return urllib.error.HTTPError(WEBHOOK, code, "error", hdrs, io.BytesIO(body))


class Posts:
    """Stands in for urllib.request.urlopen: records each request and answers from a script."""

    def __init__(self, *answers):
        self.answers = list(answers)
        self.requests = []
        self.timeouts = []

    def __call__(self, req, timeout=None):
        self.requests.append(req)
        self.timeouts.append(timeout)
        answer = self.answers.pop(0) if self.answers else None
        if isinstance(answer, Exception):
            raise answer
        return mock.MagicMock()

    def bodies(self):
        return [json.loads(r.data) for r in self.requests]

    def urls(self):
        return [r.full_url for r in self.requests]


class PostToDiscordTest(unittest.TestCase):
    def setUp(self):
        self.main = load_main()
        self.url = self.main.open_email_url("hello", "abc123")
        self.sleep = mock.patch("time.sleep").start()
        self.addCleanup(mock.patch.stopall)

    def post(self, posts):
        with mock.patch.object(self.main.urllib.request, "urlopen", posts):
            self.main.post_to_discord("pat@partner.example.org", "Hello", "Body", WEBHOOK, self.url)

    def test_button_post_succeeds_once_with_a_timeout(self):
        posts = Posts(None)
        self.post(posts)
        self.assertEqual(len(posts.requests), 1)
        self.assertIn("with_components=true", posts.urls()[0])
        self.assertEqual(posts.bodies()[0]["components"][0]["components"][0]["url"], "https://mail.example.org/m/hello/ses/abc123")
        self.assertIsNotNone(posts.timeouts[0])
        self.assertLessEqual(posts.timeouts[0], 10)

    def test_rate_limited_button_post_waits_retry_after_once_and_keeps_the_button(self):
        posts = Posts(http_error(429, b'{"retry_after": 0.5, "global": false}'), None)
        self.post(posts)
        self.assertEqual(len(posts.requests), 2)
        self.assertTrue(all("components" in b for b in posts.bodies()))
        self.sleep.assert_called_once_with(0.5)

    def test_rate_limit_uses_the_retry_after_header_when_the_body_has_none(self):
        posts = Posts(http_error(429, b"", {"Retry-After": "2"}), None)
        self.post(posts)
        self.sleep.assert_called_once_with(2.0)
        self.assertTrue(all("components" in b for b in posts.bodies()))

    def test_a_second_rate_limit_falls_back_once_without_the_button_and_never_loops(self):
        posts = Posts(http_error(429, b'{"retry_after": 0.2}'), http_error(429, b'{"retry_after": 0.2}'), None)
        self.post(posts)
        self.assertEqual(len(posts.requests), 3)
        self.assertNotIn("components", posts.bodies()[2])
        self.assertEqual(posts.urls()[2], WEBHOOK)
        self.assertEqual(self.sleep.call_count, 1)

    def test_a_long_retry_after_is_not_waited_for(self):
        posts = Posts(http_error(429, b'{"retry_after": 120}'), None)
        self.post(posts)
        self.sleep.assert_not_called()
        self.assertEqual(len(posts.requests), 2)
        self.assertNotIn("components", posts.bodies()[1])

    def test_another_4xx_keeps_the_fallback_without_the_button(self):
        posts = Posts(http_error(400, b'{"message": "Invalid Form Body"}'), None)
        self.post(posts)
        self.assertEqual(len(posts.requests), 2)
        self.assertNotIn("components", posts.bodies()[1])
        self.assertEqual(posts.urls()[1], WEBHOOK)
        self.sleep.assert_not_called()

    def test_a_5xx_is_raised_for_the_caller_to_log(self):
        posts = Posts(http_error(502))
        with self.assertRaises(urllib.error.HTTPError):
            self.post(posts)
        self.assertEqual(len(posts.requests), 1)

    def test_mailboxes_without_a_link_post_the_plain_embed(self):
        posts = Posts(None)
        with mock.patch.object(self.main.urllib.request, "urlopen", posts):
            self.main.post_to_discord("pat@partner.example.org", "Hello", "Body", WEBHOOK, None)
        self.assertEqual(posts.urls(), [WEBHOOK])
        self.assertEqual(posts.bodies(), [{"embeds": [{"title": "Hello", "description": "**From:** pat@partner.example.org\n\nBody", "color": 0x5865F2}]}])


class HandlerLogTest(unittest.TestCase):
    """Webhook delivery logs carry outcomes and status codes, never the webhook URL or the subject."""

    SUBJECT = "Quarterly budget draft"

    def setUp(self):
        self.main = load_main()
        self.main.s3_client.get_object.return_value = {"Body": io.BytesIO(b"Subject: x\r\n\r\nBody")}

    def run_handler(self, posts):
        event = {
            "Records": [
                {
                    "ses": {
                        "mail": {"messageId": "abc123", "commonHeaders": {"subject": self.SUBJECT, "from": ["pat@partner.example.org"]}},
                        "receipt": {"recipients": ["hello@example.org"]},
                    }
                }
            ]
        }
        with mock.patch.object(self.main.urllib.request, "urlopen", posts), self.assertLogs(level="INFO") as logs:
            self.main.handler(event, None)
        return logs.records

    def webhook_records(self, records):
        return [r for r in records if "Discord" in r.getMessage()]

    def test_a_successful_post_logs_a_static_message(self):
        records = self.webhook_records(self.run_handler(Posts(None)))
        self.assertEqual([r.getMessage() for r in records], ["Sent email to Discord"])

    def test_an_http_failure_logs_only_its_status(self):
        records = self.webhook_records(self.run_handler(Posts(http_error(502))))
        self.assertEqual([r.getMessage() for r in records], ["Failed to post to Discord (HTTP 502)"])
        self.assertIsNone(records[0].exc_info)

    def test_other_failures_log_only_the_exception_class(self):
        records = self.run_handler(Posts(ValueError(f"unknown url type: {WEBHOOK}")))
        failures = [r for r in records if r.levelname == "ERROR"]
        self.assertEqual([r.getMessage() for r in failures], ["Failed to post to Discord (ValueError)"])
        self.assertIsNone(failures[0].exc_info)
        self.assertFalse(any(WEBHOOK in r.getMessage() for r in records))


class LinkTest(unittest.TestCase):
    def setUp(self):
        self.main = load_main()

    def test_link_uses_the_lowercased_ses_message_id(self):
        # Blueprint Mail looks message IDs up case-insensitively; the web app's route accepts lowercase.
        url = self.main.open_email_url("hello", "EXAMPLE7c191be45-e9aedb9a-000000")
        self.assertEqual(url, "https://mail.example.org/m/hello/ses/example7c191be45-e9aedb9a-000000")

    def test_no_link_for_mailboxes_outside_blueprint_mail(self):
        self.assertIsNone(self.main.open_email_url("legacy", "abc"))

    def test_multi_recipient_mail_notifies_only_the_first_mapped_recipient(self):
        # Legacy behaviour, kept on purpose: one Discord post per email.
        self.assertEqual(self.main.resolve_mapping(["hello@example.org", "npo@example.org"])[0], "hello")


if __name__ == "__main__":
    unittest.main()


class MetadataOnlyLogTest(unittest.TestCase):
    """Every handler path logs IDs, counts and outcomes only: never a subject, address or exception text."""

    SUBJECT = "Your sign-in code is 482913"
    SENDER = "pat@partner.example.org"
    FORWARD_TO = "board-archive@example.org"
    SECRET_TEXT = "AccessDenied for pat@partner.example.org"

    def load(self, mapping_overrides=None):
        main = load_main()
        mapping = {"webhookUrl": WEBHOOK, "allowedSenderDomains": [], "forwardEmails": [self.FORWARD_TO]}
        mapping.update(mapping_overrides or {})
        main.EMAIL_DISCORD_MAPPINGS = {"hello": mapping}
        main.s3_client.get_object.return_value = {"Body": io.BytesIO(b"Subject: x\r\n\r\nBody")}
        return main

    def run_handler(self, main, recipients=("hello@example.org",), posts=None):
        event = {
            "Records": [
                {
                    "ses": {
                        "mail": {"messageId": "abc123", "commonHeaders": {"subject": self.SUBJECT, "from": [self.SENDER]}},
                        "receipt": {"recipients": list(recipients)},
                    }
                }
            ]
        }
        with mock.patch.object(main.urllib.request, "urlopen", posts or Posts(None)), self.assertLogs(level="INFO") as logs:
            result = main.handler(event, None)
        self.assertEqual(result, {"disposition": "CONTINUE"})
        return logs.records

    def assert_metadata_only(self, records):
        for r in records:
            text = r.getMessage()
            for private in (self.SUBJECT, "482913", self.SENDER, "partner.example.org", self.FORWARD_TO, "hello@example.org", "someone@example.org", WEBHOOK, self.SECRET_TEXT):
                self.assertNotIn(private, text)
            self.assertIsNone(r.exc_info)

    def test_post_and_forward(self):
        main = self.load()
        records = self.run_handler(main)
        self.assert_metadata_only(records)
        # Delivery is unchanged: one forward, to the mapped address, with the subject.
        main.ses_client.send_email.assert_called_once()
        kwargs = main.ses_client.send_email.call_args.kwargs
        self.assertEqual(kwargs["Destination"], {"ToAddresses": [self.FORWARD_TO]})
        self.assertEqual(kwargs["Message"]["Subject"]["Data"], f"Fwd: {self.SUBJECT}")
        self.assertEqual(kwargs["ReplyToAddresses"], [self.SENDER])

    def test_forward_failure(self):
        main = self.load()
        main.ses_client.send_email.side_effect = RuntimeError(self.SECRET_TEXT)
        records = self.run_handler(main)
        self.assert_metadata_only(records)
        self.assertTrue(any(r.levelname == "ERROR" and "RuntimeError" in r.getMessage() for r in records))

    def test_unmapped_recipient(self):
        main = self.load()
        records = self.run_handler(main, recipients=("someone@example.org",))
        self.assert_metadata_only(records)
        main.ses_client.send_email.assert_not_called()

    def test_rejected_sender(self):
        main = self.load({"allowedSenderDomains": ["example.com"]})
        posts = Posts(None)
        records = self.run_handler(main, posts=posts)
        self.assert_metadata_only(records)
        self.assertEqual(posts.requests, [])
        main.ses_client.send_email.assert_not_called()

    def test_archive_read_failure(self):
        main = self.load()
        main.s3_client.get_object.side_effect = RuntimeError(self.SECRET_TEXT)
        records = self.run_handler(main)
        self.assert_metadata_only(records)
        self.assertTrue(any(r.levelname == "ERROR" and "RuntimeError" in r.getMessage() for r in records))
