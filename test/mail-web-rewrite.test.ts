import { MAIL_WEB_REWRITE_FUNCTION_CODE } from "../lib/constructs/mail-web-construct";

type Request = { uri: string; querystring?: Record<string, { value: string }> };
/** The CloudFront Function source, evaluated as the runtime would: a top-level `handler`. */
const handler = new Function(`${MAIL_WEB_REWRITE_FUNCTION_CODE}\nreturn handler;`)() as (event: {
  request: Request;
}) => Request;

const rewrite = (uri: string) => handler({ request: { uri } }).uri;

describe("Mail web SPA rewrite (CloudFront Function)", () => {
  test.each([
    ["/", "/index.html"],
    ["/m/hello/c/abc", "/index.html"],
    ["/m/hello/ses/0100abc-def", "/index.html"],
    ["/callback", "/index.html"],
    ["/logout", "/index.html"],
    ["/m/hello/", "/index.html"],
    ["/assets/index-abc.js", "/assets/index-abc.js"],
    ["/favicon.ico", "/favicon.ico"],
    ["/fonts/inter-400.woff2", "/fonts/inter-400.woff2"],
    ["/index.html", "/index.html"],
    ["/api/me", "/api/me"],
    ["/api/mailboxes/hello/conversations/x", "/api/mailboxes/hello/conversations/x"],
    ["/api", "/api"],
  ])("%s -> %s", (uri, expected) => {
    expect(rewrite(uri)).toBe(expected);
  });

  test("keeps the query string, so /callback?code=... still reaches the app with its code", () => {
    const querystring = { code: { value: "abc" }, state: { value: "xyz" } };
    expect(handler({ request: { uri: "/callback", querystring } })).toEqual({ uri: "/index.html", querystring });
  });

  test("only /api and /api/... are API paths", () => {
    expect(rewrite("/apiary")).toBe("/index.html");
    expect(rewrite("/m/api/c/abc")).toBe("/index.html");
  });
});
