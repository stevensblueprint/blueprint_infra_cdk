import sanitizeHtml from "sanitize-html";
import { ALLOWED_STYLES, htmlToText, RASTER_DATA_IMAGE } from "./parse.js";

export const MAX_COMPOSED_HTML = 200_000;

/**
 * Formatting a member can send from the rich text editor, a signature or a template. Anything else
 * (scripts, forms, iframes, event handlers, unknown tags) is removed before it is stored or sent.
 * Images may come from https or be embedded data URLs, so signature logos work in recipients' mail.
 */
const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    "p", "br", "div", "span", "strong", "b", "em", "i", "u", "s", "strike", "sub", "sup", "code", "pre",
    "a", "ul", "ol", "li", "blockquote", "h1", "h2", "h3", "hr", "img",
    "table", "thead", "tbody", "tr", "td", "th",
  ],
  allowedAttributes: {
    a: ["href", "title", "rel"],
    img: ["src", "alt", "width", "height"],
    td: ["colspan", "rowspan", "align", "valign", "width"],
    th: ["colspan", "rowspan", "align", "valign", "width"],
    table: ["width", "align", "cellpadding", "cellspacing", "border"],
    "*": ["style", "dir"],
  },
  allowedStyles: ALLOWED_STYLES,
  allowedSchemes: ["https", "http", "mailto", "tel"],
  allowedSchemesByTag: { img: ["https", "data"] },
  allowProtocolRelative: false,
  disallowedTagsMode: "discard",
  exclusiveFilter: (frame) => {
    const src = frame.attribs.src ?? "";
    return frame.tag === "img" && !(/^https:\/\//i.test(src) || RASTER_DATA_IMAGE.test(src));
  },
  // rel is always ours. No target: mail clients decide how links open.
  transformTags: {
    a: (tagName, attribs) => ({ tagName, attribs: { ...attribs, rel: "noopener noreferrer" } }),
  },
};

/** Cleans editor HTML and derives the plain-text part sent alongside it. */
export function composeBody(html: string): { html: string; text: string } {
  const clean = sanitizeHtml(html, OPTIONS).trim();
  // Plain-text part: keep link targets and list bullets readable.
  const forText = clean
    .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
      const target = href.replace(/^mailto:/i, "").replace(/&amp;/g, "&");
      return htmlToText(label).trim() === target ? label : `${label} (${target})`;
    })
    .replace(/<li\b[^>]*>/gi, "$&- ");
  return { html: clean, text: htmlToText(forText) };
}

/** True when the cleaned HTML has no visible text and no image. */
export function isBlank(clean: { html: string; text: string }): boolean {
  return !clean.text.trim() && !/<img\b/i.test(clean.html);
}
