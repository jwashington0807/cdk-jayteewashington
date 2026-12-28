import { UserEmail } from "../../models/ses";

// The email you receive when someone sends the contact form.
//
// Email apps ignore most modern CSS, so the layout uses tables and inline styles.

const LOGO_URL = 'https://www.jayteewashington.com/assets/justMEJTLogo.png';
const FONT = "Arial, 'Helvetica Neue', Helvetica, sans-serif";

export type EmailDetails = {
    site: string; // where it was sent from, e.g. www.jayteewashington.com
    receivedAt: Date;
}

// Escape user input so submitted HTML/scripts render as plain text in the email
const escapeHtml = (value: string): string =>
    value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

const formatDate = (date: Date): string =>
    date.toLocaleString('en-US', { dateStyle: 'full', timeStyle: 'short', timeZone: 'America/New_York' }) + ' ET';

// One line only: line breaks aren't allowed in a subject
export const EmailSubject = (email: UserEmail): string =>
    `New message from ${email.name.replace(/\s+/g, ' ')}`;

// For email apps that don't show HTML
export const EmailText = (email: UserEmail, details: EmailDetails): string =>
`New message from your website

Name: ${email.name}
Email: ${email.email}
Received: ${formatDate(details.receivedAt)}

Message:
${email.comments}

--
Sent from the contact form on ${details.site}`;

const row = (label: string, value: string): string => `
                                <tr>
                                    <td style="padding:6px 16px 6px 0;width:80px;font-family:${FONT};font-size:14px;line-height:20px;color:#5b6170;vertical-align:top;">${label}</td>
                                    <td style="padding:6px 0;font-family:${FONT};font-size:14px;line-height:20px;color:#02011A;vertical-align:top;word-break:break-word;">${value}</td>
                                </tr>`;

export const EmailTemplate = (email: UserEmail, details: EmailDetails): string => {
    const name = escapeHtml(email.name);
    const address = escapeHtml(email.email);
    const message = escapeHtml(email.comments).replace(/\r?\n/g, '<br>');
    const mailto = `mailto:${encodeURIComponent(email.email).replace('%40', '@')}`;
    const replyLink = escapeHtml(`${mailto}?subject=${encodeURIComponent('Re: Your message to JT Washington')}`);

    return `<!DOCTYPE html>
<html lang="en">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>New message from ${name}</title>
    </head>
    <body style="margin:0;padding:0;background-color:#f2f4f7;">
        <div style="display:none;max-height:0;overflow:hidden;">${escapeHtml(email.comments.replace(/\s+/g, ' ').slice(0, 120))}</div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f2f4f7;">
            <tr>
                <td align="center" style="padding:32px 12px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background-color:#ffffff;border:1px solid #e1e4ea;">
                        <tr>
                            <td style="padding:20px 32px 20px 13px;background-color:#02011A;border-bottom:4px solid #11BCBC;">
                                <img src="${LOGO_URL}" width="160" height="56" alt="justMEJT Studios" style="display:block;border:0;font-family:${FONT};font-size:18px;color:#ffffff;">
                            </td>
                        </tr>
                        <tr>
                            <td style="padding:32px 32px 8px;">
                                <h1 style="margin:0 0 8px;font-family:${FONT};font-size:22px;line-height:30px;font-weight:bold;color:#02011A;word-break:break-word;">New message from ${name}</h1>
                                <p style="margin:0;font-family:${FONT};font-size:15px;line-height:22px;color:#5b6170;">Someone has contacted you through your website.</p>
                            </td>
                        </tr>
                        <tr>
                            <td style="padding:16px 32px;">
                                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${row('Name', name)}${row('Email', `<a href="${escapeHtml(mailto)}" style="color:#0b6e6e;">${address}</a>`)}${row('Received', formatDate(details.receivedAt))}
                                </table>
                            </td>
                        </tr>
                        <tr>
                            <td style="padding:8px 32px 24px;">
                                <p style="margin:0 0 8px;font-family:${FONT};font-size:14px;line-height:20px;font-weight:bold;color:#02011A;">Message</p>
                                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                                    <tr>
                                        <td style="padding:16px 20px;background-color:#f6f8fa;border-left:4px solid #11BCBC;font-family:${FONT};font-size:15px;line-height:24px;color:#02011A;word-break:break-word;">${message}</td>
                                    </tr>
                                </table>
                            </td>
                        </tr>
                        <tr>
                            <td style="padding:0 32px 32px;">
                                <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                                    <tr>
                                        <td style="background-color:#11BCBC;border-radius:6px;">
                                            <a href="${replyLink}" style="display:inline-block;padding:12px 24px;font-family:${FONT};font-size:15px;line-height:20px;font-weight:bold;color:#02011A;text-decoration:none;">Reply by email</a>
                                        </td>
                                    </tr>
                                </table>
                            </td>
                        </tr>
                        <tr>
                            <td style="padding:16px 32px;background-color:#f6f8fa;border-top:1px solid #e1e4ea;font-family:${FONT};font-size:12px;line-height:18px;color:#5b6170;">
                                Sent from the contact form on ${escapeHtml(details.site)}
                            </td>
                        </tr>
                    </table>
                </td>
            </tr>
        </table>
    </body>
</html>`;
};
