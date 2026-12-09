import * as path from "path";
import { Construct } from "constructs";
import {
  Duration,
  RemovalPolicy,
  Stack,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_s3 as s3,
  aws_ses as ses,
  custom_resources as cr,
} from "aws-cdk-lib";
import * as sesActions from "aws-cdk-lib/aws-ses-actions";

export interface EmailMapping {
  /** Discord webhook URL */
  readonly webhookUrl: string;
  /** Only forward emails from these sender domains, e.g. ["example.com", "partner.com"] */
  readonly allowedSenderDomains: string[];
  /** Optional: Forward the email to these registered email addresses */
  readonly forwardEmails?: string[];
}

/** Adds an "Open email" link button, pointing at Blueprint Mail, to the Discord post */
export interface MailLinkConfig {
  /** Blueprint Mail web app, e.g. https://mail.example.com (https, no trailing slash) */
  readonly webBaseUrl: string;
  /** Local parts (mapping keys) that are SES mailboxes in Blueprint Mail, whose mailbox id is that local part */
  readonly mailboxes: string[];
}

export interface EmailToDiscordProps {
  readonly domainName: string;
  /** Maps email local parts to their config, e.g. { design: { webhookUrl: "https://...", allowedSenderDomains: ["example.com"] } } */
  readonly mappings: Record<string, EmailMapping>;
  /** Absent: the function's environment is exactly the mapping, bucket and sender */
  readonly mailLink?: MailLinkConfig;
}

const MAIL_LINK_MAILBOX = /^[a-z0-9-]{1,32}$/;

/**
 * Generated files never deployed with the forwarding function: Python bytecode and caches, and the
 * files macOS and editors drop. The function's code is exactly the source files (main.py).
 */
export const LEGACY_ASSET_EXCLUDE = ["**/__pycache__", "**/*.pyc", "**/*.pyo", "**/.pytest_cache", "**/.mypy_cache", "**/.DS_Store", "**/*.swp", "**/*~"];

function validateMailLink(link: MailLinkConfig, mappings: Record<string, EmailMapping>): string[] {
  const errors: string[] = [];
  let url: URL | undefined;
  try {
    url = new URL(link.webBaseUrl);
  } catch {
    url = undefined;
  }
  if (!url || url.protocol !== "https:" || link.webBaseUrl.endsWith("/") || url.search !== "" || url.hash !== "") {
    errors.push("mailLink.webBaseUrl must be an https URL without a trailing slash, query or fragment");
  }
  if (link.mailboxes.length === 0) errors.push("mailLink.mailboxes must not be empty");
  for (const local of link.mailboxes) {
    if (!MAIL_LINK_MAILBOX.test(local)) {
      errors.push(`mailLink mailbox "${local}" must match ${MAIL_LINK_MAILBOX}`);
    } else if (!(local in mappings)) {
      errors.push(`mailLink mailbox "${local}" is not an EMAIL_DISCORD_MAPPINGS key`);
    }
  }
  return errors;
}

export class EmailToDiscordConstruct extends Construct {
  /** Inbound bucket; the receipt rule writes raw mail to `emails/<messageId>` */
  readonly inboundBucket: s3.Bucket;
  readonly ruleSet: ses.ReceiptRuleSet;
  readonly receiptRule: ses.ReceiptRule;
  /** Envelope recipients matched by `receiptRule` */
  readonly recipients: string[];

  constructor(scope: Construct, id: string, props: EmailToDiscordProps) {
    super(scope, id);

    if (props.mailLink) {
      const errors = validateMailLink(props.mailLink, props.mappings);
      if (errors.length > 0) {
        throw new Error(`Invalid email-to-Discord mail link:\n- ${errors.join("\n- ")}`);
      }
    }

    const account = Stack.of(this).account;
    const recipients = Object.keys(props.mappings).map(
      (local) => `${local}@${props.domainName}`,
    );
    this.recipients = recipients;

    const emailBucket = new s3.Bucket(this, "InboundEmailBucket", {
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    // Retain the bucket resource during the migration. CDK requires DESTROY while autoDeleteObjects is enabled.
    // The existing custom resource can still empty a tagged bucket on stack deletion. Follow the two-stage
    // migration in docs/blueprint_mail.md.
    const cfnEmailBucket = emailBucket.node.defaultChild as s3.CfnBucket;
    cfnEmailBucket.addOverride("DeletionPolicy", "Retain");
    cfnEmailBucket.addOverride("UpdateReplacePolicy", "Retain");

    emailBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal("ses.amazonaws.com")],
        actions: ["s3:PutObject"],
        resources: [emailBucket.arnForObjects("*")],
        conditions: {
          StringEquals: { "aws:Referer": account },
        },
      }),
    );

    const fn = new lambda.Function(this, "EmailToDiscordFunction", {
      runtime: lambda.Runtime.PYTHON_3_11,
      handler: "main.handler",
      // Only the source is deployed: bytecode and caches that tests or editors leave in the directory
      // would change the asset hash (and the function's code) without any source change. Exclude
      // patterns are not part of the asset fingerprint, so the clean directory's hash is unchanged.
      code: lambda.Code.fromAsset(
        path.join(__dirname, "../../lambda/email-to-discord-function"),
        { exclude: LEGACY_ASSET_EXCLUDE },
      ),
      timeout: Duration.seconds(30),
      memorySize: 256,
      description: "Forwards inbound emails to their mapped Discord channels",
      environment: {
        EMAIL_DISCORD_MAPPINGS: JSON.stringify(props.mappings),
        EMAIL_BUCKET: emailBucket.bucketName,
        FORWARD_SENDER: `no-reply@${props.domainName}`,
        ...(props.mailLink
          ? {
              MAIL_WEB_BASE_URL: props.mailLink.webBaseUrl,
              MAIL_LINK_MAILBOXES: props.mailLink.mailboxes.join(","),
            }
          : {}),
      },
    });

    emailBucket.grantRead(fn);
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ses:SendRawEmail", "ses:SendEmail"],
        resources: ["*"],
      }),
    );

    fn.addPermission("SesInvoke", {
      principal: new iam.ServicePrincipal("ses.amazonaws.com"),
      sourceAccount: account,
    });

    const ruleSet = new ses.ReceiptRuleSet(this, "InboundRuleSet", {
      receiptRuleSetName: "inbound-invoice-rules",
    });

    const receiptRule = ruleSet.addRule("InvoiceEmailRule", {
      recipients,
      actions: [
        new sesActions.S3({
          bucket: emailBucket,
          objectKeyPrefix: "emails/",
        }),
        new sesActions.Lambda({
          function: fn,
          invocationType: sesActions.LambdaInvocationType.EVENT,
        }),
      ],
      enabled: true,
      scanEnabled: true,
    });
    this.inboundBucket = emailBucket;
    this.ruleSet = ruleSet;
    this.receiptRule = receiptRule;

    new cr.AwsCustomResource(this, "ActiveRuleSet", {
      onCreate: {
        service: "SES",
        action: "setActiveReceiptRuleSet",
        parameters: { RuleSetName: ruleSet.receiptRuleSetName },
        physicalResourceId: cr.PhysicalResourceId.of("ActiveReceiptRuleSet"),
      },
      onUpdate: {
        service: "SES",
        action: "setActiveReceiptRuleSet",
        parameters: { RuleSetName: ruleSet.receiptRuleSetName },
        physicalResourceId: cr.PhysicalResourceId.of("ActiveReceiptRuleSet"),
      },
      onDelete: {
        service: "SES",
        action: "setActiveReceiptRuleSet",
        parameters: {},
        physicalResourceId: cr.PhysicalResourceId.of("ActiveReceiptRuleSet"),
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({
        resources: cr.AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
    });
  }
}
