import { UserEmail } from "../../models/ses";

// Escape user input so submitted HTML/scripts render as plain text in the email
const escapeHtml = (value: string): string =>
    value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

export const EmailTemplate = (email: UserEmail) => {
    return `
    <!DOCTYPE html>
    <html lang="en">
        <head>
            <meta charset="UTF-8" />
            <meta http-equiv="Content-Type" content="text/html"; charset="utf-8" />
            <meta http-equiv="X-UA-Compatible" content="IE=edge" />
            <meta name="viewport" content="width=device-width, initial-scale=1.0" />
            <title> Test Email </title>
        </head>
        <body>
        Hello Test <br>
        Name: ${escapeHtml(email.name)} <br>
        Email: ${escapeHtml(email.email)} <br>
        Comments: ${escapeHtml(email.comments).replace(/\n/g, '<br>')} <br>
        </body>
    </html>`;
}