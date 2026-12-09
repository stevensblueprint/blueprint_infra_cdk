import * as cdk from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as iam from "aws-cdk-lib/aws-iam";
import { Template } from "aws-cdk-lib/assertions";
import GithubDeployRole from "../lib/constructs/github-deploy-role";
import { WebsiteConfiguration, WebsiteStack } from "../lib/stacks/website-stack";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const DOMAIN = "example.org";
const env = { account: ACCOUNT, region: REGION };

function oidc(stack: cdk.Stack): iam.OpenIdConnectProvider {
  return new iam.OpenIdConnectProvider(stack, "GithubOidc", {
    url: "https://token.actions.githubusercontent.com",
    clientIds: ["sts.amazonaws.com"],
  });
}

/** Trust conditions of the one github-deployer role in the template */
function trustConditions(template: Template): any {
  const roles = Object.values(template.toJSON().Resources as Record<string, any>).filter(
    (r) => r.Type === "AWS::IAM::Role" && String(r.Properties.RoleName).startsWith("github-deployer-"),
  );
  expect(roles).toHaveLength(1);
  const statements = roles[0].Properties.AssumeRolePolicyDocument.Statement;
  expect(statements).toHaveLength(1);
  expect(statements[0].Action).toBe("sts:AssumeRoleWithWebIdentity");
  return statements[0].Condition;
}

/**
 * The website deploy role keeps the trust it had before Blueprint Mail (any workflow of the site's
 * repository: branches, pull requests, tags and deployment environments), so existing website
 * deploys do not change with the Mail rollout. Mail's own deploy role is exact-branch; see
 * test/email-stack.test.ts.
 */
const REPOSITORY_WIDE = (repo: string) => ({
  StringEquals: { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" },
  StringLike: { "token.actions.githubusercontent.com:sub": `repo:example-org/${repo}:*` },
});

describe("GithubDeployRole trust", () => {
  const roleIn = (branchRef?: string) => {
    const stack = new cdk.Stack(new cdk.App(), "s", { env });
    new GithubDeployRole(stack, "Role", {
      bucketNames: ["site-bucket"],
      distributionIds: ["E123"],
      repoOwner: "example-org",
      repoName: "site",
      ghOidc: oidc(stack),
      branchRef,
    });
    return Template.fromStack(stack);
  };

  test("trusts every workflow of the repository, as before Blueprint Mail", () => {
    expect(trustConditions(roleIn())).toEqual(REPOSITORY_WIDE("site"));
  });

  test("a branch setting does not narrow it", () => {
    expect(trustConditions(roleIn("refs/heads/release"))).toEqual(REPOSITORY_WIDE("site"));
  });
});

describe("WebsiteStack deploy role", () => {
  const synth = (site: WebsiteConfiguration) => {
    const app = new cdk.App({
      context: {
        [`hosted-zone:account=${ACCOUNT}:domainName=${DOMAIN}:region=${REGION}`]: {
          Id: "/hostedzone/Z0000000000EXAMPLE",
          Name: `${DOMAIN}.`,
        },
      },
    });
    const deps = new cdk.Stack(app, "deps", { env });
    const stack = new WebsiteStack(app, "site", {
      env,
      domainName: DOMAIN,
      certificateArn: `arn:aws:acm:${REGION}:${ACCOUNT}:certificate/00000000-0000-0000-0000-000000000000`,
      githubOwner: "example-org",
      website: site,
      userPool: new cognito.UserPool(deps, "Pool"),
      ghOidc: oidc(deps),
    });
    return Template.fromStack(stack);
  };
  test("keeps repository-wide trust whatever githubBranchName says", () => {
    expect(trustConditions(synth({ name: "marketing", subdomain: "www", githubRepositoryName: "site", githubBranchName: "release" }))).toEqual(REPOSITORY_WIDE("site"));
    expect(trustConditions(synth({ name: "marketing", subdomain: "www", githubRepositoryName: "site" }))).toEqual(REPOSITORY_WIDE("site"));
  });
});
