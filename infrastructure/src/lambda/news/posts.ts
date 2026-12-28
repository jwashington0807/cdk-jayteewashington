import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import sanitizeHtml = require('sanitize-html');

// News posts for every app, and publishing them as a public JSON file.
//
// Storage: one DynamoDB table for all apps' content. A post's key is its app ("guessium") plus
// its id. Publishing writes news/<app>.json to the content bucket, served (cached) by CloudFront at
// e.g. https://content.jayteewashington.com/news/guessium.json, which the app reads.

export type PostStatus = 'draft' | 'published';

export interface Post {
    app: string;
    id: string;
    title: string;
    bodyHtml: string;
    status: PostStatus;
    publishAt: string; // ISO time; a published post with a future time is "scheduled"
    createdAt: string;
    updatedAt: string;
}

// What the public file holds for each post: no drafts, no scheduled posts, no admin fields
export interface PublishedPost {
    id: string;
    title: string;
    date: string;
    html: string;
}

const TABLE_NAME = process.env.TABLE_NAME as string;
const BUCKET_NAME = process.env.BUCKET_NAME as string;
const CONTENT_URL = process.env.CONTENT_URL as string; // e.g. https://content.jayteewashington.com

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});

export const allowedApps = (): string[] => (process.env.ALLOWED_APPS ?? '').split(',').filter(Boolean);

export async function listPosts(app: string): Promise<Post[]> {
    const posts: Post[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
        const page = await db.send(new QueryCommand({
            TableName: TABLE_NAME,
            KeyConditionExpression: 'app = :app',
            ExpressionAttributeValues: { ':app': app },
            ExclusiveStartKey: startKey
        }));
        posts.push(...(page.Items as Post[] ?? []));
        startKey = page.LastEvaluatedKey;
    } while (startKey);
    // Newest first
    return posts.sort((a, b) => b.publishAt.localeCompare(a.publishAt));
}

export async function getPost(app: string, id: string): Promise<Post | undefined> {
    const result = await db.send(new GetCommand({ TableName: TABLE_NAME, Key: { app, id } }));
    return result.Item as Post | undefined;
}

export async function savePost(post: Post): Promise<void> {
    await db.send(new PutCommand({ TableName: TABLE_NAME, Item: post }));
}

export async function deletePost(app: string, id: string): Promise<void> {
    await db.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { app, id } }));
}

// Rewrites the app's public news file from what's in the table: published posts whose time has
// come, newest first. Runs after every change, and every 15 minutes so scheduled posts appear.
export async function publishApp(app: string): Promise<number> {
    const now = new Date().toISOString();
    const posts: PublishedPost[] = (await listPosts(app))
        .filter(post => post.status === 'published' && post.publishAt <= now)
        .map(post => ({ id: post.id, title: post.title, date: post.publishAt, html: post.bodyHtml }));

    await s3.send(new PutObjectCommand({
        Bucket: BUCKET_NAME,
        Key: `news/${app}.json`,
        Body: JSON.stringify({ app, updatedAt: now, posts }),
        ContentType: 'application/json; charset=utf-8',
        // CloudFront and browsers keep it for a minute, so a new post shows up within about a minute
        CacheControl: 'public, max-age=60'
    }));
    return posts.length;
}

// Cleans a post's HTML from the editor before it's saved. Only formatting the editor offers is
// kept; scripts, styles, event handlers and other markup are removed, so a post can't break or
// attack the pages that show it. Pictures must come from our own content site.
export function cleanPostHtml(html: string): string {
    return sanitizeHtml(html, {
        allowedTags: [ 'p', 'br', 'strong', 'em', 'u', 's', 'a', 'ul', 'ol', 'li', 'h2', 'h3', 'blockquote', 'img' ],
        allowedAttributes: {
            a: [ 'href', 'target', 'rel' ],
            img: [ 'src', 'alt' ]
        },
        allowedSchemes: [ 'https', 'mailto' ],
        // Pictures come only from the content site (see exclusiveFilter), so they use its scheme: https on AWS
        allowedSchemesByTag: { img: [ new URL(CONTENT_URL).protocol.replace(':', '') ] },
        // Links open in a new tab, without giving the new page access to ours
        transformTags: {
            a: sanitizeHtml.simpleTransform('a', { target: '_blank', rel: 'noopener noreferrer' }),
            b: 'strong',
            i: 'em'
        },
        exclusiveFilter: (frame: sanitizeHtml.IFrame) => frame.tag === 'img' && !String(frame.attribs.src ?? '').startsWith(`${CONTENT_URL}/`)
    }).trim();
}
