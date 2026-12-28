import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { EmailSubject, EmailTemplate, EmailText } from '../ses/email-template';
import { UserEmail } from '../../models/ses';
import { Handler, Context } from 'aws-lambda';

// Set the AWS Region.
const REGION = "us-east-1";

const ses = new SESv2Client({ region: REGION });
const ssm = new SSMClient({ region: REGION });

// reCAPTCHA settings
const RECAPTCHA_VERIFY_URL = 'https://www.google.com/recaptcha/api/siteverify';
const RECAPTCHA_ACTION = 'contact'; // must match getToken({ action }) in the Angular app

// Validation limits (keep in step with the Angular form)
const NAME_MIN = 3;
const NAME_MAX = 50;
const EMAIL_MAX = 254;
const COMMENTS_MAX = 5000;
const MAX_LINKS = 3;
const EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

// Only plain addresses go in Reply-To. SES refuses the whole email if it can't read one, and an
// unusual address shouldn't cost you the message.
const REPLY_TO_PATTERN = /^[A-Za-z0-9_%+-]+(\.[A-Za-z0-9_%+-]+)*@([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;

// Cached across warm invocations so SSM is only called on cold start
let cachedSecret: string | undefined;

type ContactRequest = UserEmail & {
    recaptchaToken?: string;
    website?: string | null; // honeypot
};

type RecaptchaResponse = {
    success: boolean;
    score?: number;
    action?: string;
    hostname?: string;
    'error-codes'?: string[];
};

const respond = (statusCode: number, message: string) => ({
    statusCode,
    headers: {
        "Access-Control-Allow-Origin" : process.env.ORIGIN as string, // Required for CORS support to work
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
    },
    body: JSON.stringify({ message })
});

const getRecaptchaSecret = async (): Promise<string> => {
    if (cachedSecret) return cachedSecret;

    const result = await ssm.send(new GetParameterCommand({
        Name: process.env.RECAPTCHA_SECRET_PARAM as string,
        WithDecryption: true
    }));

    if (!result.Parameter?.Value) throw new Error('reCAPTCHA secret is not configured');

    cachedSecret = result.Parameter.Value;
    return cachedSecret;
};

const verifyRecaptcha = async (token: string, remoteIp?: string): Promise<boolean> => {
    const minScore = Number(process.env.RECAPTCHA_MIN_SCORE ?? '0.5');

    const params = new URLSearchParams({ secret: await getRecaptchaSecret(), response: token });
    if (remoteIp) params.append('remoteip', remoteIp);

    const res = await fetch(RECAPTCHA_VERIFY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString()
    });
    const result = await res.json() as RecaptchaResponse;

    const passed = result.success
        && result.action === RECAPTCHA_ACTION
        && (result.score ?? 0) >= minScore;

    if (!passed) {
        console.warn('reCAPTCHA rejected', {
            score: result.score,
            action: result.action,
            hostname: result.hostname,
            errors: result['error-codes']
        });
    }

    return passed;
};

// Returns an error message, or null when the submission is valid
const validate = (body: ContactRequest): string | null => {
    const { name, email, comments } = body;

    if (typeof name !== 'string' || typeof email !== 'string' || typeof comments !== 'string') {
        return 'Name, email and comments are required';
    }

    const trimmedName = name.trim();
    if (trimmedName.length < NAME_MIN || trimmedName.length > NAME_MAX) return 'Invalid name';
    if (email.length > EMAIL_MAX || !EMAIL_PATTERN.test(email.trim())) return 'Invalid email';
    if (!comments.trim() || comments.length > COMMENTS_MAX) return 'Invalid comments';

    const linkCount = (comments.match(/https?:\/\/|www\./gi) ?? []).length;
    if (linkCount > MAX_LINKS) return 'Too many links';

    return null;
};

export const handler: Handler = async (event, context: Context) => {

    // Get Environment Variables
    const emailTo = process.env.URLTO as string;

    // Parse JSON Body
    let body: ContactRequest;
    try {
        body = JSON.parse(event.body ?? '');
    } catch {
        return respond(400, 'Invalid request');
    }

    if (!body || typeof body !== 'object') return respond(400, 'Invalid request');

    // Honeypot: people never see this field. Pretend success so bots don't adapt.
    if (body.website) {
        console.warn('Honeypot triggered; message dropped');
        return respond(200, 'Email Sent Successfully');
    }

    const validationError = validate(body);
    if (validationError) return respond(400, validationError);

    try {
        // Verify reCAPTCHA token with Google before sending anything
        if (typeof body.recaptchaToken !== 'string' || !body.recaptchaToken) {
            return respond(403, 'Verification failed');
        }

        const sourceIp = event.requestContext?.identity?.sourceIp;
        if (!(await verifyRecaptcha(body.recaptchaToken, sourceIp))) {
            return respond(403, 'Verification failed');
        }

        // Construct Email Specs
        const message: UserEmail = {
            name: body.name.trim(),
            comments: body.comments.trim(),
            email: body.email.trim()
        };
        const details = {
            site: (process.env.ORIGIN ?? '').replace(/^https?:\/\//, ''),
            receivedAt: new Date()
        };

        const command = new SendEmailCommand({
            Destination: {
                ToAddresses: [emailTo],
            },
            FromEmailAddress: 'JT <noreply@jayteewashington.com>',
            EmailTags: [{ Name: 'type', Value: 'sent-confirmation' }],
            // Replying to the email answers the person who wrote to you
            ReplyToAddresses: [ REPLY_TO_PATTERN.test(message.email) ? message.email : 'noreply@jayteewashington.com' ],
            Content: {
                Simple: {
                    Subject: { Charset: 'UTF-8', Data: EmailSubject(message) },
                    Body: {
                        Html: {
                            Charset: 'UTF-8',
                            Data: EmailTemplate(message, details)
                        },
                        Text: {
                            Charset: 'UTF-8',
                            Data: EmailText(message, details)
                        }
                    }
                }
            }
        });

        // Attempt to send via SES
        await ses.send(command);

        // If successful, send response
        return respond(200, 'Email Sent Successfully');
    }
    catch (error) {
        // Log details for CloudWatch; don't return internals to the caller
        console.error('Failed to process contact submission', error);
        return respond(500, 'Error Sending Message');
    }
}
