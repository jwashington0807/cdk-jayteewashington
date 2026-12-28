import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { randomUUID } from 'node:crypto';
import { S3Client } from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { groupsFrom } from './adminme';
import { allowedApps, cleanPostHtml, deletePost, getPost, listPosts, Post, PostStatus, publishApp, savePost } from './news/posts';

// The News admin API, plus the scheduled job that publishes scheduled posts.
//
//   GET    /v1/admin/news?app=guessium        all posts (drafts and scheduled too), newest first
//   POST   /v1/admin/news                     create  { app, title, bodyHtml, status, publishAt }
//   GET    /v1/admin/news/{id}?app=guessium   one post
//   PUT    /v1/admin/news/{id}                update  (same body as create)
//   DELETE /v1/admin/news/{id}?app=guessium   delete
//   POST   /v1/admin/uploads                  permission to upload one picture { app, contentType }
//
// API Gateway's Cognito authorizer has checked the sign-in already; each request must also come
// from the admins group. Every change republishes the app's public news file.

const ADMIN_GROUP = 'admins';
const MAX_TITLE = 200;
const MAX_BODY = 200_000; // characters of HTML, after cleaning
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? '').split(',').filter(Boolean);
const s3 = new S3Client({});

class BadRequest extends Error {}

type ScheduledEvent = { action: 'publish-all' };

export const handler = async (event: APIGatewayProxyEvent | ScheduledEvent): Promise<APIGatewayProxyResult | void> => {
    // Every 15 minutes (EventBridge): republish each app, so scheduled posts appear when their time comes
    if ('action' in event && event.action === 'publish-all') {
        for (const app of allowedApps()) {
            console.log(`Published ${await publishApp(app)} posts for ${app}`);
        }
        return;
    }

    const request = event as APIGatewayProxyEvent;
    const groups = groupsFrom(request.requestContext.authorizer?.claims?.['cognito:groups']);
    if (!groups.includes(ADMIN_GROUP)) return respond(request, 403, { message: 'This account is not an admin.' });

    try {
        return await route(request);
    } catch (err) {
        if (err instanceof BadRequest) return respond(request, 400, { message: err.message });
        console.error(err);
        return respond(request, 500, { message: 'Something went wrong. Please try again.' });
    }
};

async function route(request: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
    const { httpMethod, resource } = request;
    const id = request.pathParameters?.id;

    if (resource === '/v1/admin/uploads' && httpMethod === 'POST') {
        return respond(request, 200, await uploadPermission(parseBody(request)));
    }

    if (resource === '/v1/admin/news') {
        if (httpMethod === 'GET') {
            const app = appFrom(request.queryStringParameters?.app);
            return respond(request, 200, { posts: await listPosts(app) });
        }
        if (httpMethod === 'POST') {
            const body = parseBody(request);
            const app = appFrom(body.app);
            const now = new Date().toISOString();
            const post: Post = { app, id: randomUUID(), ...postFields(body), createdAt: now, updatedAt: now };
            await savePost(post);
            await publishApp(app);
            return respond(request, 201, { post });
        }
    }

    if (resource === '/v1/admin/news/{id}' && id) {
        if (httpMethod === 'GET') {
            const post = await getPost(appFrom(request.queryStringParameters?.app), id);
            return post ? respond(request, 200, { post }) : respond(request, 404, { message: 'Post not found.' });
        }
        if (httpMethod === 'PUT') {
            const body = parseBody(request);
            const app = appFrom(body.app);
            const existing = await getPost(app, id);
            if (!existing) return respond(request, 404, { message: 'Post not found.' });
            const post: Post = { ...existing, ...postFields(body), updatedAt: new Date().toISOString() };
            await savePost(post);
            await publishApp(app);
            return respond(request, 200, { post });
        }
        if (httpMethod === 'DELETE') {
            const app = appFrom(request.queryStringParameters?.app);
            await deletePost(app, id);
            await publishApp(app);
            return respond(request, 204, {});
        }
    }

    return respond(request, 404, { message: 'Not found.' });
}

// Checks and cleans the editable fields of a post
function postFields(body: Record<string, unknown>): Pick<Post, 'title' | 'bodyHtml' | 'status' | 'publishAt'> {
    const title = String(body.title ?? '').trim();
    if (!title) throw new BadRequest('Give the post a title.');
    if (title.length > MAX_TITLE) throw new BadRequest(`Keep the title under ${MAX_TITLE} characters.`);

    const bodyHtml = cleanPostHtml(String(body.bodyHtml ?? ''));
    if (bodyHtml.length > MAX_BODY) throw new BadRequest('The post is too long.');

    const status = body.status as PostStatus;
    if (status !== 'draft' && status !== 'published') throw new BadRequest('Status must be draft or published.');

    const publishAt = body.publishAt ? new Date(String(body.publishAt)) : new Date();
    if (Number.isNaN(publishAt.getTime())) throw new BadRequest('The publish date is not valid.');

    return { title, bodyHtml, status, publishAt: publishAt.toISOString() };
}

// A short-lived permission (15 minutes) for the browser to upload one picture straight to the
// content bucket. S3 enforces the type and the 5 MB limit; the picture is public at publicUrl.
async function uploadPermission(body: Record<string, unknown>) {
    const app = appFrom(body.app);
    const contentType = String(body.contentType ?? '');
    const extension = IMAGE_TYPES[contentType];
    if (!extension) throw new BadRequest('Pictures must be PNG, JPEG, GIF or WebP.');

    const key = `news/images/${app}/${randomUUID()}.${extension}`;
    const { url, fields } = await createPresignedPost(s3, {
        Bucket: process.env.BUCKET_NAME as string,
        Key: key,
        Conditions: [
            [ 'content-length-range', 1, MAX_IMAGE_BYTES ],
            [ 'eq', '$Content-Type', contentType ]
        ],
        Fields: { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=31536000, immutable' },
        Expires: 15 * 60
    });
    return { uploadUrl: url, fields, publicUrl: `${process.env.CONTENT_URL}/${key}`, maxBytes: MAX_IMAGE_BYTES };
}

function appFrom(value: unknown): string {
    const app = String(value ?? '');
    if (!allowedApps().includes(app)) throw new BadRequest(`Unknown app "${app}".`);
    return app;
}

function parseBody(request: APIGatewayProxyEvent): Record<string, unknown> {
    try {
        const body = JSON.parse(request.body ?? '{}');
        if (body && typeof body === 'object' && !Array.isArray(body)) return body;
    } catch {
        // falls through
    }
    throw new BadRequest('The request body must be a JSON object.');
}

function respond(request: APIGatewayProxyEvent, statusCode: number, body: object): APIGatewayProxyResult {
    const origin = request.headers?.origin ?? request.headers?.Origin ?? '';
    return {
        statusCode,
        headers: {
            'Content-Type': 'application/json',
            ...(allowedOrigins.includes(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {})
        },
        body: statusCode === 204 ? '' : JSON.stringify(body)
    };
}
