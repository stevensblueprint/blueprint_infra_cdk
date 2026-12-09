import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import { EmailMapping, EmailToDiscordConstruct } from "../constructs/email-to-discord-construct";
import { MailConfig, MailConstruct, MailSharedResources, assertValidMailConfig } from "../constructs/mail-construct";

export interface EmailStackProps extends cdk.StackProps {
  readonly domainName: string;
  /** Maps email local parts to their config, e.g. { design: { webhookUrl: "https://...", allowedSenderDomains: ["example.com"] } } */
  readonly mappings: Record<string, EmailMapping>;
  /** Blueprint Mail (docs/blueprint_mail.md). Absent: no mail resources. */
  readonly mail?: MailConfig;
  /** Required with `mail`: the shared user pool and login URL, certificate, GitHub owner and OIDC provider */
  readonly mailShared?: MailSharedResources;
}

export class EmailStack extends cdk.Stack {
  readonly emailToDiscord: EmailToDiscordConstruct;
  readonly mail?: MailConstruct;

  constructor(scope: Construct, id: string, props: EmailStackProps) {
    super(scope, id, props);

    if (props.mail && !props.mailShared) {
      throw new Error("EmailStack: mailShared is required when mail is configured");
    }
    if (props.mail) {
      // Before the forwarding construct, whose mail link relies on this config being valid.
      assertValidMailConfig(props.mail, {
        domainName: props.domainName,
        afterRuleRecipients: Object.keys(props.mappings).map((local) => `${local}@${props.domainName}`),
      });
    }
    this.emailToDiscord = new EmailToDiscordConstruct(this, "EmailToDiscordConstruct", {
      domainName: props.domainName,
      mappings: props.mappings,
      // SES mailbox ids equal their local parts (validated above).
      mailLink: props.mail
        ? {
            webBaseUrl: props.mail.webBaseUrl,
            mailboxes: props.mail.mailboxes.filter((m) => m.provider === "ses").map((m) => m.id),
          }
        : undefined,
    });

    if (props.mail) {
      this.mail = new MailConstruct(this, "MailConstruct", {
        ...props.mail,
        domainName: props.domainName,
        inboundBucket: this.emailToDiscord.inboundBucket,
        ruleSet: this.emailToDiscord.ruleSet,
        afterRule: this.emailToDiscord.receiptRule,
        afterRuleRecipients: this.emailToDiscord.recipients,
        shared: props.mailShared!,
      });
    }
  }
}
