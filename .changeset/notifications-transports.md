---
'@weaveintel/notifications': minor
---

New subpath `@weaveintel/notifications/transports`: email, SMS and browser-push transports that take a `@weaveintel/connect` credential and send through the host's own outbound door. Email through SMTP (STARTTLS or implicit TLS, AUTH PLAIN, LOGIN or XOAUTH2, MIME with encoded headers; never signs in over an unencrypted connection), SendGrid, Postmark, Mailgun, Resend and Microsoft Graph; SMS through Twilio, Vonage and Sinch; Web Push with VAPID (RFC 8291 `aes128gcm` encryption and RFC 8292 signing, known push services only, `onGone` for expired subscriptions). `NOTIFICATION_PROVIDERS` describes each provider as data, and `transportFromConfig` builds a transport from a channel row.
