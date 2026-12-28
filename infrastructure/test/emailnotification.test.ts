const send = jest.fn();
jest.mock('@aws-sdk/client-sesv2', () => ({
    SESv2Client: jest.fn(() => ({ send })),
    SendEmailCommand: jest.fn((input) => ({ input }))
}));
jest.mock('@aws-sdk/client-ssm', () => ({
    SSMClient: jest.fn(() => ({ send: async () => ({ Parameter: { Value: 'secret' } }) })),
    GetParameterCommand: jest.fn()
}));

import { handler } from '../src/lambda/emailnotification';

const valid = { name: 'Ada Lovelace', email: 'ada@example.com', comments: 'Hello\nthere', recaptchaToken: 'token' };

const submit = (body: object) =>
    handler({ body: JSON.stringify(body) }, {} as any, () => undefined) as Promise<{ statusCode: number }>;
const sentEmail = () => send.mock.calls[0][0].input;

beforeEach(() => {
    send.mockReset().mockResolvedValue({});
    process.env.ORIGIN = 'https://www.jayteewashington.com';
    process.env.URLTO = 'owner@example.com';
    global.fetch = jest.fn(async () => ({ json: async () => ({ success: true, action: 'contact', score: 0.9 }) })) as any;
});

test('sends the message with the sender in the subject and Reply-To', async () => {
    expect((await submit(valid)).statusCode).toBe(200);
    const email = sentEmail();
    expect(email.Destination.ToAddresses).toEqual(['owner@example.com']);
    expect(email.ReplyToAddresses).toEqual(['ada@example.com']);
    expect(email.Content.Simple.Subject.Data).toBe('New message from Ada Lovelace');
    expect(email.Content.Simple.Body.Html.Data).toContain('Hello<br>there');
    expect(email.Content.Simple.Body.Html.Data).toContain('contact form on www.jayteewashington.com');
    expect(email.Content.Simple.Body.Text.Data).toContain('Hello\nthere');
});

test('shows submitted HTML as text', async () => {
    await submit({ ...valid, name: '<b>Ada</b>', comments: '<script>alert(1)</script>' });
    const html = sentEmail().Content.Simple.Body.Html.Data;
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
});

test('keeps line breaks out of the subject', async () => {
    await submit({ ...valid, name: 'Ada\r\nBcc: x@example.com' });
    expect(sentEmail().Content.Simple.Subject.Data).toBe('New message from Ada Bcc: x@example.com');
});

test.each(['a,b@example.com', 'jos\u00e9@example.com', 'a..b@example.com', '"x@example.com'])(
    'still sends when the address %s is unsuitable for Reply-To', async (email) => {
        expect((await submit({ ...valid, email })).statusCode).toBe(200);
        expect(sentEmail().ReplyToAddresses).toEqual(['noreply@jayteewashington.com']);
    }
);

test('sends nothing when reCAPTCHA fails', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    global.fetch = jest.fn(async () => ({ json: async () => ({ success: false }) })) as any;
    expect((await submit(valid)).statusCode).toBe(403);
    expect(send).not.toHaveBeenCalled();
});
