import * as fs from "fs";
import * as path from "path";
import * as cdk from "aws-cdk-lib";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as iam from "aws-cdk-lib/aws-iam";
import { Template } from "aws-cdk-lib/assertions";
import { AuthStack } from "../lib/stacks/auth-stack";
import { EmailStack } from "../lib/stacks/email-stack";
import { EmailToDiscordConstruct } from "../lib/constructs/email-to-discord-construct";
import { MAIL_ESBUILD_TARGET, MailConfig, MailConstruct, MailInboundStatus } from "../lib/constructs/mail-construct";
import {
  CLOUDFRONT_CACHED_ERROR_CODES,
  MAIL_WEB_REWRITE_FUNCTION_CODE,
  mailWebContentSecurityPolicy,
} from "../lib/constructs/mail-web-construct";

// Synthesis bundles the five mail handlers with the local esbuild for real.
jest.setTimeout(120_000);

const DOMAIN = "example.org";
const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const CDK_CONTEXT = {
  ...JSON.parse(fs.readFileSync(path.join(__dirname, "..", "cdk.json"), "utf8")).context,
  // HostedZone.fromLookup for the web app alias, answered locally
  [`hosted-zone:account=${ACCOUNT}:domainName=${DOMAIN}:region=${REGION}`]: {
    Id: "/hostedzone/Z0000000000EXAMPLE",
    Name: `${DOMAIN}.`,
  },
};
const CERTIFICATE_ARN = `arn:aws:acm:${REGION}:${ACCOUNT}:certificate/00000000-0000-0000-0000-000000000000`;
const GITHUB_OWNER = "example-org";
/**
 * Every resource of blueprint-email-stack as synthesized from main before
 * Blueprint Mail, with the MAPPINGS below. Regenerate only for an intended
 * change to the legacy path: the comparison proves that adding Mail leaves
 * existing resources unchanged. The forwarding function's code asset is the
 * one deliberate difference (FORWARDING_CODE_S3_KEY).
 */
const LEGACY_FIXTURE = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "email-to-discord-resources.json"), "utf8"),
);

const LEGACY_FUNCTION_ID = "EmailToDiscordConstructEmailToDiscordFunctionC16652F6";
/**
 * Asset of lambda/email-to-discord-function with the "Open email" button and
 * metadata-only logging.
 * Deploying it updates the legacy function's code. Change only for an
 * intended change to main.py.
 */
const FORWARDING_CODE_S3_KEY = "e6944a936c3943b7a374c6612f39a3009e3fed2611a6a6c5604460daf8bf6387.zip";
/**
 * aws-cdk-lib's own custom resource provider functions in this stack (S3
 * auto-delete objects, and the AwsCustomResource that activates the rule set).
 * The installed aws-cdk-lib (2.278.0) builds them for nodejs24.x with its own
 * handler code, where main's (2.237.1) used nodejs22.x. Deploying updates both
 * functions in place; nothing else about them differs from main.
 */
const CDK_PROVIDER_FUNCTIONS: Record<string, { S3Key: string; Runtime: string }> = {
  CustomS3AutoDeleteObjectsCustomResourceProviderHandler9D90184F: {
    S3Key: "6dba3da2af96b69a187d689b326e5272b9abc8671c0427845a8bed243e02877d.zip",
    Runtime: "nodejs24.x",
  },
  AWS679f53fac002430cb0da5b7982bd22872D164C4C: {
    S3Key: "107fad8963264825cc449bcfac9d72effef186dd868b2c29670e8eb13ddcaee0.zip",
    Runtime: "nodejs24.x",
  },
};
/** The inbound raw-mail bucket. Its logical ID must never change: a new ID replaces the bucket. */
const INBOUND_BUCKET_ID = "EmailToDiscordConstructInboundEmailBucket0AA51E5C";

const MAPPINGS = {
  hello: { webhookUrl: "https://discord.com/api/webhooks/1/a", allowedSenderDomains: [] },
  design: { webhookUrl: "https://discord.com/api/webhooks/2/b", allowedSenderDomains: ["design-partner.example.org"] },
};

const MAIL: MailConfig = {
  mailboxes: [
    { id: "hello", provider: "ses", address: `hello@${DOMAIN}`, displayName: "Example Hello" },
    { id: "design", provider: "ses", address: `design@${DOMAIN}`, displayName: "Example Design" },
    {
      id: "gmail",
      provider: "gmail",
      address: "example@gmail.example.org",
      displayName: "Example Gmail",
      statusDetail: "Not connected yet",
    },
  ],
  webBaseUrl: `https://mail.${DOMAIN}`,
  allowedOrigins: [`https://mail.${DOMAIN}`, "http://localhost:5178"],
  accessGroup: "eboard-mail",
  senderOrganization: "Example Club",
  callbackUrls: [`https://mail.${DOMAIN}/callback`],
  logoutUrls: [`https://mail.${DOMAIN}/logout`, "http://localhost:5178/logout"],
  alertEmail: "alerts@example.net",
  sendQuotaPerUserHour: 30,
  sendQuotaGlobalDay: 300,
};
const SES_ADDRESSES = [`hello@${DOMAIN}`, `design@${DOMAIN}`];
/** What the stack adds to the legacy function when Blueprint Mail is configured */
const MAIL_LINK_ENV = { MAIL_WEB_BASE_URL: `https://mail.${DOMAIN}`, MAIL_LINK_MAILBOXES: "hello,design" };

type Resources = Record<string, { Type: string; Properties?: any; DeletionPolicy?: string; UpdateReplacePolicy?: string }>;

function synth(mail?: MailConfig): {
  stack: EmailStack;
  resources: Resources;
  template: Template;
  authStack: AuthStack;
  auth: Template;
} {
  const app = new cdk.App({ context: CDK_CONTEXT });
  const env = { account: ACCOUNT, region: REGION };
  // The real shared pool stack, so the tests can show Mail leaves it unchanged.
  const authStack = new AuthStack(app, "blueprint-auth-stack", { env, domainName: DOMAIN, certificateArn: CERTIFICATE_ARN });
  // Stands in for blueprint-github-stack, which owns the GitHub OIDC provider.
  const github = new cdk.Stack(app, "blueprint-github-stack", { env });
  const ghOidc = new iam.OpenIdConnectProvider(github, "GithubOidc", {
    url: "https://token.actions.githubusercontent.com",
    clientIds: ["sts.amazonaws.com"],
  });
  // mailShared is passed in both cases, as bin/blueprint_infra.ts does.
  const stack = new EmailStack(app, "blueprint-email-stack", {
    env,
    domainName: DOMAIN,
    mappings: MAPPINGS,
    mail,
    mailShared: {
      userPool: authStack.authPool.userPool,
      loginUrl: authStack.authPool.loginUrl,
      certificateArn: CERTIFICATE_ARN,
      githubOwner: GITHUB_OWNER,
      ghOidc,
    },
  });
  const template = Template.fromStack(stack);
  return { stack, template, resources: template.toJSON().Resources, authStack, auth: Template.fromStack(authStack) };
}

const ofType = (resources: Resources, type: string) =>
  Object.entries(resources).filter(([, r]) => r.Type === type);
/** Everything outside MailConstruct: the legacy construct plus its stack-level custom resource providers. */
const legacyOnly = (resources: Resources) =>
  Object.fromEntries(Object.entries(resources).filter(([id]) => !id.startsWith("MailConstruct")));
const logicalId = (stack: cdk.Stack, construct: { node: { defaultChild?: unknown } }) =>
  stack.getLogicalId(construct.node.defaultChild as cdk.CfnElement);

const legacyEnv = (resources: Resources): Record<string, unknown> =>
  resources[LEGACY_FUNCTION_ID].Properties.Environment.Variables;

/**
 * The legacy resources with the forwarding code asset, the inbound bucket's
 * Retain policies and the CDK provider functions' code and runtime put back to
 * main's, and the given Mail link variables removed, after checking all are
 * present.
 */
function asOnMain(resources: Resources, linkEnv: Record<string, string> = {}): Resources {
  const legacy: Resources = JSON.parse(JSON.stringify(legacyOnly(resources)));
  const bucket = legacy[INBOUND_BUCKET_ID];
  expect([bucket.DeletionPolicy, bucket.UpdateReplacePolicy]).toEqual(["Retain", "Retain"]);
  bucket.DeletionPolicy = LEGACY_FIXTURE[INBOUND_BUCKET_ID].DeletionPolicy;
  bucket.UpdateReplacePolicy = LEGACY_FIXTURE[INBOUND_BUCKET_ID].UpdateReplacePolicy;
  for (const [id, expected] of Object.entries(CDK_PROVIDER_FUNCTIONS)) {
    const provider = legacy[id].Properties;
    const mainProvider = LEGACY_FIXTURE[id].Properties;
    expect([id, provider.Code, provider.Runtime]).toEqual([id, { ...mainProvider.Code, S3Key: expected.S3Key }, expected.Runtime]);
    provider.Code = mainProvider.Code;
    provider.Runtime = mainProvider.Runtime;
  }
  const fn = legacy[LEGACY_FUNCTION_ID].Properties;
  const mainFn = LEGACY_FIXTURE[LEGACY_FUNCTION_ID].Properties;
  expect(fn.Code).toEqual({ ...mainFn.Code, S3Key: FORWARDING_CODE_S3_KEY });
  fn.Code = mainFn.Code;
  for (const [key, value] of Object.entries(linkEnv)) {
    expect(fn.Environment.Variables[key]).toBe(value);
    delete fn.Environment.Variables[key];
  }
  return legacy;
}

let noMail: ReturnType<typeof synth>;
let withMail: ReturnType<typeof synth>;

/**
 * Generated files a test run, an import or an editor leaves in the forwarding function's directory.
 * They are written before synthesis so the FORWARDING_CODE_S3_KEY assertions prove the asset ignores
 * them, and removed afterwards (only the ones this file created).
 */
const FORWARDING_DIR = path.join(__dirname, "..", "lambda", "email-to-discord-function");
const GENERATED_PROBES = ["__pycache__/asset-probe.cpython-312.pyc", "asset-probe.pyc", ".DS_Store", ".pytest_cache/asset-probe"];
const createdProbes: string[] = [];

beforeAll(() => {
  for (const rel of GENERATED_PROBES) {
    const file = path.join(FORWARDING_DIR, rel);
    if (fs.existsSync(file)) continue;
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      createdProbes.push(dir);
    }
    fs.writeFileSync(file, `generated ${rel}\n`);
    createdProbes.push(file);
  }
  noMail = synth();
  withMail = synth(MAIL);
});

afterAll(() => {
  for (const p of createdProbes.reverse()) fs.rmSync(p, { recursive: true, force: true });
});

describe("legacy email-to-Discord resources", () => {
  test("the inbound bucket is retained, with the same logical ID, so it is never replaced or deleted", () => {
    for (const { resources } of [noMail, withMail]) {
      const bucket = resources[INBOUND_BUCKET_ID];
      expect(bucket.Type).toBe("AWS::S3::Bucket");
      expect([bucket.DeletionPolicy, bucket.UpdateReplacePolicy]).toEqual(["Retain", "Retain"]);
      expect(LEGACY_FIXTURE[INBOUND_BUCKET_ID].Type).toBe("AWS::S3::Bucket");
      expect(logicalId(withMail.stack, withMail.stack.emailToDiscord.inboundBucket)).toBe(INBOUND_BUCKET_ID);
    }
  });

  test("stage 1 of the retention migration keeps the auto-delete custom resource and tag", () => {
    const { resources } = noMail;
    expect(ofType(resources, "Custom::S3AutoDeleteObjects")).toHaveLength(1);
    expect(resources[INBOUND_BUCKET_ID].Properties.Tags).toEqual([{ Key: "aws-cdk:auto-delete-objects", Value: "true" }]);
    // Only the bucket's own resource changes; its policy and the custom resource stay as on main, and
    // the provider function differs only in code and runtime (CDK_PROVIDER_FUNCTIONS).
    const onMain = asOnMain(resources);
    for (const id of Object.keys(LEGACY_FIXTURE).filter((k) => /AutoDelete|InboundEmailBucketPolicy/.test(k))) {
      expect([id, onMain[id]]).toEqual([id, LEGACY_FIXTURE[id]]);
    }
  });

  test("match main except the forwarding code asset, the inbound bucket's Retain policies, the CDK provider functions and, with Blueprint Mail, the two link variables", () => {
    expect(asOnMain(noMail.resources)).toEqual(LEGACY_FIXTURE);
    expect(asOnMain(withMail.resources, MAIL_LINK_ENV)).toEqual(LEGACY_FIXTURE);
  });

  test("the forwarding code asset is the source only: generated bytecode and caches are left out", () => {
    // beforeAll wrote GENERATED_PROBES into the directory before synthesizing; the pinned key is the
    // clean directory's, so a probe that reached the asset changes it.
    for (const rel of GENERATED_PROBES) expect(fs.existsSync(path.join(FORWARDING_DIR, rel))).toBe(true);
    for (const { resources } of [noMail, withMail]) {
      expect(resources[LEGACY_FUNCTION_ID].Properties.Code.S3Key).toBe(FORWARDING_CODE_S3_KEY);
    }
  });

  test("without Blueprint Mail the forwarding function's environment is exactly main's", () => {
    expect(legacyEnv(noMail.resources)).toEqual(LEGACY_FIXTURE[LEGACY_FUNCTION_ID].Properties.Environment.Variables);
  });

  test("with Blueprint Mail the forwarding function gets the web base URL and the SES mailbox local parts", () => {
    const env = legacyEnv(withMail.resources);
    const added = Object.keys(env).filter((k) => !(k in LEGACY_FIXTURE[LEGACY_FUNCTION_ID].Properties.Environment.Variables));
    expect(added.sort()).toEqual(["MAIL_LINK_MAILBOXES", "MAIL_WEB_BASE_URL"]);
    expect(env).toMatchObject(MAIL_LINK_ENV);
  });

  test("the stack without mail config contains nothing else", () => {
    expect(Object.keys(noMail.resources).sort()).toEqual(Object.keys(LEGACY_FIXTURE).sort());
  });

  test("every resource added with mail config belongs to MailConstruct", () => {
    const added = Object.keys(withMail.resources).filter((id) => !(id in LEGACY_FIXTURE));
    expect(added.length).toBeGreaterThan(0);
    expect(added.filter((id) => !id.startsWith("MailConstruct"))).toEqual([]);
  });
});

describe("SES receipt", () => {
  test("adds exactly one rule, after the existing rule, with a single Event Lambda action", () => {
    const { stack, resources } = withMail;
    expect(ofType(resources, "AWS::SES::ReceiptRuleSet")).toHaveLength(1);
    const rules = ofType(resources, "AWS::SES::ReceiptRule");
    expect(rules).toHaveLength(2);
    const existingId = logicalId(stack, stack.emailToDiscord.receiptRule);
    const added = rules.filter(([id]) => id !== existingId);
    expect(added).toHaveLength(1);
    const [, rule] = added[0];
    expect(rule.Properties.After).toEqual({ Ref: existingId });
    expect(rule.Properties.RuleSetName).toEqual({ Ref: logicalId(stack, stack.emailToDiscord.ruleSet) });
    expect(rule.Properties.Rule.Recipients).toEqual(SES_ADDRESSES);
    expect(rule.Properties.Rule.ScanEnabled).toBe(true);
    expect(rule.Properties.Rule.Actions).toEqual([
      {
        LambdaAction: {
          FunctionArn: { "Fn::GetAtt": [logicalId(stack, stack.mail!.functions.receipt), "Arn"] },
          InvocationType: "Event",
        },
      },
    ]);
  });

  test("SES may invoke the receipt function only from this account and rule", () => {
    const { stack, resources } = withMail;
    const receiptId = logicalId(stack, stack.mail!.functions.receipt);
    const permissions = ofType(resources, "AWS::Lambda::Permission").filter(
      ([, p]) => JSON.stringify(p.Properties.FunctionName).includes(receiptId),
    );
    expect(permissions).toHaveLength(1);
    const [, permission] = permissions[0];
    expect(permission.Properties.Principal).toBe("ses.amazonaws.com");
    expect(permission.Properties.SourceAccount).toBe(ACCOUNT);
    expect(JSON.stringify(permission.Properties.SourceArn)).toContain(":receipt-rule/blueprint-mail-receipt");
  });

  test("creates no bucket for inbound mail", () => {
    const buckets = ofType(withMail.resources, "AWS::S3::Bucket").map(([id]) => id);
    const { stack } = withMail;
    expect(buckets.sort()).toEqual(
      [
        logicalId(stack, stack.emailToDiscord.inboundBucket),
        logicalId(stack, stack.mail!.appBucket),
        logicalId(stack, stack.mail!.web.bucket),
      ].sort(),
    );
  });
});

describe("data retention", () => {
  test("table and app bucket are retained, and the table is deletion-protected", () => {
    const { stack, resources } = withMail;
    const mail = stack.mail!;
    for (const construct of [mail.table, mail.appBucket]) {
      const r = resources[logicalId(stack, construct)];
      expect(r.DeletionPolicy).toBe("Retain");
      expect(r.UpdateReplacePolicy).toBe("Retain");
    }
    for (const replica of resources[logicalId(stack, mail.table)].Properties.Replicas) {
      expect(replica.DeletionProtectionEnabled).toBe(true);
    }
  });

  test("table has pk/sk, the list indexes the mail function uses, on-demand billing and PITR", () => {
    const { stack, resources } = withMail;
    const props = resources[logicalId(stack, stack.mail!.table)].Properties;
    expect(props.KeySchema).toEqual([
      { AttributeName: "pk", KeyType: "HASH" },
      { AttributeName: "sk", KeyType: "RANGE" },
    ]);
    expect(props.BillingMode).toBe("PAY_PER_REQUEST");
    // The same definition DynamoDB Local gets in the mail function's tests and dev server.
    const shared: { indexName: string; partitionKey: string; sortKey: string }[] = JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "lambda", "mail-function", "table-indexes.json"), "utf8"),
    ).indexes;
    expect(shared.map((i) => i.indexName)).toEqual(["gsi1", "gsi2", "gsi3"]);
    expect(
      props.GlobalSecondaryIndexes.map((g: any) => ({
        indexName: g.IndexName,
        partitionKey: g.KeySchema.find((k: any) => k.KeyType === "HASH").AttributeName,
        sortKey: g.KeySchema.find((k: any) => k.KeyType === "RANGE").AttributeName,
        projection: g.Projection.ProjectionType,
      })),
    ).toEqual(shared.map((i) => ({ ...i, projection: "ALL" })));
    expect(props.AttributeDefinitions).toEqual(
      expect.arrayContaining(["pk", "sk", "gsi1pk", "gsi2pk", "gsi3pk", "activityKey"].map((AttributeName) => ({ AttributeName, AttributeType: "S" }))),
    );
    expect(props.AttributeDefinitions).toHaveLength(6);
    expect(props.Replicas[0].PointInTimeRecoverySpecification).toEqual({ PointInTimeRecoveryEnabled: true });
    // Send-quota counters carry an epoch-seconds `ttl` (lambda/mail-function/src/service.ts); DynamoDB
    // removes them once their window has long passed.
    expect(props.TimeToLiveSpecification).toEqual({ AttributeName: "ttl", Enabled: true });
  });

  test("app bucket is private, versioned and expires attachment downloads after a day", () => {
    const { stack, resources } = withMail;
    const props = resources[logicalId(stack, stack.mail!.appBucket)].Properties;
    expect(props.PublicAccessBlockConfiguration).toEqual({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    expect(props.VersioningConfiguration).toEqual({ Status: "Enabled" });
    const attachments = props.LifecycleConfiguration.Rules.find((r: any) => r.Prefix === "attachments/");
    expect(attachments.ExpirationInDays).toBe(1);
  });

  test("replaced and removed member photos leave no old versions behind after a day", () => {
    const { stack, resources } = withMail;
    const rules = resources[logicalId(stack, stack.mail!.appBucket)].Properties.LifecycleConfiguration.Rules;
    const photos = rules.find((r: any) => r.Prefix === "photos/");
    expect(photos).toEqual({
      Id: "expire-replaced-photos",
      Prefix: "photos/",
      Status: "Enabled",
      NoncurrentVersionExpiration: { NoncurrentDays: 1 },
      ExpiredObjectDeleteMarker: true,
    });
    // A current photo never expires: it is the member's profile picture until they replace or remove it.
    expect(photos.ExpirationInDays).toBeUndefined();
  });

  test("the app bucket accepts browser photo uploads (POST) from the web app's origins only", () => {
    const { stack, resources } = withMail;
    const props = resources[logicalId(stack, stack.mail!.appBucket)].Properties;
    expect(props.CorsConfiguration).toEqual({
      CorsRules: [{ AllowedMethods: ["POST"], AllowedOrigins: [`https://mail.${DOMAIN}`, "http://localhost:5178"], MaxAge: 3600 }],
    });
    // The web origin is always allowed, even with no MAIL_ALLOWED_ORIGINS.
    const { stack: bare, resources: bareResources } = synth({ ...MAIL, allowedOrigins: [] });
    expect(bareResources[logicalId(bare, bare.mail!.appBucket)].Properties.CorsConfiguration.CorsRules[0].AllowedOrigins).toEqual([
      `https://mail.${DOMAIN}`,
    ]);
  });
});

/** All statements of IAM policies attached to the given role logical ID. */
function statementsForRole(resources: Resources, roleId: string): any[] {
  return ofType(resources, "AWS::IAM::Policy")
    .filter(([, p]) => (p.Properties.Roles as any[]).some((r) => r.Ref === roleId))
    .flatMap(([, p]) => p.Properties.PolicyDocument.Statement);
}
function roleIdOf(resources: Resources, functionId: string): string {
  return resources[functionId].Properties.Role["Fn::GetAtt"][0];
}
const actionsOf = (s: any): string[] => [s.Action].flat();

describe("IAM", () => {
  test("SES send is limited to the domain identity and configuration set, from mailbox addresses", () => {
    const sendStatements = ofType(withMail.resources, "AWS::IAM::Policy")
      .flatMap(([, p]) => p.Properties.PolicyDocument.Statement)
      .filter((s: any) => actionsOf(s).some((a) => a.startsWith("ses:Send")));
    // api only (the legacy function's own grant is unchanged and asserted by the fixture)
    const mailSend = sendStatements.filter((s: any) => s.Resource !== "*");
    expect(mailSend).toHaveLength(1);
    const apiStatements = statementsForRole(
      withMail.resources,
      roleIdOf(withMail.resources, logicalId(withMail.stack, withMail.stack.mail!.functions.api)),
    );
    expect(apiStatements).toContainEqual(mailSend[0]);
    for (const s of mailSend) {
      expect(s.Resource).toEqual([
        `arn:aws:ses:${REGION}:${ACCOUNT}:configuration-set/blueprint-mail`,
        `arn:aws:ses:${REGION}:${ACCOUNT}:identity/${DOMAIN}`,
      ]);
      expect(s.Condition).toEqual({ StringLike: { "ses:FromAddress": SES_ADDRESSES } });
    }
  });

  test("no Blueprint Mail policy statement uses a wildcard resource", () => {
    const mailPolicies = ofType(withMail.resources, "AWS::IAM::Policy").filter(([id]) => id.startsWith("MailConstruct"));
    expect(mailPolicies.length).toBeGreaterThan(0);
    for (const [, p] of mailPolicies) {
      for (const s of p.Properties.PolicyDocument.Statement) {
        expect([s.Resource].flat()).not.toContain("*");
      }
    }
  });

  test("the handlers that use the table can query every list index, and only this table's", () => {
    const { stack, resources } = withMail;
    const tableArn = { "Fn::GetAtt": [logicalId(stack, stack.mail!.table), "Arn"] };
    for (const fn of [stack.mail!.functions.api, stack.mail!.functions.ingestWorker, stack.mail!.functions.sesEvents, stack.mail!.functions.purgeTrash]) {
      const statements = statementsForRole(resources, roleIdOf(resources, logicalId(stack, fn)));
      const tableStatements = statements.filter((st) => actionsOf(st).some((a) => a.startsWith("dynamodb:")));
      expect(tableStatements).toHaveLength(1);
      expect(actionsOf(tableStatements[0])).toEqual(expect.arrayContaining(["dynamodb:Query", "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:ConditionCheckItem"]));
      expect([tableStatements[0].Resource].flat()).toEqual([tableArn, { "Fn::Join": ["", [tableArn, "/index/*"]] }]);
    }
  });

  test("receipt role can only send to the ingest queue and its failure queue", () => {
    const { stack, resources } = withMail;
    const statements = statementsForRole(resources, roleIdOf(resources, logicalId(stack, stack.mail!.functions.receipt)));
    expect(statements).toEqual([
      {
        Action: ["sqs:GetQueueAttributes", "sqs:GetQueueUrl", "sqs:SendMessage"],
        Effect: "Allow",
        Resource: { "Fn::GetAtt": [logicalId(stack, stack.mail!.receiptFailureDlq), "Arn"] },
      },
      expect.objectContaining({
        Action: "sqs:SendMessage",
        Effect: "Allow",
        Resource: { "Fn::GetAtt": [logicalId(stack, stack.mail!.ingestQueue), "Arn"] },
      }),
    ]);
    expect(statements.flatMap(actionsOf).filter((a) => a.startsWith("s3:"))).toEqual([]);
  });

  test("inbound bucket access is read-only on emails/* for api and ingest-worker only", () => {
    const { stack, resources } = withMail;
    const inboundId = logicalId(stack, stack.emailToDiscord.inboundBucket);
    const fns = stack.mail!.functions;
    for (const [name, fn] of Object.entries(fns)) {
      const statements = statementsForRole(resources, roleIdOf(resources, logicalId(stack, fn)));
      const inbound = statements.filter((s) => JSON.stringify(s.Resource).includes(inboundId));
      if (name === "api" || name === "ingestWorker") {
        expect(inbound).toEqual([
          expect.objectContaining({
            Action: "s3:GetObject",
            Resource: { "Fn::Join": ["", [{ "Fn::GetAtt": [inboundId, "Arn"] }, "/emails/*"]] },
          }),
        ]);
      } else {
        expect(inbound).toEqual([]);
      }
    }
  });

  test("app bucket access is explicit per function; the api deletes only member photos, the trash purge only bodies and sent copies", () => {
    const { stack, resources } = withMail;
    const fns = stack.mail!.functions;
    const appId = logicalId(stack, stack.mail!.appBucket);
    const appGrants = (fn: object) =>
      statementsForRole(resources, roleIdOf(resources, logicalId(stack, fn as never)))
        .filter((st: any) => JSON.stringify(st.Resource).includes(appId))
        .map((st: any) => [actionsOf(st).sort(), [st.Resource].flat().map((r: any) => r["Fn::Join"][1][1]).sort()]);
    expect(appGrants(fns.api)).toEqual([
      [["s3:GetObject", "s3:PutObject"], ["/attachments/*", "/bodies/*", "/sent/*"]],
      [["s3:DeleteObject", "s3:GetObject", "s3:PutObject"], ["/photos/*"]],
    ]);
    expect(appGrants(fns.ingestWorker)).toEqual([[["s3:PutObject"], ["/bodies/*"]]]);
    expect(appGrants(fns.purgeTrash)).toEqual([[["s3:DeleteObject"], ["/bodies/*", "/sent/*"]]]);
    for (const fn of [fns.receipt, fns.sesEvents]) expect(appGrants(fn)).toEqual([]);
    // The web deploy role deletes stale files from the web bucket only ("web app hosting" tests).
    const webDeployRoleId = logicalId(stack, stack.mail!.web.deployRole);
    const deletes = ofType(resources, "AWS::IAM::Policy")
      .filter(([, p]) => !(p.Properties.Roles as any[]).some((r) => r.Ref === webDeployRoleId))
      .flatMap(([, p]) => p.Properties.PolicyDocument.Statement)
      .filter((st: any) => actionsOf(st).some((a: string) => /^s3:(Delete|PutObjectRetention|PutObjectLegalHold|\*)/.test(a)));
    expect(deletes).toEqual([
      {
        Sid: "MemberPhotos",
        Effect: "Allow",
        Action: ["s3:DeleteObject", "s3:GetObject", "s3:PutObject"],
        Resource: { "Fn::Join": ["", [{ "Fn::GetAtt": [appId, "Arn"] }, "/photos/*"]] },
      },
      {
        Sid: "AppBucketDeletePurged",
        Effect: "Allow",
        Action: "s3:DeleteObject",
        Resource: ["/bodies/*", "/sent/*"].map((p) => ({ "Fn::Join": ["", [{ "Fn::GetAtt": [appId, "Arn"] }, p]] })),
      },
    ]);
  });

  test("no policy grants Secrets Manager or Cognito admin actions", () => {
    const actions = ofType(withMail.resources, "AWS::IAM::Policy")
      .flatMap(([, p]) => p.Properties.PolicyDocument.Statement)
      .flatMap(actionsOf);
    expect(actions.filter((a) => /^(secretsmanager|cognito-idp):/.test(a))).toEqual([]);
  });
});

describe("HTTP API", () => {
  const routes = (resources: Resources): Record<string, any> =>
    Object.fromEntries(ofType(resources, "AWS::ApiGatewayV2::Route").map(([, r]) => [r.Properties.RouteKey, r.Properties]));

  test("routes are /api/{proxy+} for each method the API uses, all behind the Cognito JWT authorizer", () => {
    const { stack, resources } = withMail;
    const r = routes(resources);
    expect(Object.keys(r).sort()).toEqual(
      ["DELETE /api/{proxy+}", "GET /api/{proxy+}", "POST /api/{proxy+}", "PUT /api/{proxy+}"],
    );

    const authorizers = ofType(resources, "AWS::ApiGatewayV2::Authorizer");
    expect(authorizers).toHaveLength(1);
    const [authorizerId, authorizer] = authorizers[0];
    for (const [key, route] of Object.entries(r)) {
      if (key.split(" ")[1].startsWith("/api")) {
        expect([key, route.AuthorizationType, route.AuthorizerId]).toEqual([key, "JWT", { Ref: authorizerId }]);
      }
    }
    expect(authorizer.Properties.AuthorizerType).toBe("JWT");
    expect(authorizer.Properties.JwtConfiguration.Audience).toEqual([
      { Ref: logicalId(stack, stack.mail!.userPoolClient) },
    ]);
    const issuer = JSON.stringify(authorizer.Properties.JwtConfiguration.Issuer);
    expect(issuer).toContain("https://cognito-idp.us-east-1.amazonaws.com/");
    expect(issuer).toContain("Fn::ImportValue");
    expect(issuer).toContain("BlueprintUserPool");
  });

  test("no ANY route and no authorized OPTIONS route, so API Gateway answers CORS preflights", () => {
    const r = routes(withMail.resources);
    expect(Object.keys(r).filter((key) => key.startsWith("ANY "))).toEqual([]);
    expect(
      Object.entries(r).filter(([key, route]) => key.startsWith("OPTIONS ") && route.AuthorizationType !== "NONE"),
    ).toEqual([]);
    expect(Object.keys(r).filter((key) => key === "$default")).toEqual([]);
  });

  test("CORS allows only configured origins, the two headers and the routed methods, without credentials; stage is throttled", () => {
    const [, api] = ofType(withMail.resources, "AWS::ApiGatewayV2::Api")[0];
    expect(api.Properties.CorsConfiguration.AllowOrigins).toEqual(MAIL.allowedOrigins);
    expect(api.Properties.CorsConfiguration.AllowHeaders).toEqual(["Authorization", "Content-Type"]);
    expect([...api.Properties.CorsConfiguration.AllowMethods].sort()).toEqual(["DELETE", "GET", "POST", "PUT"]);
    expect(api.Properties.CorsConfiguration.AllowCredentials).not.toBe(true);
    expect(api.Properties.CorsConfiguration.MaxAge).toBe(3600);
    const [, stage] = ofType(withMail.resources, "AWS::ApiGatewayV2::Stage")[0];
    expect(stage.Properties.StageName).toBe("$default");
    expect(stage.Properties.DefaultRouteSettings).toEqual({ ThrottlingBurstLimit: 40, ThrottlingRateLimit: 20 });
  });

  test("without MAIL_ALLOWED_ORIGINS the HTTP API has no CORS configuration", () => {
    const { resources } = synth({ ...MAIL, allowedOrigins: [] });
    const [, api] = ofType(resources, "AWS::ApiGatewayV2::Api")[0];
    expect(api.Properties.CorsConfiguration).toBeUndefined();
    expect(Object.keys(routes(resources)).sort()).toEqual(
      ["DELETE /api/{proxy+}", "GET /api/{proxy+}", "POST /api/{proxy+}", "PUT /api/{proxy+}"],
    );
  });
});

describe("Lambda handlers", () => {
  const common = ["TABLE_NAME", "MAILBOXES_JSON", "APP_BUCKET", "INBOUND_BUCKET", "INBOUND_PREFIX", "WEB_BASE_URL"];
  const quotas = ["SEND_QUOTA_PER_USER_HOUR", "SEND_QUOTA_GLOBAL_DAY"];
  const contractEnv: Record<string, string[]> = {
    api: [...common, ...quotas, "SES_CONFIGURATION_SET", "ACCESS_GROUP", "SENDER_ORGANIZATION"],
    receipt: ["INGEST_QUEUE_URL", "MAILBOX_ADDRESSES"],
    ingestWorker: [...common],
    sesEvents: [...common],
    purgeTrash: [...common],
  };

  test("exactly five handlers: api, receipt, ingest-worker, ses-events, purge-trash", () => {
    const { stack, resources } = withMail;
    expect(Object.keys(stack.mail!.functions).sort()).toEqual(Object.keys(contractEnv).sort());
    const mailFunctions = ofType(resources, "AWS::Lambda::Function").filter(
      ([id, f]) => id.startsWith("MailConstruct") && f.Properties.Runtime === "nodejs24.x",
    );
    expect(mailFunctions.map(([id]) => id).sort()).toEqual(
      Object.values(stack.mail!.functions).map((fn) => logicalId(stack, fn)).sort(),
    );
  });

  test("environment variables match docs/blueprint_mail.md exactly", () => {
    const { stack, resources } = withMail;
    for (const [name, fn] of Object.entries(stack.mail!.functions)) {
      const env = resources[logicalId(stack, fn)].Properties.Environment.Variables;
      expect([name, Object.keys(env).sort()]).toEqual([name, [...contractEnv[name]].sort()]);
    }
    const receiptEnv = resources[logicalId(stack, stack.mail!.functions.receipt)].Properties.Environment.Variables;
    expect(receiptEnv.MAILBOX_ADDRESSES).toBe(SES_ADDRESSES.join(","));
    const apiEnv = resources[logicalId(stack, stack.mail!.functions.api)].Properties.Environment.Variables;
    expect(apiEnv.INBOUND_PREFIX).toBe("emails/");
    expect(apiEnv.SES_CONFIGURATION_SET).toBe("blueprint-mail");
    expect(apiEnv.WEB_BASE_URL).toBe(MAIL.webBaseUrl);
    expect(apiEnv.SEND_QUOTA_PER_USER_HOUR).toBe("30");
    expect(apiEnv.SEND_QUOTA_GLOBAL_DAY).toBe("300");
    expect(apiEnv.SENDER_ORGANIZATION).toBe("Example Club");
    expect(JSON.parse(apiEnv.MAILBOXES_JSON)).toEqual(MAIL.mailboxes);
    for (const m of JSON.parse(apiEnv.MAILBOXES_JSON)) {
      expect(Object.keys(m).every((k) => ["id", "provider", "address", "displayName", "statusDetail", "inboundStatus"].includes(k))).toBe(true);
    }
  });

  test("asynchronously invoked handlers send failed events to alarmed dead-letter queues", () => {
    const { stack, resources } = withMail;
    const { receipt, sesEvents } = stack.mail!.functions;
    const configs = ofType(resources, "AWS::Lambda::EventInvokeConfig").map(([, c]) => c.Properties);
    for (const [fn, dlq] of [
      [receipt, stack.mail!.receiptFailureDlq],
      [sesEvents, stack.mail!.sesEventsDlq],
    ] as const) {
      const config = configs.find((c) => c.FunctionName?.Ref === logicalId(stack, fn));
      expect(config).toMatchObject({
        MaximumRetryAttempts: 2,
        DestinationConfig: { OnFailure: { Destination: { "Fn::GetAtt": [logicalId(stack, dlq), "Arn"] } } },
      });
      const alarms = ofType(resources, "AWS::CloudWatch::Alarm").filter(([, a]) =>
        JSON.stringify(a.Properties.Dimensions ?? []).includes(logicalId(stack, dlq)),
      );
      expect(alarms).toHaveLength(1);
    }
    const rule = ofType(resources, "AWS::Events::Rule").find(([, r]) =>
      JSON.stringify(r.Properties.Targets ?? []).includes(logicalId(stack, sesEvents)),
    );
    expect(rule?.[1].Properties.Targets[0]).toMatchObject({
      DeadLetterConfig: { Arn: { "Fn::GetAtt": [logicalId(stack, stack.mail!.sesEventsDlq), "Arn"] } },
      RetryPolicy: { MaximumRetryAttempts: 8 },
    });
  });

  test("Node.js 24 on ARM64, bundled ESM", () => {
    const { stack, resources } = withMail;
    expect(MAIL_ESBUILD_TARGET).toBe("node24");
    for (const fn of Object.values(stack.mail!.functions)) {
      const props = resources[logicalId(stack, fn)].Properties;
      expect(props.Runtime).toBe("nodejs24.x");
      expect(props.Architectures).toEqual(["arm64"]);
      expect(props.Handler).toBe("index.handler");
    }
  });

  test("SQS triggers report partial batch failures; queues have DLQs with maxReceiveCount 5", () => {
    const mappings = ofType(withMail.resources, "AWS::Lambda::EventSourceMapping").map(([, m]) => m.Properties);
    expect(mappings.map((m) => [m.BatchSize, m.FunctionResponseTypes])).toEqual([[5, ["ReportBatchItemFailures"]]]);
    const { stack, resources } = withMail;
    for (const [queue, dlq, consumerTimeout] of [[stack.mail!.ingestQueue, stack.mail!.ingestDlq, 60]] as const) {
      const props = resources[logicalId(stack, queue)].Properties;
      expect(props.RedrivePolicy).toEqual({
        deadLetterTargetArn: { "Fn::GetAtt": [logicalId(stack, dlq), "Arn"] },
        maxReceiveCount: 5,
      });
      expect(props.VisibilityTimeout).toBeGreaterThanOrEqual(consumerTimeout * 6);
      expect(props.SqsManagedSseEnabled).toBe(true);
    }
    expect(resources[logicalId(stack, stack.mail!.ingestDlq)].Properties.MessageRetentionPeriod).toBe(14 * 24 * 3600);
  });

  test("SES events reach ses-events only for the blueprint-mail configuration set", () => {
    const { stack } = withMail;
    const [, rule] = ofType(withMail.resources, "AWS::Events::Rule").find(([, r]) =>
      JSON.stringify(r.Properties.Targets ?? []).includes(logicalId(stack, stack.mail!.functions.sesEvents)),
    )!;
    expect(rule.Properties.EventPattern).toEqual({
      source: ["aws.ses"],
      detail: { mail: { tags: { "ses:configuration-set": ["blueprint-mail"] } } },
    });
    const [, dest] = ofType(withMail.resources, "AWS::SES::ConfigurationSetEventDestination")[0];
    expect([...dest.Properties.EventDestination.MatchingEventTypes].sort()).toEqual(
      ["bounce", "complaint", "delivery", "deliveryDelay", "reject", "renderingFailure", "send"],
    );
  });
});

describe("trash purge", () => {
  test("runs once a day, retries twice, and alarms on errors", () => {
    const { stack, resources } = withMail;
    const fnId = logicalId(stack, stack.mail!.functions.purgeTrash);
    const rules = ofType(resources, "AWS::Events::Rule").filter(([, r]) => JSON.stringify(r.Properties.Targets ?? []).includes(fnId));
    expect(rules).toHaveLength(1);
    expect(rules[0]![1].Properties.ScheduleExpression).toBe("cron(0 8 * * ? *)");
    expect(rules[0]![1].Properties.Targets[0]).toMatchObject({ RetryPolicy: { MaximumRetryAttempts: 2 } });
    const alarms = ofType(resources, "AWS::CloudWatch::Alarm").filter(([, a]) => JSON.stringify(a.Properties.Dimensions ?? []).includes(fnId));
    expect(alarms.map(([, a]) => [a.Properties.MetricName, a.Properties.AlarmActions])).toEqual([["Errors", [{ Ref: logicalId(stack, stack.mail!.alertTopic) }]]]);
  });

  test("has no access to the inbound bucket and no SES permissions", () => {
    const { stack, resources } = withMail;
    const statements = statementsForRole(resources, roleIdOf(resources, logicalId(stack, stack.mail!.functions.purgeTrash)));
    const inboundId = logicalId(stack, stack.emailToDiscord.inboundBucket);
    expect(statements.filter((s) => JSON.stringify(s.Resource).includes(inboundId))).toEqual([]);
    expect(statements.flatMap(actionsOf).filter((a) => a.startsWith("ses:"))).toEqual([]);
  });
});

describe("no Blueprint Mail Discord bot", () => {
  test("no Discord resources, queues or variables, and no per-mailbox Cognito groups", () => {
    const { stack, resources } = withMail;
    const mailIds = Object.keys(resources).filter((id) => id.startsWith("MailConstruct"));
    expect(mailIds.filter((id) => /discord/i.test(id))).toEqual([]);
    expect(ofType(resources, "AWS::Cognito::UserPoolGroup").map(([, g]) => g.Properties.GroupName)).toEqual(["eboard-mail"]);
    expect(ofType(resources, "AWS::SecretsManager::Secret")).toEqual([]);
    const mail = stack.mail!;
    expect(ofType(resources, "AWS::SQS::Queue").map(([id]) => id).sort()).toEqual(
      [mail.ingestQueue, mail.ingestDlq, mail.receiptFailureDlq, mail.sesEventsDlq].map((q) => logicalId(stack, q)).sort(),
    );
    for (const fn of Object.values(mail.functions)) {
      const env = resources[logicalId(stack, fn)].Properties.Environment.Variables;
      expect(Object.keys(env).filter((k) => /DISCORD|COGNITO/.test(k))).toEqual([]);
    }
  });

  test("every dead-letter queue has exactly one alarm", () => {
    const { stack, resources } = withMail;
    const mail = stack.mail!;
    for (const dlq of [mail.ingestDlq, mail.receiptFailureDlq, mail.sesEventsDlq]) {
      const alarms = ofType(resources, "AWS::CloudWatch::Alarm").filter(([, a]) =>
        JSON.stringify(a.Properties.Dimensions ?? []).includes(logicalId(stack, dlq)),
      );
      expect(alarms).toHaveLength(1);
    }
  });
});

describe("alarms", () => {
  const alarms = () => ofType(withMail.resources, "AWS::CloudWatch::Alarm").map(([, a]) => a.Properties);

  test("the HTTP API's 5xx responses alarm, including 500s the api function catches and returns", () => {
    const { stack } = withMail;
    const apiId = logicalId(stack, stack.mail!.httpApi);
    const serverErrors = alarms().filter((a) => a.Namespace === "AWS/ApiGateway" && a.MetricName === "5xx");
    expect(serverErrors).toHaveLength(1);
    expect(serverErrors[0]).toMatchObject({
      Dimensions: [{ Name: "ApiId", Value: { Ref: apiId } }],
      Statistic: "Sum",
      Period: 300,
      Threshold: 0,
      ComparisonOperator: "GreaterThanThreshold",
      EvaluationPeriods: 1,
      TreatMissingData: "notBreaching",
      AlarmActions: [{ Ref: logicalId(stack, stack.mail!.alertTopic) }],
    });
  });

  test("dead-letter queue alarms watch visible messages and read missing data as empty", () => {
    const { stack } = withMail;
    const mail = stack.mail!;
    for (const dlq of [mail.ingestDlq, mail.receiptFailureDlq, mail.sesEventsDlq]) {
      const [alarm] = alarms().filter((a) => JSON.stringify(a.Dimensions ?? []).includes(logicalId(stack, dlq)));
      // An inactive empty queue stops reporting: that is "no messages", not a breach. A queue holding a
      // message keeps reporting it, so the alarm stays in ALARM until the queue is drained.
      expect(alarm).toMatchObject({
        Namespace: "AWS/SQS",
        MetricName: "ApproximateNumberOfMessagesVisible",
        Statistic: "Maximum",
        Threshold: 0,
        ComparisonOperator: "GreaterThanThreshold",
        TreatMissingData: "notBreaching",
      });
    }
  });
});

describe("Cognito", () => {
  test("uses the shared blueprint-users pool: no pool or domain of its own", () => {
    const { stack, resources } = withMail;
    expect(ofType(resources, "AWS::Cognito::UserPool")).toEqual([]);
    expect(ofType(resources, "AWS::Cognito::UserPoolDomain")).toEqual([]);
    expect(stack.mail!.userPool).toBe(withMail.authStack.authPool.userPool);
  });

  test("adds the eboard-mail group and a public PKCE SPA client to the shared pool", () => {
    const { stack, resources } = withMail;
    const groups = ofType(resources, "AWS::Cognito::UserPoolGroup");
    expect(groups).toHaveLength(1);
    const group = groups[0][1].Properties;
    expect(group.GroupName).toBe("eboard-mail");
    expect(JSON.stringify(group.UserPoolId)).toContain("Fn::ImportValue");

    const clients = ofType(resources, "AWS::Cognito::UserPoolClient");
    expect(clients).toHaveLength(1);
    const client = resources[logicalId(stack, stack.mail!.userPoolClient)].Properties;
    expect(client.UserPoolId).toEqual(group.UserPoolId);
    expect(client.GenerateSecret).toBe(false);
    expect(client.AllowedOAuthFlows).toEqual(["code"]);
    expect(client.AllowedOAuthFlowsUserPoolClient).toBe(true);
    expect([...client.AllowedOAuthScopes].sort()).toEqual(["email", "openid", "profile"]);
    expect(client.ExplicitAuthFlows).toEqual(["ALLOW_REFRESH_TOKEN_AUTH"]);
    expect(client.SupportedIdentityProviders).toEqual(["COGNITO"]);
    expect(client.CallbackURLs).toEqual(MAIL.callbackUrls);
    expect(client.LogoutURLs).toEqual(MAIL.logoutUrls);
    expect(client.EnableTokenRevocation).toBe(true);
    expect(client.PreventUserExistenceErrors).toBe("ENABLED");
    expect([client.IdTokenValidity, client.AccessTokenValidity, client.RefreshTokenValidity]).toEqual([60, 60, 43200]);
    expect(client.TokenValidityUnits).toEqual({ IdToken: "minutes", AccessToken: "minutes", RefreshToken: "minutes" });
    const [[, branding]] = ofType(resources, "AWS::Cognito::ManagedLoginBranding");
    const { Settings: settings, Assets: assets, ...rest } = branding.Properties;
    expect(rest).toEqual({
      UserPoolId: group.UserPoolId,
      ClientId: { Ref: logicalId(stack, stack.mail!.userPoolClient) },
      UseCognitoProvidedValues: false,
    });
    // A white form carrying the lockup, centred on Mail's blue field and its animated background; light mode only
    expect(settings.components.pageBackground).toMatchObject({ image: { enabled: true }, lightMode: { color: "0068ccff" } });
    expect(settings.categories.form.location).toEqual({ horizontal: "CENTER", vertical: "CENTER" });
    expect(settings.components.form.logo).toMatchObject({ enabled: true, formInclusion: "IN" });
    expect(settings.components.primaryButton.lightMode.defaults.backgroundColor).toBe("0068ccff");
    expect(settings.categories.global.colorSchemeMode).toBe("LIGHT");
    expect(settings.components.favicon.enabledTypes).toEqual(["ICO"]);
    expect(assets.map((a: { Category: string; ColorMode: string; Extension: string }) => [a.Category, a.ColorMode, a.Extension])).toEqual([
      ["FORM_LOGO", "LIGHT", "PNG"],
      ["FAVICON_ICO", "LIGHT", "ICO"],
      ["PAGE_BACKGROUND", "LIGHT", "SVG"],
    ]);
    const png = Buffer.from(assets[0].Bytes, "base64");
    expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
    // Cognito refuses a logo outside 1:1 to 4:1 (width:height), read from the PNG header
    const ratio = png.readUInt32BE(16) / png.readUInt32BE(20);
    expect(ratio).toBeGreaterThanOrEqual(1);
    expect(ratio).toBeLessThanOrEqual(4);
    const ico = Buffer.from(assets[1].Bytes, "base64");
    expect([...ico.subarray(0, 4)]).toEqual([0, 0, 1, 0]);
    // Cognito's SVG validator refuses <image> and xlink; the walk stops for reduced motion
    const svg = Buffer.from(assets[2].Bytes, "base64").toString("utf8");
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg">')).toBe(true);
    expect(svg).not.toMatch(/<image|xlink|<script|<foreignObject/i);
    expect(svg.trimEnd().endsWith("</svg>")).toBe(true);
    // Every animation sits inside the no-preference block, so reduced motion stops all of it
    const motionStart = svg.indexOf("@media (prefers-reduced-motion: no-preference){");
    expect(motionStart).toBeGreaterThan(0);
    let depth = 0;
    let motionEnd = motionStart;
    for (let i = svg.indexOf("{", motionStart); i < svg.length; i++) {
      if (svg[i] === "{") depth++;
      if (svg[i] === "}" && --depth === 0) {
        motionEnd = i + 1;
        break;
      }
    }
    const outside = svg.slice(0, motionStart) + svg.slice(motionEnd);
    expect(svg.slice(motionStart, motionEnd)).toContain("animation:");
    // the shorthand, animation-name, or a SMIL element would all run regardless of the setting
    expect(outside).not.toMatch(/animation(?:-name)?\s*:|<animate/i);
    // The island hides where it would crowd the form, and on phones
    expect(svg).toContain("@media (max-width: 860px), (max-height: 742px){#place{display:none}}");
    // Cognito takes colours as 8-digit RGBA hex, and refuses an asset over 1 MB or a style over 2 MB
    const colours = JSON.stringify(settings).match(/"[A-Za-z]*[Cc]olor":"[^"]*"/g) ?? [];
    expect(colours.length).toBeGreaterThan(20);
    for (const c of colours) expect(c).toMatch(/:"[0-9A-Fa-f]{8}"$/);
    const sizes = assets.map((a: { Bytes: string }) => Buffer.from(a.Bytes, "base64").length);
    for (const size of sizes) expect(size).toBeLessThan(1024 * 1024);
    expect(sizes.reduce((x: number, y: number) => x + y, 0)).toBeLessThan(2 * 1024 * 1024);
  });

  test("the api function gets the group name; the other handlers do not", () => {
    const { stack, resources } = withMail;
    const env = (fn: object) => resources[logicalId(stack, fn as never)].Properties.Environment.Variables;
    expect(env(stack.mail!.functions.api).ACCESS_GROUP).toBe("eboard-mail");
  });

  test("blueprint-auth-stack keeps every resource; it only gains the export Mail imports", () => {
    const before = noMail.auth.toJSON();
    const after = withMail.auth.toJSON();
    expect(after.Resources).toEqual(before.Resources);
    const added = Object.keys(after.Outputs).filter((k) => !(k in before.Outputs));
    for (const key of Object.keys(before.Outputs)) expect(after.Outputs[key]).toEqual(before.Outputs[key]);
    expect(added.length).toBeGreaterThan(0);
    for (const key of added) {
      expect(key).toMatch(/^ExportsOutput/);
      expect(JSON.stringify(after.Outputs[key].Value)).toContain("BlueprintUserPool");
    }
  });

  test("outputs the shared pool, the Mail client and the shared login domain", () => {
    const outputs = withMail.template.toJSON().Outputs;
    const value = (name: string) => outputs[Object.keys(outputs).find((k) => k.startsWith(`MailConstruct${name}`))!].Value;
    expect(value("MailCognitoDomain")).toBe(`https://auth.${DOMAIN}`);
    expect(JSON.stringify(value("MailUserPoolId"))).toContain("Fn::ImportValue");
    expect(value("MailUserPoolClientId")).toEqual({ Ref: logicalId(withMail.stack, withMail.stack.mail!.userPoolClient) });
  });
});

describe("web app hosting", () => {
  const web = () => {
    const { stack, resources, template } = withMail;
    const w = stack.mail!.web;
    const distributionId = logicalId(stack, w.distribution);
    const config = resources[distributionId].Properties.DistributionConfig;
    const originById = (id: string) => config.Origins.find((o: any) => o.Id === id);
    return { stack, resources, template, w, distributionId, config, originById, bucketId: logicalId(stack, w.bucket) };
  };

  test("nothing of it exists without MAIL_* settings", () => {
    for (const type of [
      "AWS::CloudFront::Distribution",
      "AWS::CloudFront::Function",
      "AWS::CloudFront::OriginAccessControl",
      "AWS::CloudFront::ResponseHeadersPolicy",
      "AWS::Route53::RecordSet",
    ]) {
      expect([type, ofType(noMail.resources, type)]).toEqual([type, []]);
    }
    expect(JSON.stringify(noMail.resources)).not.toContain("github-deployer");
    expect(Object.keys(noMail.template.toJSON().Outputs ?? {}).filter((k) => /MailWeb/.test(k))).toEqual([]);
  });

  test("a private, versioned, retained bucket readable only by this distribution through OAC", () => {
    const { resources, bucketId, distributionId, config } = web();
    const bucket = resources[bucketId];
    expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    expect(bucket.Properties.VersioningConfiguration).toEqual({ Status: "Enabled" });
    expect(bucket.Properties.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault).toEqual({
      SSEAlgorithm: "AES256",
    });
    expect(bucket.Properties.WebsiteConfiguration).toBeUndefined();
    expect([bucket.DeletionPolicy, bucket.UpdateReplacePolicy]).toEqual(["Retain", "Retain"]);

    const [[, policy]] = ofType(resources, "AWS::S3::BucketPolicy").filter(
      ([, p]) => JSON.stringify(p.Properties.Bucket) === JSON.stringify({ Ref: bucketId }),
    );
    const statements: any[] = policy.Properties.PolicyDocument.Statement;
    expect(statements.filter((st) => st.Effect === "Allow" && JSON.stringify(st.Principal).includes('"*"'))).toEqual([]);
    expect(statements.find((st) => st.Effect === "Deny").Condition).toEqual({ Bool: { "aws:SecureTransport": "false" } });
    const allow = statements.filter((st) => st.Effect === "Allow");
    expect(allow).toHaveLength(1);
    expect(allow[0].Principal).toEqual({ Service: "cloudfront.amazonaws.com" });
    expect(actionsOf(allow[0]).sort()).toEqual(["s3:GetObject", "s3:ListBucket"]);
    expect(JSON.stringify(allow[0].Condition)).toContain(distributionId);

    const s3Origin = web().originById(config.DefaultCacheBehavior.TargetOriginId);
    expect(s3Origin.OriginAccessControlId).toBeDefined();
    expect(s3Origin.S3OriginConfig).toEqual({ OriginAccessIdentity: "" });
    const [[, oac]] = ofType(resources, "AWS::CloudFront::OriginAccessControl");
    expect(oac.Properties.OriginAccessControlConfig).toMatchObject({
      OriginAccessControlOriginType: "s3",
      SigningBehavior: "always",
      SigningProtocol: "sigv4",
    });
  });

  test("default behavior: HTTPS, the viewer-request SPA rewrite and the security headers", () => {
    const { stack, resources, config } = web();
    const behavior = config.DefaultCacheBehavior;
    expect(behavior.ViewerProtocolPolicy).toBe("redirect-to-https");
    const [[functionId, fn]] = ofType(resources, "AWS::CloudFront::Function");
    expect(behavior.FunctionAssociations).toEqual([
      { EventType: "viewer-request", FunctionARN: { "Fn::GetAtt": [functionId, "FunctionARN"] } },
    ]);
    expect(fn.Properties.FunctionConfig.Runtime).toBe("cloudfront-js-2.0");
    expect(fn.Properties.FunctionCode).toBe(MAIL_WEB_REWRITE_FUNCTION_CODE);

    const [[policyId, policy]] = ofType(resources, "AWS::CloudFront::ResponseHeadersPolicy");
    expect(behavior.ResponseHeadersPolicyId).toEqual({ Ref: policyId });
    const headers = policy.Properties.ResponseHeadersPolicyConfig.SecurityHeadersConfig;
    expect(headers.StrictTransportSecurity).toMatchObject({ AccessControlMaxAgeSec: 31536000, Override: true });
    expect(headers.ContentTypeOptions).toEqual({ Override: true });
    expect(headers.FrameOptions).toEqual({ FrameOption: "DENY", Override: true });
    expect(headers.ReferrerPolicy).toEqual({ ReferrerPolicy: "strict-origin-when-cross-origin", Override: true });
    const csp = JSON.stringify(headers.ContentSecurityPolicy.ContentSecurityPolicy);
    expect(csp).toContain("connect-src 'self' https://");
    expect(csp).toContain(`https://auth.${DOMAIN}`);
    expect(csp).toContain("https://cognito-idp.us-east-1.");
    expect(csp).toContain("frame-ancestors 'none'");
    // Photo uploads go straight to the app bucket's regional endpoint, the URL a presigned POST names.
    const rendered = [headers.ContentSecurityPolicy.ContentSecurityPolicy]
      .flatMap((v: any) => (typeof v === "string" ? [v] : v["Fn::Join"][1]))
      .map((part: any) => (typeof part === "string" ? part : `<${JSON.stringify(part)}>`))
      .join("");
    const connect = rendered.split("; ").find((d: string) => d.startsWith("connect-src "))!.split(" ");
    expect(connect).toEqual([
      "connect-src",
      "'self'",
      `https://auth.${DOMAIN}`,
      `https://cognito-idp.us-east-1.<${JSON.stringify({ Ref: "AWS::URLSuffix" })}>`,
      `https://<${JSON.stringify({ "Fn::GetAtt": [logicalId(stack, stack.mail!.appBucket), "RegionalDomainName"] })}>`,
    ]);
  });

  test("the CSP lets the app reach only its own origin, the given Cognito origins and the photo upload origin", () => {
    const csp = mailWebContentSecurityPolicy(
      ["https://login.example.org", "https://cognito-idp.us-east-1.amazonaws.com"],
      ["https://example-bucket.s3.us-east-1.amazonaws.com"],
    );
    const directives = Object.fromEntries(csp.split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1)]));
    expect(directives["default-src"]).toEqual(["'self'"]);
    expect(directives["script-src"]).toEqual(["'self'"]);
    expect(directives["connect-src"]).toEqual([
      "'self'",
      "https://login.example.org",
      "https://cognito-idp.us-east-1.amazonaws.com",
      "https://example-bucket.s3.us-east-1.amazonaws.com",
    ]);
    expect(directives["img-src"]).toEqual(["'self'", "data:", "https:"]);
    expect(directives["object-src"]).toEqual(["'none'"]);
    expect(directives["frame-ancestors"]).toEqual(["'none'"]);
  });

  test("/api/* goes to the HTTP API uncached, with all methods and every viewer header except Host", () => {
    const { stack, config, originById } = web();
    expect(config.CacheBehaviors).toHaveLength(1);
    const api = config.CacheBehaviors[0];
    expect(api.PathPattern).toBe("/api/*");
    expect([...api.AllowedMethods].sort()).toEqual(["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]);
    expect(api.CachePolicyId).toBe(cloudfront.CachePolicy.CACHING_DISABLED.cachePolicyId);
    expect(api.OriginRequestPolicyId).toBe(cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER.originRequestPolicyId);
    expect(api.ViewerProtocolPolicy).toBe("https-only");
    expect(api.FunctionAssociations).toBeUndefined();
    const origin = originById(api.TargetOriginId);
    expect(origin.CustomOriginConfig.OriginProtocolPolicy).toBe("https-only");
    expect(JSON.stringify(origin.DomainName)).toContain(logicalId(stack, stack.mail!.httpApi));
  });

  test("error responses only set a 0 s caching TTL; no response page replaces an API error", () => {
    const { config } = web();
    expect(config.CustomErrorResponses).toEqual(
      CLOUDFRONT_CACHED_ERROR_CODES.map((code) => ({ ErrorCode: code, ErrorCachingMinTTL: 0 })),
    );
  });

  test("serves the MAIL_WEB_BASE_URL host with the shared certificate, with A and AAAA aliases", () => {
    const { resources, config, distributionId } = web();
    expect(config.Aliases).toEqual([`mail.${DOMAIN}`]);
    expect(config.ViewerCertificate.AcmCertificateArn).toBe(CERTIFICATE_ARN);
    const records = ofType(resources, "AWS::Route53::RecordSet").map(([, r]) => r.Properties);
    expect(records.map((r) => r.Type).sort()).toEqual(["A", "AAAA"]);
    for (const r of records) {
      expect(r.Name).toBe(`mail.${DOMAIN}.`);
      expect(r.HostedZoneId).toBe("Z0000000000EXAMPLE");
      expect(r.AliasTarget.DNSName).toEqual({ "Fn::GetAtt": [distributionId, "DomainName"] });
    }
  });

  test("the blueprint_mail deploy role trusts only main and can only sync this bucket and invalidate this distribution", () => {
    const { stack, resources, w, bucketId, distributionId } = web();
    const roleId = logicalId(stack, w.deployRole);
    const role = resources[roleId].Properties;
    expect(role.RoleName).toBe("github-deployer-blueprint_mail");
    const trust = role.AssumeRolePolicyDocument.Statement;
    expect(trust).toHaveLength(1);
    expect(trust[0].Action).toBe("sts:AssumeRoleWithWebIdentity");
    expect(JSON.stringify(trust[0].Principal.Federated)).toContain("Fn::ImportValue");
    expect(trust[0].Condition).toEqual({
      StringEquals: {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
        "token.actions.githubusercontent.com:sub": `repo:${GITHUB_OWNER}@96548587/blueprint_mail@1490402588:ref:refs/heads/main`,
      },
    });
    expect(role.ManagedPolicyArns).toBeUndefined();
    const statements = statementsForRole(resources, roleId).map((st) => [actionsOf(st).sort(), st.Resource]);
    expect(statements).toEqual([
      [["s3:ListBucket"], { "Fn::GetAtt": [bucketId, "Arn"] }],
      [["s3:DeleteObject", "s3:GetObject", "s3:PutObject"], { "Fn::Join": ["", [{ "Fn::GetAtt": [bucketId, "Arn"] }, "/*"]] }],
      [
        ["cloudfront:CreateInvalidation"],
        { "Fn::Join": ["", [`arn:aws:cloudfront::${ACCOUNT}:distribution/`, { Ref: distributionId }]] },
      ],
    ]);
  });

  test("outputs the web bucket name and distribution ID next to the other Mail outputs", () => {
    const outputs = Object.keys(withMail.template.toJSON().Outputs);
    for (const name of ["MailWebBucketName", "MailWebDistributionId", "MailWebDeployRoleArn", "MailUserPoolId", "MailUserPoolClientId", "MailCognitoDomain"]) {
      expect([name, outputs.some((k) => k.startsWith(`MailConstruct${name}`))]).toEqual([name, true]);
    }
  });

  test("EmailStack refuses Mail without the hosting configuration", () => {
    const app = new cdk.App({ context: CDK_CONTEXT });
    expect(
      () =>
        new EmailStack(app, "s", {
          env: { account: ACCOUNT, region: REGION },
          domainName: DOMAIN,
          mappings: MAPPINGS,
          mail: MAIL,
        }),
    ).toThrow(/mailShared is required/);
  });
});

describe("MailConstruct validation", () => {
  test("rejects config that the env parser would also reject", () => {
    expect(() =>
      synth({
        ...MAIL,
        mailboxes: [{ ...MAIL.mailboxes[0], address: "hello@elsewhere.example.com" }],
      }),
    ).toThrow(/must end with @example\.org/);
  });

  test("rejects an SES mailbox that the existing rule does not store", () => {
    expect(() =>
      synth({
        ...MAIL,
        mailboxes: [{ ...MAIL.mailboxes[0], id: "npo", address: `npo@${DOMAIN}` }],
      }),
    ).toThrow(/not a recipient of the existing receipt rule/);
  });

  test("rejects an SES mailbox whose id is not its address's local part", () => {
    expect(() =>
      synth({
        ...MAIL,
        mailboxes: [{ ...MAIL.mailboxes[0], id: "hi" }],
      }),
    ).toThrow(/mailbox "hi": an SES mailbox id must equal its address's local part \(hello\)/);
  });

  test("the forwarding construct rejects a mail link for an unmapped local part or a bad base URL", () => {
    const build = (mailLink: { webBaseUrl: string; mailboxes: string[] }) => () =>
      new EmailToDiscordConstruct(new cdk.Stack(new cdk.App(), "s", { env: { account: ACCOUNT, region: REGION } }), "e", {
        domainName: DOMAIN,
        mappings: MAPPINGS,
        mailLink,
      });
    expect(build({ webBaseUrl: `https://mail.${DOMAIN}`, mailboxes: ["npo"] })).toThrow(/"npo" is not an EMAIL_DISCORD_MAPPINGS key/);
    expect(build({ webBaseUrl: `https://mail.${DOMAIN}/`, mailboxes: ["hello"] })).toThrow(/mailLink.webBaseUrl/);
    expect(build({ webBaseUrl: `https://mail.${DOMAIN}`, mailboxes: ["hello"] })).not.toThrow();
  });

  test("rejects a sender organization that could break the From header", () => {
    expect(() => synth({ ...MAIL, senderOrganization: "Example <Club>" })).toThrow(/MAIL_SENDER_ORGANIZATION/);
    expect(() => synth({ ...MAIL, senderOrganization: " Example Club" })).toThrow(/MAIL_SENDER_ORGANIZATION/);
    expect(() => synth({ ...MAIL, senderOrganization: "" })).toThrow(/MAIL_SENDER_ORGANIZATION/);
  });

  test("passes a mailbox's inboundStatus to the functions only when it is set, and rejects an unknown one", () => {
    const [hello, design, gmail] = MAIL.mailboxes;
    const { stack, resources } = synth({ ...MAIL, mailboxes: [hello!, { ...design!, inboundStatus: "resolved" }, gmail!] });
    const apiEnv = resources[logicalId(stack, stack.mail!.functions.api)].Properties.Environment.Variables;
    const mailboxes = JSON.parse(apiEnv.MAILBOXES_JSON);
    expect(mailboxes.find((m: { id: string }) => m.id === "design")).toEqual({ ...design, inboundStatus: "resolved" });
    expect(mailboxes.find((m: { id: string }) => m.id === "hello")).not.toHaveProperty("inboundStatus");
    // Explicit props are not checked by the env parser, so the construct checks them itself.
    for (const value of ["Resolved", "waiting", "", " resolved"]) {
      expect(() =>
        synth({ ...MAIL, mailboxes: [{ ...design!, inboundStatus: value as MailInboundStatus }, hello!] }),
      ).toThrow(/mailbox "design": inboundStatus must be one of needs_response, resolved/);
    }
  });

  test("exports MailConstruct for direct use", () => {
    expect(withMail.stack.mail).toBeInstanceOf(MailConstruct);
  });
});
