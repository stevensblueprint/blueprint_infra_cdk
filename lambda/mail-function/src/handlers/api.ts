import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import { handleApi } from "../http/router.js";
import { accessGroupFromEnv, actorFromClaims } from "../auth.js";
import { logger } from "../log.js";
import { runtime } from "../runtime.js";

export const handler = async (event: APIGatewayProxyEventV2WithJWTAuthorizer, context?: Context): Promise<APIGatewayProxyStructuredResultV2> => {
  if (context) logger.addContext(context);
  const { service } = await runtime();
  const body = event.body && event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  const res = await handleApi(
    {
      method: event.requestContext.http.method,
      path: event.rawPath,
      query: event.queryStringParameters ?? {},
      body,
    },
    actorFromClaims(event.requestContext.authorizer?.jwt?.claims, accessGroupFromEnv()),
    service,
  );
  return {
    statusCode: res.status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    body: JSON.stringify(res.body),
  };
};
