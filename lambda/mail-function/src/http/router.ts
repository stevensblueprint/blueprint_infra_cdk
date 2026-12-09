import type { Actor } from "../domain.js";
import { AppError } from "../errors.js";
import { errorInfo, logger } from "../log.js";
import {
  ComposeRequestSchema,
  DeleteTemplateQuerySchema,
  ListConversationsQuerySchema,
  MessagePageQuerySchema,
  parseInput,
  PhotoConfirmRequestSchema,
  PhotoUploadRequestSchema,
  ProfileUpdateSchema,
  ReplyRequestSchema,
  SignatureInputSchema,
  StatusRequestSchema,
  TemplateCreateSchema,
  TrashRequestSchema,
  TemplateUpdateSchema,
} from "../schemas.js";
import type { MailService } from "../service.js";
import type { z } from "zod";

export interface HttpRequest {
  method: string;
  /** Path starting with /api/ */
  path: string;
  query: Record<string, string | undefined>;
  body: string | undefined;
}

export interface HttpResponse {
  status: number;
  body: unknown;
}

const MAX_BODY = 6 * 1024 * 1024;
const SEG = "([A-Za-z0-9-]{1,64})";

function json(body: string | undefined): unknown {
  if (!body) throw new AppError("invalid", "A JSON body is required.");
  if (body.length > MAX_BODY) throw new AppError("invalid", "This message is too large to send. Remove an attachment and try again.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new AppError("invalid", "The body must be a JSON object.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new AppError("invalid", "The body must be a JSON object.");
  return parsed;
}

/** The request body, parsed by `schema` (422 `invalid` with the first problem otherwise). */
const body = <S extends z.ZodType>(schema: S, r: HttpRequest): z.output<S> => parseInput(schema, json(r.body));

type Handler = (m: RegExpExecArray, req: HttpRequest, actor: Actor, svc: MailService) => Promise<unknown> | unknown;

const routes: [string, RegExp, Handler][] = [
  ["GET", /^\/api\/me$/, (_m, _r, actor, svc) => svc.me(actor)],
  ["PUT", /^\/api\/me\/profile$/, (_m, r, actor, svc) => svc.updateProfile(actor, body(ProfileUpdateSchema, r))],
  ["POST", /^\/api\/me\/photo\/upload$/, (_m, r, actor, svc) => svc.photoUpload(actor, body(PhotoUploadRequestSchema, r))],
  ["POST", /^\/api\/me\/photo\/confirm$/, (_m, r, actor, svc) => svc.confirmPhoto(actor, body(PhotoConfirmRequestSchema, r).uploadId)],
  ["DELETE", /^\/api\/me\/photo$/, (_m, _r, actor, svc) => svc.removePhoto(actor)],
  ["GET", /^\/api\/team$/, (_m, _r, _actor, svc) => svc.team()],
  [
    "GET",
    /^\/api\/conversations$/,
    (_m, r, _actor, svc) => svc.listConversations(parseInput(ListConversationsQuerySchema, r.query)),
  ],
  ["GET", new RegExp(`^/api/mailboxes/${SEG}/conversations/${SEG}$`), (m, _r, actor, svc) => svc.getConversation(m[1]!, m[2]!, actor)],
  ["POST", new RegExp(`^/api/mailboxes/${SEG}/conversations/${SEG}/reply$`), (m, r, actor, svc) => svc.reply(actor, m[1]!, m[2]!, body(ReplyRequestSchema, r))],
  ["POST", /^\/api\/compose$/, (_m, r, actor, svc) => svc.compose(actor, body(ComposeRequestSchema, r))],
  ["POST", new RegExp(`^/api/mailboxes/${SEG}/conversations/${SEG}/status$`), (m, r, actor, svc) => svc.setStatus(actor, m[1]!, m[2]!, body(StatusRequestSchema, r))],
  ["POST", new RegExp(`^/api/mailboxes/${SEG}/conversations/${SEG}/trash$`), (m, r, actor, svc) => svc.trash(actor, m[1]!, m[2]!, body(TrashRequestSchema, r))],
  ["POST", new RegExp(`^/api/mailboxes/${SEG}/conversations/${SEG}/restore$`), (m, r, actor, svc) => svc.restore(actor, m[1]!, m[2]!, body(TrashRequestSchema, r))],
  [
    "GET",
    new RegExp(`^/api/mailboxes/${SEG}/conversations/${SEG}/messages$`),
    (m, r, _a, svc) => svc.messagePage(m[1]!, m[2]!, parseInput(MessagePageQuerySchema, r.query).before),
  ],
  ["GET", new RegExp(`^/api/mailboxes/${SEG}/conversations/${SEG}/messages/${SEG}$`), (m, _r, _a, svc) => svc.message(m[1]!, m[2]!, m[3]!)],
  ["GET", new RegExp(`^/api/mailboxes/${SEG}/conversations/${SEG}/messages/${SEG}/original$`), (m, _r, _a, svc) => svc.originalLink(m[1]!, m[2]!, m[3]!)],
  [
    "GET",
    new RegExp(`^/api/mailboxes/${SEG}/conversations/${SEG}/messages/${SEG}/attachments/(\\d{1,3})$`),
    (m, _r, _a, svc) => svc.attachmentLink(m[1]!, m[2]!, m[3]!, Number(m[4])),
  ],
  ["GET", /^\/api\/send-attempts\/([0-9a-fA-F-]{36})$/, (m, _r, actor, svc) => svc.sendAttempt(actor, m[1]!)],
  ["GET", new RegExp(`^/api/mailboxes/${SEG}/ses/([A-Za-z0-9-]{1,100})$`), (m, _r, _a, svc) => svc.findBySesMessage(m[1]!, m[2]!)],
  ["GET", /^\/api\/signatures$/, (_m, _r, actor, svc) => svc.listSignatures(actor)],
  ["POST", /^\/api\/signatures$/, (_m, r, actor, svc) => svc.createSignature(actor, body(SignatureInputSchema, r))],
  ["PUT", new RegExp(`^/api/signatures/${SEG}$`), (m, r, actor, svc) => svc.updateSignature(actor, m[1]!, body(SignatureInputSchema, r))],
  ["DELETE", new RegExp(`^/api/signatures/${SEG}$`), async (m, _r, actor, svc) => (await svc.deleteSignature(actor, m[1]!), { deleted: true })],
  ["GET", /^\/api\/templates$/, (_m, _r, _a, svc) => svc.listTemplates()],
  ["POST", /^\/api\/templates$/, (_m, r, actor, svc) => svc.createTemplate(actor, body(TemplateCreateSchema, r))],
  ["PUT", new RegExp(`^/api/templates/${SEG}$`), (m, r, actor, svc) => svc.updateTemplate(actor, m[1]!, body(TemplateUpdateSchema, r))],
  [
    "DELETE",
    new RegExp(`^/api/templates/${SEG}$`),
    async (m, r, _a, svc) => {
      const { expectedVersion } = parseInput(DeleteTemplateQuerySchema, r.query);
      return (await svc.deleteTemplate(m[1]!, expectedVersion), { deleted: true });
    },
  ],
];

function routeOf(req: HttpRequest): string {
  return routes.find(([method, pattern]) => method === req.method && pattern.test(req.path))?.[1].source ?? "(no route)";
}

/** `actor` is undefined without a usable identity (401), or the error for a refused one (403). */
export async function handleApi(req: HttpRequest, actor: Actor | AppError | undefined, svc: MailService): Promise<HttpResponse> {
  try {
    if (!actor) throw new AppError("unauthenticated", "Sign in to continue.");
    if (actor instanceof AppError) throw actor;
    for (const [method, pattern, handler] of routes) {
      const m = pattern.exec(req.path);
      if (m && method === req.method) return { status: 200, body: await handler(m, req, actor, svc) };
    }
    throw new AppError("not_found", "Not found");
  } catch (err) {
    if (err instanceof AppError) return { status: err.status, body: err.toBody() };
    // The route pattern, not the path: paths carry mailbox, conversation and message IDs only, but the
    // pattern is enough to find the code and keeps the log free of anything request-specific.
    logger.error("unhandled api error", { method: req.method, route: routeOf(req), error: errorInfo(err) });
    return { status: 500, body: new AppError("internal", "The mail service had an error. Try again in a moment.").toBody() };
  }
}
