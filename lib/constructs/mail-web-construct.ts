import { Construct } from "constructs";
import {
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  aws_apigatewayv2 as apigwv2,
  aws_certificatemanager as acm,
  aws_cloudfront as cloudfront,
  aws_cloudfront_origins as origins,
  aws_iam as iam,
  aws_route53 as route53,
  aws_route53_targets as route53Targets,
  aws_s3 as s3,
} from "aws-cdk-lib";
/** Frontend repository whose GitHub Actions deploy the web app, and the only branch that may deploy */
export const MAIL_WEB_REPOSITORY = "blueprint_mail";
// GitHub IDs for stevensblueprint/blueprint_mail (owner.id and id from
// GET /repos/stevensblueprint/blueprint_mail). The repo uses GitHub's
// immutable OIDC subject, which includes them.
export const MAIL_WEB_GITHUB_OWNER_ID = 96548587;
export const MAIL_WEB_GITHUB_REPOSITORY_ID = 1490402588;
export const MAIL_WEB_DEPLOY_BRANCH = "refs/heads/main";

/**
 * Rewrite extensionless app routes to index.html so direct links load the SPA. Preserve API paths,
 * asset paths and query strings. The tests evaluate the same code CloudFront runs.
 */
export const MAIL_WEB_REWRITE_FUNCTION_CODE = `function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (uri === "/api" || uri.indexOf("/api/") === 0) {
    return request;
  }
  var lastSegment = uri.substring(uri.lastIndexOf("/") + 1);
  if (lastSegment.indexOf(".") === -1) {
    request.uri = "/index.html";
  }
  return request;
}
`;

/**
 * Content-Security-Policy for the web app: a Vite build whose scripts, styles
 * and fonts are files on its own origin, calling its own /api.
 * - connect-src: the app's origin plus the Cognito origins passed in (the
 *   managed-login domain for the token endpoint, and cognito-idp for token
 *   refresh). A custom managed-login domain is just another entry.
 * - style-src 'unsafe-inline', img-src data:: email bodies render in a srcdoc
 *   iframe, which inherits this policy, and need inline styles and data:
 *   images (the iframe's own meta CSP narrows that further).
 * - img-src https:: signatures and templates may show https images, and member
 *   photos are presigned links to the app bucket.
 * - connect-src also lists the upload origins: member photos are POSTed from
 *   the browser straight to the app bucket.
 * - If attachment downloads are ever fetched with fetch() instead of opened
 *   as links, they go to that same bucket origin.
 */
export function mailWebContentSecurityPolicy(cognitoOrigins: string[], uploadOrigins: string[] = []): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self'",
    ["connect-src 'self'", ...cognitoOrigins, ...uploadOrigins].join(" "),
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/**
 * Error codes CloudFront caches (10 s by default). Each gets a custom error
 * response with only a 0 s caching TTL and no response page, so an API error
 * for one user is never served to another and API error bodies pass through.
 */
export const CLOUDFRONT_CACHED_ERROR_CODES = [400, 403, 404, 405, 414, 416, 500, 501, 502, 503, 504] as const;

/** Shared configuration the website stacks also use (CERTIFICATE_ARN, GITHUB_OWNER, the GitHub OIDC provider) */
export interface MailWebHosting {
  /** ACM certificate in us-east-1 covering the web host, e.g. *.sitblueprint.com */
  readonly certificateArn: string;
  readonly githubOwner: string;
  readonly ghOidc: iam.OpenIdConnectProvider;
}

export interface MailWebConstructProps extends MailWebHosting {
  /** Hosted zone domain (DOMAIN_NAME) */
  readonly domainName: string;
  /** https://<subdomain>.<domainName>, validated by validateMailConfig */
  readonly webBaseUrl: string;
  readonly httpApi: apigwv2.IHttpApi;
  /** Origins the browser calls for sign-in, added to the CSP connect-src */
  readonly cognitoOrigins: string[];
  /** Origins the browser uploads files to (the app bucket), added to the CSP connect-src */
  readonly uploadOrigins: string[];
}

/**
 * Hosting for the Blueprint Mail web app: a private bucket behind one
 * CloudFront distribution that serves the SPA and proxies /api/* to the HTTP
 * API on the same origin, so the browser needs no CORS.
 */
export class MailWebConstruct extends Construct {
  readonly bucket: s3.Bucket;
  readonly distribution: cloudfront.Distribution;
  readonly deployRole: iam.Role;

  constructor(scope: Construct, id: string, props: MailWebConstructProps) {
    super(scope, id);
    const host = new URL(props.webBaseUrl).hostname;

    this.bucket = new s3.Bucket(this, "Bucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        // Every deploy replaces index.html and deletes old chunks; keep a month of history.
        { noncurrentVersionExpiration: Duration.days(30), abortIncompleteMultipartUploadAfter: Duration.days(7) },
      ],
    });

    const rewrite = new cloudfront.Function(this, "SpaRewrite", {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: "Blueprint Mail: serve /index.html for app routes",
      code: cloudfront.FunctionCode.fromInline(MAIL_WEB_REWRITE_FUNCTION_CODE),
    });

    const securityHeaders = new cloudfront.ResponseHeadersPolicy(this, "SecurityHeaders", {
      comment: "Blueprint Mail web app security headers",
      securityHeadersBehavior: {
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: true, override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: true,
        },
        contentSecurityPolicy: {
          contentSecurityPolicy: mailWebContentSecurityPolicy(props.cognitoOrigins, props.uploadOrigins),
          override: true,
        },
      },
    });

    // https://<id>.execute-api.<region>.amazonaws.com -> <id>.execute-api.<region>.amazonaws.com
    const apiDomain = Fn.select(2, Fn.split("/", props.httpApi.apiEndpoint));

    this.distribution = new cloudfront.Distribution(this, "Distribution", {
      comment: `Blueprint Mail web app (${host})`,
      domainNames: [host],
      certificate: acm.Certificate.fromCertificateArn(this, "Certificate", props.certificateArn),
      defaultRootObject: "index.html",
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        // LIST lets S3 answer 404 (not 403) for a missing file. The bucket
        // root, where a listing would come from, is never requested: "/" and
        // every path ending in "/" are rewritten to /index.html, and the
        // default cache policy forwards no query string.
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.bucket, {
          originAccessLevels: [cloudfront.AccessLevel.READ, cloudfront.AccessLevel.LIST],
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: securityHeaders,
        functionAssociations: [{ function: rewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
      additionalBehaviors: {
        "/api/*": {
          origin: new origins.HttpOrigin(apiDomain, { protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY }),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          // Forwards Authorization, query strings and body; Host stays the API's own.
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        },
      },
      errorResponses: CLOUDFRONT_CACHED_ERROR_CODES.map((httpStatus) => ({ httpStatus, ttl: Duration.seconds(0) })),
    });

    const zone = route53.HostedZone.fromLookup(this, "HostedZone", { domainName: props.domainName });
    const target = route53.RecordTarget.fromAlias(new route53Targets.CloudFrontTarget(this.distribution));
    new route53.ARecord(this, "AliasA", { zone, recordName: host, target });
    new route53.AaaaRecord(this, "AliasAaaa", { zone, recordName: host, target });

    // GitHub Actions on blueprint_mail's main branch only (no `environment:`
    // in the job, which would change the token subject). It can run
    // `aws s3 sync --delete` into this bucket and invalidate this
    // distribution, nothing else.
    // blueprint_mail gets GitHub's immutable subject, which adds the owner and
    // repo IDs: repo:<owner>@<ownerId>/<repo>@<repoId>:ref:<branch>. Match it
    // exactly; a wildcard could be satisfied through a crafted environment name.
    this.deployRole = new iam.Role(this, "DeployRole", {
      roleName: `github-deployer-${MAIL_WEB_REPOSITORY}`,
      description: "GitHub Actions on blueprint_mail main: deploy the Mail web app",
      assumedBy: new iam.OpenIdConnectPrincipal(props.ghOidc).withConditions({
        StringEquals: {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": `repo:${props.githubOwner}@${MAIL_WEB_GITHUB_OWNER_ID}/${MAIL_WEB_REPOSITORY}@${MAIL_WEB_GITHUB_REPOSITORY_ID}:ref:${MAIL_WEB_DEPLOY_BRANCH}`,
        },
      }),
    });
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({ actions: ["s3:ListBucket"], resources: [this.bucket.bucketArn] }),
    );
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
        resources: [this.bucket.arnForObjects("*")],
      }),
    );
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["cloudfront:CreateInvalidation"],
        resources: [
          `arn:${Stack.of(this).partition}:cloudfront::${Stack.of(this).account}:distribution/${this.distribution.distributionId}`,
        ],
      }),
    );
  }
}
