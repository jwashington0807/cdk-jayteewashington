import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';

// GET /v1/admin/me: who is signed in to the admin area.
//
// API Gateway's Cognito authorizer has already checked the sign-in token before this runs, so the
// claims below are trusted. This adds the second check: the user must be in the "admins" group.
// Every admin endpoint follows the same pattern.

const ADMIN_GROUP = 'admins';

// Origins allowed to call the admin API from a browser (comma-separated, set by the stack)
const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? '').split(',').filter(Boolean);

const respond = (event: APIGatewayProxyEvent, statusCode: number, body: object): APIGatewayProxyResult => {
    const origin = event.headers?.origin ?? event.headers?.Origin ?? '';
    return {
        statusCode,
        headers: {
            'Content-Type': 'application/json',
            // Echo the caller's origin only if it's one of ours, so other sites can't read the response
            ...(allowedOrigins.includes(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {})
        },
        body: JSON.stringify(body)
    };
};

// The REST API passes the groups claim as a string, e.g. "admins" or "[admins, editors]"
export const groupsFrom = (claim: unknown): string[] =>
    String(claim ?? '').replace(/^\[|\]$/g, '').split(/[,\s]+/).filter(Boolean);

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    const claims = event.requestContext.authorizer?.claims ?? {};
    const groups = groupsFrom(claims['cognito:groups']);

    if (!groups.includes(ADMIN_GROUP)) {
        return respond(event, 403, { message: 'This account is not an admin.' });
    }

    return respond(event, 200, { email: claims.email, groups });
};
