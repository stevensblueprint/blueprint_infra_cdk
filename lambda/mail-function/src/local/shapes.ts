/**
 * Synthetic inbound mail in the shapes a club's shared inbox receives: replies above long quoted
 * history (Gmail, Outlook and plain text), forwards, calendar invitations, a link-heavy newsletter,
 * attachments, awkward subjects, non-English mail, automatic replies and a repeated notice.
 *
 * Every person, organization, address and sentence here is invented. Addresses use example.org or
 * example.com. Each builder takes an optional `tag` that is added to the subject (or, where the
 * subject must stay empty, to the body) so a test can find its own copy among others.
 */
import type { MailSpec } from "./synthetic.js";

export const HELLO = "hello@sitblueprint.com";
const US = `Stevens Blueprint <${HELLO}>`;

export interface ShapeOptions {
  tag?: string;
  /** Mailbox address the message is sent to. */
  to?: string;
}

function titled(subject: string, tag: string | undefined): string {
  return tag ? `${subject} ${tag}` : subject;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Paragraphs as a `> ` quoted plain-text block (depth 1 or 2). */
function quoteLines(paragraphs: string[], depth = 1): string {
  const mark = ">".repeat(depth);
  return paragraphs.map((p) => p.split("\n").map((l) => (l ? `${mark} ${l}` : mark)).join("\n")).join(`\n${mark}\n`);
}

// The exchange every reply shape quotes: our earlier answer, which itself quotes their first email.
const OUR_ANSWER = [
  "Hi Tomás,",
  "Thanks for the detailed overview of how Riverbend Tutoring Collective runs its spring sessions. A sign-up site that keeps the tutor roster, room bookings and family contact details in one place sounds like a good fit for one of our project teams.",
  "Before our next E-Board meeting, could you tell us roughly how many families sign up each term, who on your side would test early versions, and whether anything has to be ready before the first session in February?",
  "We usually start with a 30-minute discovery call. The project overview we share with partners is at https://projects.example.org/blueprint-overview and past project summaries are at https://projects.example.org/past-work.",
  "Best,\nAlice Ng\nStevens Blueprint E-Board",
];
const THEIR_FIRST = [
  "Hello Blueprint team,",
  "I coordinate volunteers at Riverbend Tutoring Collective, a small after-school program. Every spring we match about forty volunteer tutors with students, and right now that happens through a long email thread and two spreadsheets that never agree.",
  "We would love a simple sign-up site where families pick a time slot and tutors see their schedule. Is this the kind of project your club takes on?",
  "Thank you,\nTomás Rivera\nVolunteer coordinator, Riverbend Tutoring Collective\nhttps://riverbend.example.org",
];
const REPLY_NEW = "Thursday at 4 works for us. I’ll bring the volunteer roster so we can map shifts to the new tool.";
const REPLY_SIGN = "Tomás";
/** What a reply's list excerpt should read: the new text and sign-off only. */
export const REPLY_EXCERPT = `${REPLY_NEW} ${REPLY_SIGN}`;
const ANSWER_DATE = "Mon, Dec 7, 2026 at 3:12 PM";
const FIRST_DATE = "Fri, Dec 4, 2026 at 9:40 AM";
const TOMAS = "Tomás Rivera <tomas@riverbend.example.org>";

function htmlParagraphs(paragraphs: string[]): string {
  return paragraphs.map((p) => `<div>${p.split("\n").map(escapeHtml).join("<br>")}</div><div><br></div>`).join("");
}

/** A Gmail reply: short new text above a gmail_quote holding two earlier messages. */
export function gmailReply(o: ShapeOptions = {}): MailSpec {
  const subject = titled("Re: Spring tutoring sign-up site", o.tag);
  const html =
    `<div dir="ltr"><div>${escapeHtml(REPLY_NEW)}</div><div><br></div><div>${REPLY_SIGN}</div></div><br>` +
    `<div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">On ${ANSWER_DATE} Stevens Blueprint &lt;${HELLO}&gt; wrote:<br></div>` +
    `<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">` +
    htmlParagraphs(OUR_ANSWER) +
    `<div class="gmail_quote"><div dir="ltr" class="gmail_attr">On ${FIRST_DATE} ${escapeHtml(TOMAS)} wrote:<br></div>` +
    `<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">${htmlParagraphs(THEIR_FIRST)}</blockquote></div>` +
    `</blockquote></div>`;
  // Gmail wraps its plain-text part near 78 characters, attribution line included.
  const text =
    `Thursday at 4 works for us. I’ll bring the volunteer roster so we can map\nshifts to the new tool.\n\n${REPLY_SIGN}\n\n` +
    `On ${ANSWER_DATE} Stevens Blueprint <${HELLO}>\nwrote:\n\n` +
    `${quoteLines(OUR_ANSWER)}\n>\n> On ${FIRST_DATE} ${TOMAS}\n> wrote:\n>\n${quoteLines(THEIR_FIRST, 2)}\n`;
  return { from: TOMAS, to: o.to ?? HELLO, subject, html, text };
}

const NADIA = "Nadia Okafor <nadia@maplecoop.example.org>";

/** An Outlook (web or new Outlook) reply: new text, then the appendonsend / divRplyFwdMsg header block, then the old message. */
export function outlookReply(o: ShapeOptions = {}): MailSpec {
  const subject = titled("RE: Inventory tracker for Maple Street Food Co-op", o.tag);
  const font = 'style="font-family: Aptos, Calibri, Helvetica, sans-serif; font-size: 12pt; color: rgb(0, 0, 0);"';
  const html =
    `<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"><style type="text/css" style="display:none;"> P {margin-top:0;margin-bottom:0;} </style></head>` +
    `<body dir="ltr"><div class="elementToProof" ${font}>Friday morning is better for our board. Could we move the call to 10:30?</div>` +
    `<div class="elementToProof" ${font}><br></div><div class="elementToProof" ${font}>Nadia Okafor<br>Operations, Maple Street Food Co-op</div>` +
    `<div id="appendonsend"></div><hr style="display:inline-block;width:98%" tabindex="-1">` +
    `<div id="divRplyFwdMsg" dir="ltr"><font face="Calibri, sans-serif" style="font-size:11pt" color="#000000"><b>From:</b> Stevens Blueprint &lt;${HELLO}&gt;<br>` +
    `<b>Sent:</b> Monday, December 7, 2026 3:12 PM<br><b>To:</b> ${escapeHtml(NADIA)}<br><b>Subject:</b> Re: Inventory tracker for Maple Street Food Co-op</font><div>&nbsp;</div></div>` +
    `<div><p>Hi Nadia,</p><p>Thanks for walking us through the co-op’s stock counts. We can meet Thursday at 4 to scope an inventory tracker; the call link is https://meet.example.com/blueprint-maple.</p>` +
    `<p>Alice Ng<br>Stevens Blueprint E-Board</p></div></body></html>`;
  const text =
    "Friday morning is better for our board. Could we move the call to 10:30?\n\nNadia Okafor\nOperations, Maple Street Food Co-op\n\n" +
    `________________________________\nFrom: Stevens Blueprint <${HELLO}>\nSent: Monday, December 7, 2026 3:12 PM\nTo: ${NADIA}\nSubject: Re: Inventory tracker for Maple Street Food Co-op\n\n` +
    "Hi Nadia,\n\nThanks for walking us through the co-op’s stock counts. We can meet Thursday at 4 to scope an inventory tracker; the call link is https://meet.example.com/blueprint-maple.\n\nAlice Ng\nStevens Blueprint E-Board\n";
  return { from: NADIA, to: o.to ?? HELLO, subject, html, text };
}
export const OUTLOOK_EXCERPT = "Friday morning is better for our board. Could we move the call to 10:30? Nadia Okafor Operations, Maple Street Food Co-op";

/** A plain-text reply: "On <date>, <name> wrote:" and `> ` lines under a short new paragraph. */
export function plainReply(o: ShapeOptions = {}): MailSpec {
  const subject = titled("Re: Question about the project-team deadline", o.tag);
  const text =
    "That makes sense, thank you. I’ll apply in the fall cycle and keep an eye on the club page.\n\nSam\n\n" +
    `On Tue, Dec 8, 2026, Stevens Blueprint <${HELLO}> wrote:\n` +
    quoteLines([
      "Hi Sam,",
      "Our project-team applications closed in September, and we don’t accept late applications this term. The next cycle opens in late August; general members can still come to our build nights on Wednesdays.",
      "Alice\nStevens Blueprint E-Board",
    ]) +
    "\n";
  return { from: "Sam Okoye <sam.okoye@example.com>", to: o.to ?? HELLO, subject, text };
}
export const PLAIN_EXCERPT = "That makes sense, thank you. I’ll apply in the fall cycle and keep an eye on the club page. Sam";

const FORWARDED_BODY = [
  "Hello student organizations,",
  "The Civic Tech Fund is opening a round of microgrants for student teams that build software with local nonprofits. Awards range from $500 to $2,000 and cover hosting, domains and user-testing costs.",
  "Applications are due January 29. The guidelines are at https://civicfund.example.org/microgrants.",
  "Grants Desk\nCivic Tech Fund",
];

function gmailForwardBlock(from: string, date: string, subject: string, to: string, inner: string): string {
  return (
    `<div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">---------- Forwarded message ---------<br>` +
    `From: <strong class="gmail_sendername" dir="auto">${escapeHtml(from.replace(/ <.*$/, ""))}</strong> <span dir="auto">&lt;${escapeHtml(from.replace(/^.*<|>$/g, ""))}&gt;</span><br>` +
    `Date: ${date}<br>Subject: ${escapeHtml(subject)}<br>To: ${escapeHtml(to)}<br></div><br><br>${inner}</div>`
  );
}

/** A Gmail forward with a one-line note above the forwarded message. */
export function forward(o: ShapeOptions = {}): MailSpec {
  const subject = titled("Fwd: Community tech microgrants open", o.tag);
  const html = `<div dir="ltr">Sharing in case the nonprofit team wants to apply.<br><br>${gmailForwardBlock(
    "Grants Desk <grants@civicfund.example.org>",
    "Tue, Dec 8, 2026 at 11:02 AM",
    "Community tech microgrants open",
    "student-orgs@campuslife.example.org",
    `<div dir="ltr">${htmlParagraphs(FORWARDED_BODY)}</div>`,
  )}</div>`;
  const text =
    "Sharing in case the nonprofit team wants to apply.\n\n---------- Forwarded message ---------\nFrom: Grants Desk <grants@civicfund.example.org>\n" +
    "Date: Tue, Dec 8, 2026 at 11:02 AM\nSubject: Community tech microgrants open\nTo: <student-orgs@campuslife.example.org>\n\n\n" +
    FORWARDED_BODY.join("\n\n") +
    "\n";
  return { from: "Leah Brandt <leah.brandt@campuslife.example.org>", to: o.to ?? HELLO, subject, html, text };
}
export const FORWARDED_LINE = "The Civic Tech Fund is opening a round of microgrants";

/** A forward of a forward with no note of its own: the content is the whole message. */
export function nestedForward(o: ShapeOptions = {}): MailSpec {
  const subject = titled("Fwd: Fwd: Invitation to share the Data for Good fellowship", o.tag);
  const program =
    "<div>Dear student leaders,</div><div><br></div><div>The Data for Good fellowship pairs graduate students with community organizations for a summer of applied analytics. Please share it with members who may be interested.</div><div><br></div><div>Program office, Lakeshore Institute (fictional)</div>";
  const inner = gmailForwardBlock(
    "Program Office <fellowship@lakeshore.example.org>",
    "Mon, Dec 7, 2026 at 9:15 AM",
    "Invitation to share the Data for Good fellowship",
    "outreach@campuslife.example.org",
    `<div dir="ltr">${program}</div>`,
  );
  const outer = gmailForwardBlock(
    "Outreach Team <outreach@campuslife.example.org>",
    "Tue, Dec 8, 2026 at 2:40 PM",
    "Fwd: Invitation to share the Data for Good fellowship",
    "leah.brandt@campuslife.example.org",
    `<div dir="ltr">Please pass this on to the tech clubs.<br><br>${inner}</div>`,
  );
  const html = `<div dir="ltr"><br>${outer}</div>`;
  return { from: "Leah Brandt <leah.brandt@campuslife.example.org>", to: o.to ?? HELLO, subject, html };
}
export const NESTED_FORWARD_LINE = "The Data for Good fellowship pairs graduate students";

/** A reply that adds a scheduling note above a quoted calendar invitation. */
export function quotedInvite(o: ShapeOptions = {}): MailSpec {
  const subject = titled("Re: Invitation: Semester planning with Lumen Robotics Club @ Thu Jan 14, 2027 4pm - 5pm (EST)", o.tag);
  const invite =
    `<table cellspacing="0" cellpadding="8" border="0" style="width:100%;max-width:600px"><tr><td>` +
    `<h2 style="font-size:18px">Semester planning with Lumen Robotics Club</h2>` +
    `<p><b>When</b><br>Thursday Jan 14, 2027 ⋅ 4pm – 5pm (Eastern Time - New York)</p>` +
    `<p><b>Joining info</b><br><a href="https://meet.example.com/lumen-planning">meet.example.com/lumen-planning</a></p>` +
    `<p><b>Guests</b><br>Ravi Menon (organizer)<br>${HELLO}</p>` +
    `<p><a href="https://calendar.example.com/event?action=respond&amp;rst=1">Yes</a> <a href="https://calendar.example.com/event?action=respond&amp;rst=2">No</a> <a href="https://calendar.example.com/event?action=respond&amp;rst=3">Maybe</a></p>` +
    `<p style="color:#70757a;font-size:12px">Invitation from Example Calendar. You are receiving this because you are an attendee on the event.</p>` +
    `</td></tr></table>`;
  const html =
    `<div dir="ltr">Adding Priya from our nonprofit team, since she’s leading the spring partner projects. I can’t make the 14th, but she can take it from here.<br><br>Ravi</div><br>` +
    `<div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">On Wed, Dec 9, 2026 at 10:05 AM Ravi Menon &lt;ravi@lumenrobotics.example.org&gt; wrote:<br></div>` +
    `<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">${invite}</blockquote></div>`;
  return { from: "Ravi Menon <ravi@lumenrobotics.example.org>", to: o.to ?? HELLO, cc: "priya.n@lumenrobotics.example.org", subject, html };
}

const ICS = (uid: string, summary: string) =>
  [
    "BEGIN:VCALENDAR",
    "PRODID:-//Example Calendar//Synthetic//EN",
    "VERSION:2.0",
    "METHOD:REQUEST",
    "BEGIN:VEVENT",
    "DTSTART:20270112T170000Z",
    "DTEND:20270112T173000Z",
    `UID:${uid}@calendar.example.com`,
    "ORGANIZER;CN=Harper Quinn:mailto:harper@civicfund.example.org",
    `ATTENDEE;CN=${HELLO};ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${HELLO}`,
    `SUMMARY:${summary}`,
    "LOCATION:https://meet.example.com/partner-checkin",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

/** A calendar platform's invitation, with the event as a text/calendar alternative part. */
export function platformInvite(o: ShapeOptions = {}): MailSpec {
  const summary = "Partner check-in with Civic Tech Fund";
  const subject = titled(`Invitation: ${summary} @ Tue Jan 12, 2027 12pm - 12:30pm (EST)`, o.tag);
  const html =
    `<div><p><b>${summary}</b></p><p>Tuesday Jan 12, 2027 ⋅ 12pm – 12:30pm (Eastern Time - New York)</p>` +
    `<p>Organizer: Harper Quinn</p><p><a href="https://calendar.example.com/event?eid=partner-checkin">More details</a></p></div>`;
  const text = `${summary}\nTuesday Jan 12, 2027 ⋅ 12pm – 12:30pm (Eastern Time - New York)\nOrganizer: Harper Quinn\n`;
  return {
    from: "Harper Quinn (via Example Calendar) <calendar-notification@calendar.example.com>",
    replyTo: "harper@civicfund.example.org",
    to: o.to ?? HELLO,
    subject,
    html,
    text,
    icalEvent: { method: "REQUEST", content: ICS("partner-checkin", summary) },
  };
}

/** An invitation sent by hand, with the event as an invite.ics attachment. */
export function icsAttachmentInvite(o: ShapeOptions = {}): MailSpec {
  const summary = "Hack night planning";
  return {
    from: "Owen Park <owen@lumenrobotics.example.org>",
    to: o.to ?? HELLO,
    subject: titled("Hack night planning call", o.tag),
    text: "Hi all, the invite for our planning call is attached. Add it to your calendar and reply if the time doesn’t work.\n\nOwen",
    attachments: [{ filename: "invite.ics", content: ICS("hack-night", summary), contentType: "text/calendar; method=REQUEST" }],
  };
}

const NEWSLETTER_LINKS = [
  ["Read the full story", "https://news.example.com/winter-digest/story"],
  ["Volunteer roles", "https://news.example.com/winter-digest/volunteer"],
  ["Workshop calendar", "https://news.example.com/winter-digest/calendar"],
  ["Grant guide", "https://news.example.com/winter-digest/grants"],
  ["Mentor sign-up", "https://news.example.com/winter-digest/mentors"],
  ["Case study: Hillside Library", "https://news.example.com/winter-digest/hillside"],
  ["Case study: Northgate Clinic", "https://news.example.com/winter-digest/northgate"],
  ["Toolkit download", "https://news.example.com/winter-digest/toolkit"],
  ["Job board", "https://news.example.com/winter-digest/jobs"],
  ["Podcast episode", "https://news.example.com/winter-digest/podcast"],
  ["Donate", "https://news.example.com/winter-digest/donate"],
  ["View in browser", "https://news.example.com/winter-digest/web"],
  ["Update preferences", "https://news.example.com/preferences?u=synthetic"],
  ["Unsubscribe", "https://news.example.com/unsubscribe?u=synthetic"],
] as const;
export const NEWSLETTER_LINK_COUNT = NEWSLETTER_LINKS.length;
export const NEWSLETTER_PREHEADER = "Eight community tech stories, three new grants and a mentor drive.";

/** A long, link-heavy HTML newsletter with a head, styles, a tracking pixel and an unsubscribe footer. */
export function newsletter(o: ShapeOptions = {}): MailSpec {
  const subject = titled("Community Tech Digest: winter edition", o.tag);
  const link = (i: number) => `<a href="${NEWSLETTER_LINKS[i]![1]}" style="color:#1a5fb4;font-weight:600" target="_blank">${NEWSLETTER_LINKS[i]![0]}</a>`;
  const story = (n: number) =>
    `<tr><td style="padding:16px 24px;border-bottom:1px solid #e5e5e5"><h3 style="margin:0 0 8px;font-size:18px">Story ${n}: a volunteer team ships a tool for a neighbourhood group</h3>` +
    `<p style="margin:0 0 8px;font-size:15px;line-height:1.5">${"Students and volunteers spent the term interviewing staff, sketching screens and testing early versions with the people who would use them every week. ".repeat(4)}</p>` +
    `<p style="margin:0">${link(n % 11)}</p></td></tr>`;
  const html =
    `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Community Tech Digest</title>` +
    `<style>body{margin:0;background:#f4f4f4} .btn{background:#1a5fb4;color:#fff} @media (max-width:600px){.col{display:block!important;width:100%!important}}</style></head>` +
    `<body><div style="display:none;max-height:0;overflow:hidden">${NEWSLETTER_PREHEADER}</div>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f4f4"><tr><td align="center">` +
    `<table width="640" cellpadding="0" cellspacing="0" style="background-color:#ffffff;max-width:640px">` +
    `<tr><td style="padding:24px"><img src="https://news.example.com/logo.png" width="160" height="40" alt="Community Tech Digest"></td></tr>` +
    `<tr><td style="padding:0 24px"><h1 style="font-size:26px">Winter edition</h1><p>${link(0)} · ${link(1)} · ${link(2)}</p></td></tr>` +
    Array.from({ length: 8 }, (_, i) => story(i + 1)).join("") +
    `<tr><td style="padding:16px 24px"><table width="100%"><tr><td class="col" width="50%">${link(11)}</td><td class="col" width="50%">${link(10)}</td></tr></table></td></tr>` +
    `<tr><td style="padding:24px;font-size:12px;color:#777777">You’re receiving this because you signed up at a community tech fair. ` +
    `Community Tech Digest, 100 Example Avenue, Springfield. ${link(12)} · ${link(13)}</td></tr>` +
    `</table></td></tr></table><img src="https://news.example.com/open.gif?u=synthetic" width="1" height="1" alt=""><script>window.tracked=true</script></body></html>`;
  return {
    from: "Community Tech Digest <digest@news.example.com>",
    to: o.to ?? HELLO,
    subject,
    html,
    headers: { "List-Unsubscribe": "<https://news.example.com/unsubscribe?u=synthetic>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click", Precedence: "bulk" },
  };
}

const PDF = Buffer.from("%PDF-1.4\n% synthetic, not a real document\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n");
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6300010000000500010d0a2db40000000049454e44ae426082", "hex");
export const ATTACHMENT_NAMES = ["Riverbend budget 2027.pdf", "tutor-roster.csv", "site-sketch.png", "requirements notes.txt"] as const;

/** A message with four files attached and three links in its body; the links are not attachments. */
export function withAttachments(o: ShapeOptions = {}): MailSpec {
  return {
    from: TOMAS,
    to: o.to ?? HELLO,
    subject: titled("Documents for the sign-up site", o.tag),
    html:
      `<p>Hi Alice,</p><p>Attached are our budget, the current tutor roster, a sketch of the sign-up page and my notes. ` +
      `The shared folder is <a href="https://drive.example.com/riverbend">on our drive</a>, the old form is <a href="https://forms.example.com/riverbend-spring">here</a>, ` +
      `and our program page is <a href="https://riverbend.example.org/tutoring">riverbend.example.org/tutoring</a>.</p><p>Tomás</p>`,
    attachments: [
      { filename: ATTACHMENT_NAMES[0], content: PDF, contentType: "application/pdf" },
      { filename: ATTACHMENT_NAMES[1], content: "name,subject,availability\nTutor A,Math,Mon\nTutor B,Reading,Wed\n", contentType: "text/csv" },
      { filename: ATTACHMENT_NAMES[2], content: PNG, contentType: "image/png" },
      { filename: ATTACHMENT_NAMES[3], content: "Families need to see open slots before they sign up.\n", contentType: "text/plain" },
    ],
  };
}

export const LONG_SUBJECT =
  "Register your student organization for the Spring Involvement Fair, the Welcome Week tabling schedule, and the new club resource night (forms due Friday, January 22, so we can print table signs and assign rooms)";

export function longSubject(o: ShapeOptions = {}): MailSpec {
  return {
    from: "Campus Clubs Office <clubs@campuslife.example.org>",
    to: o.to ?? HELLO,
    subject: titled(LONG_SUBJECT, o.tag),
    text: "Hello club leaders,\n\nTabling requests for the Spring Involvement Fair are open. Each organization can book one table and name two contacts.\n\nCampus Clubs Office",
  };
}

/** One message per reply-prefix style. */
export function prefixedSubjects(o: ShapeOptions = {}): MailSpec[] {
  return ["Re: Quick follow-up", "Fwd: Mentor night recap", "RE: FW: Room booking for build night"].map((s) => ({
    from: "Jules Moreau <jules@example.com>",
    to: o.to ?? HELLO,
    subject: titled(s, o.tag),
    text: `Following up on ${s.replace(/^(re|fwd?):\s*/gi, "").toLowerCase()}.`,
  }));
}

export const EMOJI_SUBJECT = "Showcase night is confirmed 🎉";
export function emojiSubject(o: ShapeOptions = {}): MailSpec {
  return {
    from: "Mina Haddad <mina@example.org>",
    to: o.to ?? HELLO,
    subject: titled(EMOJI_SUBJECT, o.tag),
    text: "The auditorium is ours from 6 to 9 pm on April 22. I’ll send the run of show next week.",
  };
}

export const EMPTY_SUBJECT_BODY = "Hi, is the club still looking for designers this semester? I have a portfolio I can share.";
/** No subject at all; the tag, if any, goes at the end of the body. */
export function emptySubject(o: ShapeOptions = {}): MailSpec {
  return {
    from: "Kai Lindqvist <kai.l@example.com>",
    to: o.to ?? HELLO,
    subject: "",
    text: o.tag ? `${EMPTY_SUBJECT_BODY} ${o.tag}` : EMPTY_SUBJECT_BODY,
  };
}

export const SPANISH_SUBJECT = "Consulta sobre una aplicación para nuestra asociación vecinal";
export function spanish(o: ShapeOptions = {}): MailSpec {
  return {
    from: "Lucía Fernández <lucia@vecinoslaslomas.example.org>",
    to: o.to ?? HELLO,
    subject: titled(SPANISH_SUBJECT, o.tag),
    text:
      "Hola equipo de Blueprint:\n\nSomos la Asociación Vecinal Las Lomas, una organización ficticia de este ejemplo. Organizamos un banco de alimentos y nos gustaría una aplicación sencilla para coordinar a los voluntarios.\n\n¿Podríamos hablar la próxima semana?\n\nSaludos,\nLucía",
  };
}

const SPANISH_REPLY_NEW = "Perfecto, el jueves a las 4 nos viene bien. Llevaré la lista de voluntarios del banco de alimentos.";
/** What the Spanish reply's list excerpt should read: the new text and sign-off only. */
export const SPANISH_REPLY_EXCERPT = `${SPANISH_REPLY_NEW} Lucía`;

/**
 * A plain-text reply in Spanish, as Gmail writes it: the "El …, … escribió:" attribution wrapped
 * near 78 characters, a blank line, then `> ` lines.
 */
export function spanishReply(o: ShapeOptions = {}): MailSpec {
  const text =
    `${SPANISH_REPLY_NEW}\n\nLucía\n\n` +
    `El lun, 7 dic 2026 a las 15:12, Stevens Blueprint (<${HELLO}>)\nescribió:\n\n` +
    quoteLines([
      "Hola Lucía:",
      "Gracias por escribirnos. ¿Les viene bien una llamada el jueves a las 4 para hablar del banco de alimentos?",
      "Alice\nStevens Blueprint E-Board",
    ]) +
    "\n";
  return { from: "Lucía Fernández <lucia@vecinoslaslomas.example.org>", to: o.to ?? HELLO, subject: titled(`Re: ${SPANISH_SUBJECT}`, o.tag), text };
}

export const JAPANESE_SUBJECT ="ボランティア管理アプリについてのご相談";
export const JAPANESE_BODY_START = "ブループリントの皆様";
export function japanese(o: ShapeOptions = {}): MailSpec {
  return {
    from: "Haruka Sato <haruka@sakuragaoka.example.org>",
    to: o.to ?? HELLO,
    subject: titled(JAPANESE_SUBJECT, o.tag),
    text:
      "ブループリントの皆様\n\n架空の団体「さくらが丘こども食堂」の佐藤と申します。毎週のボランティアの予定をまとめるためのアプリを作っていただけないかと考え、ご連絡しました。来週どこかでお話しできれば幸いです。\n\nよろしくお願いいたします。\n佐藤",
  };
}

/** An out-of-office answer to a message we sent (`ourMessageId`), as Outlook sends one. */
export function outOfOffice(ourMessageId: string, originalSubject: string, o: ShapeOptions = {}): MailSpec {
  return {
    from: TOMAS,
    to: o.to ?? HELLO,
    subject: `Automatic reply: ${originalSubject}`,
    inReplyTo: ourMessageId,
    references: ourMessageId,
    text: "I’m away until January 4 with limited access to email. For anything urgent about spring tutoring, contact programs@riverbend.example.org.\n\nTomás",
    headers: { "Auto-Submitted": "auto-replied", "X-Auto-Response-Suppress": "All" },
  };
}

/** A form platform's notice of a new response. */
export function formNotification(o: ShapeOptions = {}): MailSpec {
  return {
    from: "Example Forms <no-reply@forms.example.com>",
    to: o.to ?? HELLO,
    subject: titled("New submission to Project interest form", o.tag),
    html:
      `<p>Your form <b>Project interest form</b> has a new response.</p>` +
      `<table cellpadding="6" border="1" style="border-collapse:collapse"><tr><th>Organization</th><td>Oak Hollow Animal Rescue (fictional)</td></tr>` +
      `<tr><th>Need</th><td>Adoption listings that volunteers can update</td></tr></table>` +
      `<p><a href="https://forms.example.com/responses/project-interest">View all responses</a></p>`,
    headers: { "Auto-Submitted": "auto-generated" },
  };
}

export const BATCH_SUBJECT = "Learn about open officer roles: info session Thursday";
export const BATCH_TEXT =
  "Hi everyone, the Student Activities Board is holding an info session on open officer roles this Thursday at 6 pm in the Student Center, room 204. Slides will be shared afterwards.";

/** `count` copies of one announcement: same subject and text, each with its own Message-ID and no References. */
export function noticeBatch(count = 13, o: ShapeOptions = {}): MailSpec[] {
  return Array.from({ length: count }, () => ({
    from: "Student Activities Board <sab@campuslife.example.org>",
    to: o.to ?? HELLO,
    subject: titled(BATCH_SUBJECT, o.tag),
    text: BATCH_TEXT,
  }));
}
