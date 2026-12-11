import * as fs from "fs";
import * as path from "path";
import { Construct } from "constructs";
import { z } from "zod";
import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  aws_apigateway as apigw,
  aws_apigatewayv2 as apigwv2,
  aws_cloudwatch as cloudwatch,
  aws_cloudwatch_actions as cwActions,
  aws_cognito as cognito,
  aws_dynamodb as dynamodb,
  aws_events as events,
  aws_events_targets as eventTargets,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_lambda_destinations as lambdaDestinations,
  aws_logs as logs,
  aws_s3 as s3,
  aws_ses as ses,
  aws_sns as sns,
  aws_sns_subscriptions as snsSubs,
  aws_sqs as sqs,
} from "aws-cdk-lib";
import { HttpJwtAuthorizer } from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import * as sesActions from "aws-cdk-lib/aws-ses-actions";
import { MailWebConstruct, MailWebHosting } from "./mail-web-construct";

/** Settings and images for Mail's managed login page (see MailManagedLoginBranding). */
const MAIL_LOGIN_DIR = path.join(__dirname, "mail-login");
const loginAsset = (file: string): string => fs.readFileSync(path.join(MAIL_LOGIN_DIR, file)).toString("base64");

/** Resources from other stacks that Blueprint Mail builds on */
export interface MailSharedResources extends MailWebHosting {
  /** The shared blueprint-users pool (blueprint-auth-stack); Mail adds a group and an app client to it */
  readonly userPool: cognito.IUserPool;
  /** Base URL of the shared pool's managed login domain, e.g. https://auth.sitblueprint.com */
  readonly loginUrl: string;
}

export const MAIL_PROVIDERS = ["ses", "gmail", "graph"] as const;
export type MailProvider = (typeof MAIL_PROVIDERS)[number];
/**
 * Status of a conversation that inbound mail starts in a mailbox. Must match INBOUND_STATUSES in
 * lambda/mail-function/src/config.ts (checked in test/mail-config.test.ts).
 */
export const MAIL_INBOUND_STATUSES = ["needs_response", "resolved"] as const;
export type MailInboundStatus = (typeof MAIL_INBOUND_STATUSES)[number];

/**
 * One entry of `MAILBOXES_JSON` (docs/blueprint_mail.md). Every member of the
 * Mail access group can use every mailbox.
 */
export interface MailboxConfig {
  /** For SES mailboxes, the address's local part: Discord "Open email" links use it as the mailbox id */
  readonly id: string;
  readonly provider: MailProvider;
  readonly address: string;
  readonly displayName: string;
  readonly statusDetail?: string;
  /**
   * Default `needs_response`. `resolved`: mail nobody answers (design@ only receives sign-in codes).
   * New conversations start resolved and unread, and inbound mail keeps an existing conversation's status.
   */
  readonly inboundStatus?: MailInboundStatus;
}

export interface MailConfig {
  readonly mailboxes: MailboxConfig[];
  /** e.g. https://mail.sitblueprint.com, no trailing slash */
  readonly webBaseUrl: string;
  /**
   * Exact browser origins allowed by the HTTP API CORS configuration. Empty:
   * no CORS. The web app calls /api on its own origin through CloudFront and
   * local development uses the Vite proxy, so neither needs CORS.
   */
  readonly allowedOrigins: string[];
  /** Cognito group in the shared pool whose members may use Blueprint Mail */
  readonly accessGroup: string;
  /**
   * Organisation name in the From line of sent mail: "Rosa Diaz (Stevens Blueprint)", or the
   * organisation alone when no member is attached. Must pass SENDER_ORGANIZATION_UNSAFE.
   */
  readonly senderOrganization: string;
  readonly callbackUrls: string[];
  readonly logoutUrls: string[];
  readonly alertEmail?: string;
  /** Only when the inbound bucket is encrypted with a customer-managed KMS key */
  readonly inboundKmsKeyArn?: string;
  readonly sendQuotaPerUserHour: number;
  readonly sendQuotaGlobalDay: number;
}

export interface MailConstructProps extends MailConfig {
  readonly domainName: string;
  /** Existing inbound bucket written by the legacy receipt rule (read-only here) */
  readonly inboundBucket: s3.IBucket;
  readonly ruleSet: ses.IReceiptRuleSet;
  /** Existing rule whose S3 action writes `emails/<messageId>`; the mail rule runs after it */
  readonly afterRule: ses.IReceiptRule;
  /** Envelope recipients of `afterRule`. Every SES mailbox must be one of them, or its raw mail is never stored */
  readonly afterRuleRecipients: string[];
  readonly shared: MailSharedResources;
}

export const MAIL_CONFIGURATION_SET_NAME = "blueprint-mail";
export const DEFAULT_MAIL_ACCESS_GROUP = "eboard-mail";
export const DEFAULT_MAIL_SENDER_ORGANIZATION = "Stevens Blueprint";
/**
 * Characters a From name cannot carry: control characters, quotes, angle brackets, parentheses,
 * backslash and the address specials. Must stay identical to SENDER_NAME_UNSAFE in
 * lambda/mail-function/src/sender.ts (checked in test/mail-config.test.ts), so the function never
 * refuses a value this check accepted.
 */
export const SENDER_ORGANIZATION_UNSAFE = /[\u0000-\u001f\u007f"<>()\\@,;:[\]]/;
const MAX_SENDER_ORGANIZATION = 64;
/** Member profile photos in the app bucket, under photos/<sub>/<random id> */
const PHOTOS_PREFIX = "photos/";
export const MAIL_RECEIPT_RULE_NAME = "blueprint-mail-receipt";
export const INBOUND_PREFIX = "emails/";
/**
 * Methods the web inbox API routes (lambda/mail-function/src/http/router.ts).
 * Each gets its own authorized route instead of one ANY route: an authorized
 * ANY route would also catch the browser's unauthenticated OPTIONS preflight
 * and answer it with 401 and no CORS headers. With no OPTIONS route, API
 * Gateway answers preflights from the CORS configuration itself.
 */
export const MAIL_API_METHODS = ["GET", "POST", "PUT", "DELETE"] as const;

const MAILBOX_ID = /^[a-z0-9-]{1,32}$/;
const KMS_KEY_ARN = /^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[A-Za-z0-9-]+$/;
/** No spaces, brackets or commas: the JWT authorizer passes cognito:groups to Lambda as "[a b]" */
const COGNITO_GROUP_NAME = /^[A-Za-z0-9_-]{1,128}$/;
/**
 * The functions parse mailboxes with zod's `z.email()` (lambda/mail-function/src/config.ts), so synth
 * uses the same check: an address synth accepts never stops the functions from starting.
 */
const MAILBOX_ADDRESS = z.email();
/** The alert topic's subscription address; SNS confirms it by mail. */
const SIMPLE_EMAIL = /^[^\s@]+@[^\s@]+$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);
/** Synth-time ceiling for MAIL_SEND_QUOTA_GLOBAL_DAY. Raise it only after the account's SES sending quota is raised. */
const SES_DAILY_LIMIT = 50_000;
/** Lambda caps all environment variables of one function at 4 KB */
const MAX_MAILBOXES_JSON_BYTES = 3_000;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** https anywhere, http only for local development hosts */
function isAllowedScheme(url: URL): boolean {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))
  );
}

/**
 * Cross-field rules for Blueprint Mail configuration. Returns every problem
 * found; an empty list means the configuration is usable. Shared by the env
 * parser (bin/mail-config.ts) and MailConstruct, so a stack built from
 * explicit props is held to the same rules as one built from `.env`.
 */
export function validateMailConfig(
  config: MailConfig,
  context: { domainName: string; afterRuleRecipients: string[] },
): string[] {
  const errors: string[] = [];
  const domainSuffix = `@${context.domainName.toLowerCase()}`;
  const storedRecipients = new Set(
    context.afterRuleRecipients.map((r) => r.toLowerCase()),
  );

  if (config.mailboxes.length === 0) {
    errors.push("MAIL_MAILBOXES must contain at least one mailbox");
  }
  const ids = new Set<string>();
  const addresses = new Set<string>();
  for (const m of config.mailboxes) {
    const label = `mailbox "${m.id}"`;
    if (!MAILBOX_ID.test(m.id)) {
      errors.push(`${label}: id must match ${MAILBOX_ID}`);
    }
    if (ids.has(m.id)) errors.push(`${label}: duplicate id`);
    ids.add(m.id);
    if (!MAIL_PROVIDERS.includes(m.provider)) {
      errors.push(`${label}: provider must be one of ${MAIL_PROVIDERS.join(", ")}`);
    }
    if (m.address !== m.address.toLowerCase() || !MAILBOX_ADDRESS.safeParse(m.address).success) {
      errors.push(`${label}: address must be a lowercase email address`);
    }
    if (addresses.has(m.address)) errors.push(`${label}: duplicate address ${m.address}`);
    addresses.add(m.address);
    if (m.displayName.length < 1 || m.displayName.length > 80) {
      errors.push(`${label}: displayName must be 1-80 characters`);
    }
    if (m.provider === "ses") {
      if (!m.address.endsWith(domainSuffix)) {
        errors.push(`${label}: SES address ${m.address} must end with ${domainSuffix}`);
      } else if (!storedRecipients.has(m.address)) {
        errors.push(
          `${label}: ${m.address} is not a recipient of the existing receipt rule (EMAIL_DISCORD_MAPPINGS), so its raw mail would never be stored in the inbound bucket`,
        );
      }
      // The legacy Discord forwarding links to /m/<local part>/ses/<messageId>.
      if (m.address.split("@")[0] !== m.id) {
        errors.push(`${label}: an SES mailbox id must equal its address's local part (${m.address.split("@")[0]})`);
      }
    }
    if (m.statusDetail !== undefined && m.statusDetail.length > 200) {
      errors.push(`${label}: statusDetail must be at most 200 characters`);
    }
    if (m.inboundStatus !== undefined && !MAIL_INBOUND_STATUSES.includes(m.inboundStatus)) {
      errors.push(`${label}: inboundStatus must be one of ${MAIL_INBOUND_STATUSES.join(", ")} (got ${JSON.stringify(m.inboundStatus)})`);
    }
  }
  if (config.mailboxes.length > 0 && !config.mailboxes.some((m) => m.provider === "ses")) {
    // An SES receipt rule with no recipients matches every address on the domain.
    errors.push("MAIL_MAILBOXES must contain at least one SES mailbox");
  }
  if (Buffer.byteLength(JSON.stringify(config.mailboxes), "utf8") > MAX_MAILBOXES_JSON_BYTES) {
    errors.push(`MAIL_MAILBOXES is too large for a Lambda environment (max ${MAX_MAILBOXES_JSON_BYTES} bytes)`);
  }

  const web = parseUrl(config.webBaseUrl);
  if (
    !web ||
    web.protocol !== "https:" ||
    config.webBaseUrl.endsWith("/") ||
    web.search !== "" ||
    web.hash !== "" ||
    web.username !== "" ||
    web.password !== ""
  ) {
    errors.push("MAIL_WEB_BASE_URL must be an https URL without a trailing slash, query or fragment");
  } else if (
    web.pathname !== "/" ||
    web.port !== "" ||
    !new RegExp(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.${escapeRegExp(context.domainName.toLowerCase())}$`).test(web.hostname)
  ) {
    // The web distribution's alias record goes in DOMAIN_NAME's hosted zone,
    // and the shared certificate covers one level of subdomain.
    errors.push(`MAIL_WEB_BASE_URL must be https://<subdomain>.${context.domainName} with no path or port`);
  }

  for (const origin of config.allowedOrigins) {
    const url = parseUrl(origin);
    if (!url || url.origin !== origin || !isAllowedScheme(url)) {
      errors.push(
        `MAIL_ALLOWED_ORIGINS: "${origin}" must be an exact https origin (http only for localhost)`,
      );
    }
  }

  for (const [name, urls] of [
    ["MAIL_CALLBACK_URLS", config.callbackUrls],
    ["MAIL_LOGOUT_URLS", config.logoutUrls],
  ] as const) {
    if (urls.length === 0) errors.push(`${name} must list at least one URL`);
    for (const u of urls) {
      const url = parseUrl(u);
      if (!url || !isAllowedScheme(url) || url.hash !== "" || url.username !== "" || url.password !== "") {
        errors.push(`${name}: "${u}" must be an https URL (http only for localhost) without a fragment`);
      }
    }
  }

  if (!COGNITO_GROUP_NAME.test(config.accessGroup)) {
    errors.push("MAIL_ACCESS_GROUP must be 1-128 letters, digits, hyphens or underscores");
  }
  const org = config.senderOrganization;
  if (
    org.length < 1 ||
    org.length > MAX_SENDER_ORGANIZATION ||
    org !== org.trim() ||
    SENDER_ORGANIZATION_UNSAFE.test(org)
  ) {
    errors.push(
      `MAIL_SENDER_ORGANIZATION must be 1-${MAX_SENDER_ORGANIZATION} characters without control characters, quotes, angle brackets, parentheses, backslashes or @,;:[]`,
    );
  }

  if (config.alertEmail !== undefined && !SIMPLE_EMAIL.test(config.alertEmail)) {
    errors.push("MAIL_ALERT_EMAIL must be an email address");
  }
  if (config.inboundKmsKeyArn !== undefined && !KMS_KEY_ARN.test(config.inboundKmsKeyArn)) {
    errors.push("MAIL_INBOUND_KMS_KEY_ARN must be a KMS key ARN");
  }
  for (const [name, value] of [
    ["MAIL_SEND_QUOTA_PER_USER_HOUR", config.sendQuotaPerUserHour],
    ["MAIL_SEND_QUOTA_GLOBAL_DAY", config.sendQuotaGlobalDay],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1) {
      errors.push(`${name} must be a positive integer`);
    }
  }
  if (config.sendQuotaGlobalDay > SES_DAILY_LIMIT) {
    errors.push(`MAIL_SEND_QUOTA_GLOBAL_DAY must not exceed the SES limit of ${SES_DAILY_LIMIT}`);
  }
  if (config.sendQuotaPerUserHour > config.sendQuotaGlobalDay) {
    errors.push("MAIL_SEND_QUOTA_PER_USER_HOUR must not exceed MAIL_SEND_QUOTA_GLOBAL_DAY");
  }
  return errors;
}

/** Throws with every problem `validateMailConfig` finds. */
export function assertValidMailConfig(
  config: MailConfig,
  context: { domainName: string; afterRuleRecipients: string[] },
): void {
  const errors = validateMailConfig(config, context);
  if (errors.length > 0) {
    throw new Error(`Invalid Blueprint Mail configuration:\n- ${errors.join("\n- ")}`);
  }
}

const MAIL_FUNCTION_ROOT = path.join(__dirname, "../../lambda/mail-function");

/** Runtime of the mail functions; esbuild compiles for the same Node.js major. */
export const MAIL_FUNCTION_RUNTIME = lambda.Runtime.NODEJS_24_X;
export const MAIL_ESBUILD_TARGET = (() => {
  const major = /^nodejs(\d+)\.x$/.exec(MAIL_FUNCTION_RUNTIME.name)?.[1];
  if (!major) throw new Error(`Unexpected mail function runtime ${MAIL_FUNCTION_RUNTIME.name}`);
  return `node${major}`;
})();

/** Lets CommonJS dependencies call `require` from the ESM bundle. */
const ESM_REQUIRE_BANNER =
  "import { createRequire as __blueprintMailCreateRequire } from 'node:module'; const require = __blueprintMailCreateRequire(import.meta.url);";

interface MailFunctionOptions {
  readonly timeout: Duration;
  readonly memorySize: number;
  readonly description: string;
  readonly environment: Record<string, string>;
}

/**
 * Blueprint Mail (docs/blueprint_mail.md): table, app bucket, queues, Lambda
 * handlers, HTTP API, Cognito group and app client, SES configuration set, receipt rule and
 * alarms. Adds resources only; the legacy email-to-Discord resources are
 * referenced, never modified.
 */
export class MailConstruct extends Construct {
  readonly table: dynamodb.TableV2;
  readonly appBucket: s3.Bucket;
  readonly ingestQueue: sqs.Queue;
  readonly ingestDlq: sqs.Queue;
  readonly receiptFailureDlq: sqs.Queue;
  readonly sesEventsDlq: sqs.Queue;
  readonly userPool: cognito.IUserPool;
  readonly accessGroup: cognito.CfnUserPoolGroup;
  readonly userPoolClient: cognito.UserPoolClient;
  readonly httpApi: apigwv2.HttpApi;
  readonly receiptRule: ses.ReceiptRule;
  readonly alertTopic: sns.Topic;
  readonly web: MailWebConstruct;
  readonly functions: {
    readonly api: NodejsFunction;
    readonly receipt: NodejsFunction;
    readonly ingestWorker: NodejsFunction;
    readonly sesEvents: NodejsFunction;
    readonly purgeTrash: NodejsFunction;
  };

  constructor(scope: Construct, id: string, props: MailConstructProps) {
    super(scope, id);

    assertValidMailConfig(props, {
      domainName: props.domainName,
      afterRuleRecipients: props.afterRuleRecipients,
    });

    const stack = Stack.of(this);
    const sesAddresses = props.mailboxes
      .filter((m) => m.provider === "ses")
      .map((m) => m.address);
    const mailboxesJson = JSON.stringify(
      props.mailboxes.map((m) => ({
        id: m.id,
        provider: m.provider,
        address: m.address,
        displayName: m.displayName,
        ...(m.statusDetail === undefined ? {} : { statusDetail: m.statusDetail }),
        ...(m.inboundStatus === undefined ? {} : { inboundStatus: m.inboundStatus }),
      })),
    );

    // ---- Storage -------------------------------------------------------
    this.table = new dynamodb.TableV2(this, "MailTable", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      // Send-quota counters set `ttl` (epoch seconds) three days ahead; nothing else does.
      timeToLiveAttribute: "ttl",
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
      // Conversation lists, one partition each (lambda/mail-function/src/store.ts): gsi1 = one
      // mailbox, gsi2 = every mailbox, gsi3 = every mailbox in one status; all sorted by activity.
      // ALL and ALL#<status> are single partitions on purpose: four SES mailboxes and a small
      // E-Board stay far below a partition's 1,000 writes per second. Must match
      // lambda/mail-function/table-indexes.json (checked in test/email-stack.test.ts).
      globalSecondaryIndexes: (["gsi1", "gsi2", "gsi3"] as const).map((indexName) => ({
        indexName,
        partitionKey: { name: `${indexName}pk`, type: dynamodb.AttributeType.STRING },
        sortKey: { name: "activityKey", type: dynamodb.AttributeType.STRING },
      })),
    });

    this.appBucket = new s3.Bucket(this, "MailAppBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: RemovalPolicy.RETAIN,
      // Members upload their profile photo from the web app straight to this bucket with a presigned
      // POST (lambda/mail-function/src/blobs.ts). The POST policy, not CORS, decides what may be
      // written; CORS only lets the web app read the response.
      cors: [
        {
          allowedMethods: [s3.HttpMethods.POST],
          allowedOrigins: [...new Set([new URL(props.webBaseUrl).origin, ...props.allowedOrigins])],
          maxAge: 3600,
        },
      ],
      lifecycleRules: [
        {
          id: "expire-attachment-downloads",
          prefix: "attachments/",
          expiration: Duration.days(1),
          noncurrentVersionExpiration: Duration.days(1),
        },
        {
          // A replaced or removed photo becomes a noncurrent version; it is gone a day later.
          // Current photos never expire.
          id: "expire-replaced-photos",
          prefix: PHOTOS_PREFIX,
          noncurrentVersionExpiration: Duration.days(1),
          expiredObjectDeleteMarker: true,
        },
        {
          id: "expire-noncurrent-versions",
          noncurrentVersionExpiration: Duration.days(30),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });

    // ---- Queues --------------------------------------------------------
    const ingestTimeout = Duration.seconds(60);

    this.ingestDlq = new sqs.Queue(this, "IngestDlq", {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    this.ingestQueue = new sqs.Queue(this, "IngestQueue", {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
      visibilityTimeout: Duration.seconds(ingestTimeout.toSeconds() * 6),
      deadLetterQueue: { queue: this.ingestDlq, maxReceiveCount: 5 },
    });

    // Failed asynchronous deliveries: SES -> receipt Lambda, EventBridge -> ses-events.
    this.receiptFailureDlq = new sqs.Queue(this, "ReceiptFailureDlq", {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    this.sesEventsDlq = new sqs.Queue(this, "SesEventsDlq", {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });

    // ---- Cognito -------------------------------------------------------
    // Mail uses the shared blueprint-users pool (sign-in, MFA and the
    // managed login domain stay as that pool sets them) and adds only a
    // group and an app client. Both are created here, in this stack, so
    // blueprint-auth-stack's resources do not change. Members of the group
    // can use every mailbox; the api function refuses everyone else (403).
    this.userPool = props.shared.userPool;
    this.accessGroup = new cognito.CfnUserPoolGroup(this, "MailAccessGroup", {
      userPoolId: this.userPool.userPoolId,
      groupName: props.accessGroup,
      description: "Blueprint Mail: members can use every mailbox",
    });
    // ID and access tokens last an hour. The refresh token lasts 30 days,
    // as it does for the other Blueprint sites on this pool, so the pool's
    // required MFA code comes up about once a month per browser. Signing out
    // revokes it (enableTokenRevocation), and AdminUserGlobalSignOut revokes
    // every refresh token a member has; an ID token already issued still
    // passes the API's JWT authorizer until it expires, within the hour.
    this.userPoolClient = new cognito.UserPoolClient(this, "MailSpaClient", {
      userPool: this.userPool,
      userPoolClientName: "blueprint-mail-spa",
      generateSecret: false,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.EMAIL,
          cognito.OAuthScope.PROFILE,
        ],
        callbackUrls: props.callbackUrls,
        logoutUrls: props.logoutUrls,
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      idTokenValidity: Duration.minutes(60),
      accessTokenValidity: Duration.minutes(60),
      refreshTokenValidity: Duration.days(30),
    });
    // Sign-in happens only through the managed login pages (authorization
    // code + PKCE); no direct InitiateAuth flows besides token refresh.
    (this.userPoolClient.node.defaultChild as cognito.CfnUserPoolClient).explicitAuthFlows = [
      "ALLOW_REFRESH_TOKEN_AUTH",
    ];
    // Managed login (version 2) style for this client only: a white form
    // with the "blueprint | Mail" lockup, centred on Mail's blue field with a
    // faint drafting grid and the duck walking its island under the form
    // (background.svg, built by scripts/mail-login-background/build.py),
    // Mail's colours, and its favicon. The other sites' clients keep their own
    // styles. settings.json is Cognito's full settings document (from
    // DescribeManagedLoginBrandingByClient with merged resources), edited.
    new cognito.CfnManagedLoginBranding(this, "MailManagedLoginBranding", {
      userPoolId: this.userPool.userPoolId,
      clientId: this.userPoolClient.userPoolClientId,
      useCognitoProvidedValues: false,
      settings: JSON.parse(fs.readFileSync(path.join(MAIL_LOGIN_DIR, "settings.json"), "utf8")),
      assets: [
        { category: "FORM_LOGO", colorMode: "LIGHT", extension: "PNG", bytes: loginAsset("lockup.png") },
        { category: "FAVICON_ICO", colorMode: "LIGHT", extension: "ICO", bytes: loginAsset("favicon.ico") },
        { category: "PAGE_BACKGROUND", colorMode: "LIGHT", extension: "SVG", bytes: loginAsset("background.svg") },
      ],
    });

    // ---- SES configuration set ----------------------------------------
    const configurationSet = new ses.ConfigurationSet(this, "MailConfigurationSet", {
      configurationSetName: MAIL_CONFIGURATION_SET_NAME,
    });
    configurationSet.addEventDestination("EventBridge", {
      configurationSetEventDestinationName: "blueprint-mail-eventbridge",
      destination: ses.EventDestination.eventBus(
        events.EventBus.fromEventBusName(this, "DefaultEventBus", "default"),
      ),
      events: [
        ses.EmailSendingEvent.SEND,
        ses.EmailSendingEvent.DELIVERY,
        ses.EmailSendingEvent.BOUNCE,
        ses.EmailSendingEvent.COMPLAINT,
        ses.EmailSendingEvent.REJECT,
        ses.EmailSendingEvent.DELIVERY_DELAY,
        ses.EmailSendingEvent.RENDERING_FAILURE,
      ],
    });

    // ---- Lambda handlers -------------------------------------------------
    // Every handler except receipt loads the full service config, so each one
    // gets the same base variables. Variables are not permissions: access is
    // granted per function in the IAM section below.
    const common = {
      TABLE_NAME: this.table.tableName,
      MAILBOXES_JSON: mailboxesJson,
      APP_BUCKET: this.appBucket.bucketName,
      INBOUND_BUCKET: props.inboundBucket.bucketName,
      INBOUND_PREFIX,
      WEB_BASE_URL: props.webBaseUrl,
    };
    const quotas = {
      SEND_QUOTA_PER_USER_HOUR: String(props.sendQuotaPerUserHour),
      SEND_QUOTA_GLOBAL_DAY: String(props.sendQuotaGlobalDay),
    };

    const api = this.mailFunction("ApiFunction", "api", {
      timeout: Duration.seconds(20),
      memorySize: 512,
      description: "Blueprint Mail web inbox API",
      environment: {
        ...common,
        ...quotas,
        SES_CONFIGURATION_SET: MAIL_CONFIGURATION_SET_NAME,
        ACCESS_GROUP: props.accessGroup,
        SENDER_ORGANIZATION: props.senderOrganization,
      },
    });
    const receipt = this.mailFunction("ReceiptFunction", "receipt", {
      timeout: Duration.seconds(10),
      memorySize: 128,
      description: "Blueprint Mail SES receipt: queues envelope metadata",
      environment: {
        INGEST_QUEUE_URL: this.ingestQueue.queueUrl,
        MAILBOX_ADDRESSES: sesAddresses.join(","),
      },
    });
    const ingestWorker = this.mailFunction("IngestWorkerFunction", "ingest-worker", {
      timeout: ingestTimeout,
      memorySize: 1024,
      description: "Blueprint Mail ingest: parses and stores inbound mail",
      environment: { ...common },
    });
    const sesEvents = this.mailFunction("SesEventsFunction", "ses-events", {
      timeout: Duration.seconds(20),
      memorySize: 256,
      description: "Blueprint Mail SES delivery, bounce and complaint events",
      environment: { ...common },
    });
    const purgeTrash = this.mailFunction("PurgeTrashFunction", "purge-trash", {
      timeout: Duration.minutes(5),
      memorySize: 256,
      description: "Blueprint Mail: deletes conversations that have been in Trash for 30 days",
      environment: { ...common },
    });
    this.functions = { api, receipt, ingestWorker, sesEvents, purgeTrash };

    // Both are invoked asynchronously. After Lambda's retries the event lands
    // in a dead-letter queue (alarmed below) instead of being dropped.
    receipt.configureAsyncInvoke({
      retryAttempts: 2,
      maxEventAge: Duration.hours(6),
      onFailure: new lambdaDestinations.SqsDestination(this.receiptFailureDlq),
    });
    sesEvents.configureAsyncInvoke({
      retryAttempts: 2,
      maxEventAge: Duration.hours(6),
      onFailure: new lambdaDestinations.SqsDestination(this.sesEventsDlq),
    });

    // ---- IAM -------------------------------------------------------------
    for (const fn of [api, ingestWorker, sesEvents, purgeTrash]) {
      this.table.grantReadWriteData(fn);
    }
    // App bucket: explicit object actions per prefix. The api reads bodies, sent MIME and attachment
    // copies (and presigns downloads); ingest-worker only writes the bodies it parses. The one delete
    // is the api's on member photos: it removes a refused upload and a replaced or removed photo.
    // Without s3:ListBucket, reading a missing photo is a 403, which the api treats as missing.
    const appObjects = (...prefixes: string[]) => prefixes.map((p) => this.appBucket.arnForObjects(`${p}*`));
    api.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "AppBucketReadWrite",
        actions: ["s3:GetObject", "s3:PutObject"],
        resources: appObjects("bodies/", "sent/", "attachments/"),
      }),
    );
    api.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "MemberPhotos",
        actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
        resources: appObjects(PHOTOS_PREFIX),
      }),
    );
    ingestWorker.addToRolePolicy(
      new iam.PolicyStatement({ sid: "AppBucketWriteBodies", actions: ["s3:PutObject"], resources: appObjects("bodies/") }),
    );
    // The trash purge deletes a purged conversation's bodies and sent copies. The bucket is versioned,
    // so a delete leaves a noncurrent version, which "expire-noncurrent-versions" removes 30 days later.
    purgeTrash.addToRolePolicy(
      new iam.PolicyStatement({ sid: "AppBucketDeletePurged", actions: ["s3:DeleteObject"], resources: appObjects("bodies/", "sent/") }),
    );

    const sendPolicy = new iam.PolicyStatement({
      sid: "SendFromMailboxAddresses",
      actions: ["ses:SendEmail", "ses:SendRawEmail"],
      resources: [
        stack.formatArn({ service: "ses", resource: "identity", resourceName: props.domainName }),
        stack.formatArn({
          service: "ses",
          resource: "configuration-set",
          resourceName: MAIL_CONFIGURATION_SET_NAME,
        }),
      ],
      conditions: { StringLike: { "ses:FromAddress": sesAddresses } },
    });
    api.addToRolePolicy(sendPolicy);

    // Raw mail only, read-only: never grantRead on the whole inbound bucket.
    const readInbound = new iam.PolicyStatement({
      sid: "ReadInboundRawMail",
      actions: ["s3:GetObject"],
      resources: [props.inboundBucket.arnForObjects(`${INBOUND_PREFIX}*`)],
    });
    api.addToRolePolicy(readInbound);
    ingestWorker.addToRolePolicy(readInbound);
    if (props.inboundKmsKeyArn) {
      const decryptInbound = new iam.PolicyStatement({
        sid: "DecryptInboundRawMail",
        actions: ["kms:Decrypt"],
        resources: [props.inboundKmsKeyArn],
      });
      api.addToRolePolicy(decryptInbound);
      ingestWorker.addToRolePolicy(decryptInbound);
    }

    receipt.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "QueueReceipt",
        actions: ["sqs:SendMessage"],
        resources: [this.ingestQueue.queueArn],
      }),
    );

    // ---- Triggers --------------------------------------------------------
    ingestWorker.addEventSource(
      new SqsEventSource(this.ingestQueue, { batchSize: 5, reportBatchItemFailures: true }),
    );

    new events.Rule(this, "SesEventsRule", {
      description: "SES sending events for the Blueprint Mail configuration set",
      eventPattern: {
        source: ["aws.ses"],
        detail: {
          mail: { tags: { "ses:configuration-set": [MAIL_CONFIGURATION_SET_NAME] } },
        },
      },
      targets: [
        new eventTargets.LambdaFunction(sesEvents, {
          // Covers EventBridge failing to invoke the function at all.
          deadLetterQueue: this.sesEventsDlq,
          retryAttempts: 8,
          maxEventAge: Duration.hours(6),
        }),
      ],
    });

    new events.Rule(this, "PurgeTrashSchedule", {
      description: "Blueprint Mail: daily purge of conversations trashed more than 30 days ago",
      // 08:00 UTC: early morning in New Jersey, when nobody is restoring anything.
      schedule: events.Schedule.cron({ minute: "0", hour: "8" }),
      targets: [new eventTargets.LambdaFunction(purgeTrash, { retryAttempts: 2 })],
    });

    // Invoke permission scoped to this account and this rule. Registered under
    // the id the SES Lambda action looks for, so the action does not add a
    // second, account-wide permission.
    receipt.addPermission("AllowSes", {
      action: "lambda:InvokeFunction",
      principal: new iam.ServicePrincipal("ses.amazonaws.com"),
      sourceAccount: stack.account,
      sourceArn: stack.formatArn({
        service: "ses",
        resource: "receipt-rule-set",
        resourceName: `${props.ruleSet.receiptRuleSetName}:receipt-rule/${MAIL_RECEIPT_RULE_NAME}`,
      }),
    });
    this.receiptRule = new ses.ReceiptRule(this, "MailReceiptRule", {
      ruleSet: props.ruleSet,
      after: props.afterRule,
      receiptRuleName: MAIL_RECEIPT_RULE_NAME,
      recipients: sesAddresses,
      enabled: true,
      scanEnabled: true,
      actions: [
        new sesActions.Lambda({
          function: receipt,
          invocationType: sesActions.LambdaInvocationType.EVENT,
        }),
      ],
    });

    // ---- HTTP API --------------------------------------------------------
    const accessLogs = new logs.LogGroup(this, "HttpApiAccessLogs", {
      retention: logs.RetentionDays.THREE_MONTHS,
    });
    this.httpApi = new apigwv2.HttpApi(this, "MailHttpApi", {
      apiName: "blueprint-mail",
      description: "Blueprint Mail web inbox API",
      createDefaultStage: false,
      corsPreflight: props.allowedOrigins.length === 0 ? undefined : {
        allowOrigins: props.allowedOrigins,
        allowHeaders: ["Authorization", "Content-Type"],
        allowMethods: MAIL_API_METHODS.map((m) => apigwv2.CorsHttpMethod[m]),
        // Bearer tokens, not cookies: credentialed CORS stays off.
        allowCredentials: false,
        maxAge: Duration.hours(1),
      },
    });
    const stage = this.httpApi.addStage("DefaultStage", {
      stageName: "$default",
      autoDeploy: true,
      throttle: { rateLimit: 20, burstLimit: 40 },
      accessLogSettings: {
        destination: new apigwv2.LogGroupLogDestination(accessLogs),
        format: apigw.AccessLogFormat.custom(
          JSON.stringify({
            requestId: "$context.requestId",
            ip: "$context.identity.sourceIp",
            routeKey: "$context.routeKey",
            status: "$context.status",
            latencyMs: "$context.responseLatency",
            authorizerError: "$context.authorizer.error",
            integrationError: "$context.integrationErrorMessage",
          }),
        ),
      },
    });

    const issuer = `https://cognito-idp.${stack.region}.amazonaws.com/${this.userPool.userPoolId}`;
    this.httpApi.addRoutes({
      path: "/api/{proxy+}",
      methods: MAIL_API_METHODS.map((m) => apigwv2.HttpMethod[m]),
      integration: new HttpLambdaIntegration("ApiIntegration", api),
      authorizer: new HttpJwtAuthorizer("MailJwtAuthorizer", issuer, {
        jwtAudience: [this.userPoolClient.userPoolClientId],
        identitySource: ["$request.header.Authorization"],
      }),
    });

    // ---- Web app hosting -----------------------------------------------------
    this.web = new MailWebConstruct(this, "Web", {
      ...props.shared,
      domainName: props.domainName,
      webBaseUrl: props.webBaseUrl,
      httpApi: this.httpApi,
      cognitoOrigins: [props.shared.loginUrl, `https://cognito-idp.${stack.region}.${stack.urlSuffix}`],
      // The URL a presigned POST to the app bucket names (virtual-hosted style, regional endpoint).
      uploadOrigins: [`https://${this.appBucket.bucketRegionalDomainName}`],
    });

    // ---- Alerts ------------------------------------------------------------
    this.alertTopic = new sns.Topic(this, "MailAlerts", {
      topicName: "blueprint-mail-alerts",
      enforceSSL: true,
    });
    if (props.alertEmail) {
      this.alertTopic.addSubscription(new snsSubs.EmailSubscription(props.alertEmail));
    }
    const alarmAction = new cwActions.SnsAction(this.alertTopic);
    const alarm = (alarmId: string, description: string, metric: cloudwatch.IMetric, threshold: number) => {
      const a = new cloudwatch.Alarm(this, alarmId, {
        alarmDescription: description,
        metric,
        threshold,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      a.addAlarmAction(alarmAction);
      return a;
    };
    const fiveMinutes = Duration.minutes(5);
    alarm(
      "IngestDlqAlarm",
      "Blueprint Mail: inbound mail failed ingestion and is in the dead-letter queue",
      this.ingestDlq.metricApproximateNumberOfMessagesVisible({ period: fiveMinutes, statistic: "Maximum" }),
      0,
    );
    alarm(
      "ReceiptFailureDlqAlarm",
      "Blueprint Mail: SES receipt events failed after retries; the mail is in S3 but was not queued for ingestion",
      this.receiptFailureDlq.metricApproximateNumberOfMessagesVisible({ period: fiveMinutes, statistic: "Maximum" }),
      0,
    );
    alarm(
      "SesEventsDlqAlarm",
      "Blueprint Mail: SES delivery or bounce events failed; send statuses may be stale",
      this.sesEventsDlq.metricApproximateNumberOfMessagesVisible({ period: fiveMinutes, statistic: "Maximum" }),
      0,
    );
    alarm(
      "IngestQueueAgeAlarm",
      "Blueprint Mail: inbound mail has waited more than 15 minutes for ingestion",
      this.ingestQueue.metricApproximateAgeOfOldestMessage({ period: fiveMinutes, statistic: "Maximum" }),
      900,
    );
    alarm(
      "ApiErrorsAlarm",
      "Blueprint Mail: web API function errors",
      api.metricErrors({ period: fiveMinutes, statistic: "Sum" }),
      0,
    );
    // The api function catches its own exceptions and answers 500, which Lambda counts as a success;
    // this also sees those, plus integration failures and timeouts. 503 mailbox_unavailable counts too.
    alarm(
      "ApiServerErrorsAlarm",
      "Blueprint Mail: the web API answered with 5xx errors",
      this.httpApi.metricServerError({ period: fiveMinutes, statistic: "Sum" }),
      0,
    );
    alarm(
      "PurgeTrashErrorsAlarm",
      "Blueprint Mail: the daily trash purge failed for a conversation (the next run finishes it)",
      purgeTrash.metricErrors({ period: Duration.hours(1), statistic: "Sum" }),
      0,
    );
    alarm(
      "ReceiptErrorsAlarm",
      "Blueprint Mail: SES receipt function errors (envelope metadata may not have been queued)",
      receipt.metricErrors({ period: fiveMinutes, statistic: "Sum" }),
      0,
    );

    // ---- Outputs -----------------------------------------------------------
    new CfnOutput(this, "MailApiUrl", { value: stage.url, description: "Blueprint Mail HTTP API base URL" });
    new CfnOutput(this, "MailUserPoolId", { value: this.userPool.userPoolId, description: "Shared Cognito user pool (blueprint-users)" });
    new CfnOutput(this, "MailUserPoolClientId", {
      value: this.userPoolClient.userPoolClientId,
      description: "Blueprint Mail SPA client ID",
    });
    new CfnOutput(this, "MailCognitoDomain", { value: props.shared.loginUrl, description: "Shared pool managed login URL" });
    new CfnOutput(this, "MailTableName", { value: this.table.tableName, description: "Blueprint Mail DynamoDB table" });
    new CfnOutput(this, "MailAppBucketName", { value: this.appBucket.bucketName, description: "Blueprint Mail app bucket" });
    new CfnOutput(this, "MailWebBucketName", { value: this.web.bucket.bucketName, description: "Blueprint Mail web app bucket" });
    new CfnOutput(this, "MailWebDistributionId", {
      value: this.web.distribution.distributionId,
      description: "Blueprint Mail web app CloudFront distribution",
    });
    new CfnOutput(this, "MailWebDeployRoleArn", {
      value: this.web.deployRole.roleArn,
      description: "Role GitHub Actions on blueprint_mail main assumes to deploy the web app",
    });
  }

  private mailFunction(id: string, handlerName: string, options: MailFunctionOptions): NodejsFunction {
    return new NodejsFunction(this, id, {
      entry: path.join(MAIL_FUNCTION_ROOT, "src", "handlers", `${handlerName}.ts`),
      handler: "handler",
      projectRoot: MAIL_FUNCTION_ROOT,
      depsLockFilePath: path.join(MAIL_FUNCTION_ROOT, "package-lock.json"),
      runtime: MAIL_FUNCTION_RUNTIME,
      architecture: lambda.Architecture.ARM_64,
      timeout: options.timeout,
      memorySize: options.memorySize,
      description: options.description,
      environment: options.environment,
      logGroup: new logs.LogGroup(this, `${id}Logs`, {
        retention: logs.RetentionDays.THREE_MONTHS,
      }),
      bundling: {
        format: OutputFormat.ESM,
        target: MAIL_ESBUILD_TARGET,
        mainFields: ["module", "main"],
        banner: ESM_REQUIRE_BANNER,
        // Pin the SDK versions from lambda/mail-function/package-lock.json
        // instead of whatever the managed runtime ships.
        bundleAwsSDK: true,
        tsconfig: path.join(MAIL_FUNCTION_ROOT, "tsconfig.json"),
        forceDockerBundling: false,
      },
    });
  }
}
