# @weaveintel/notifications

## 0.4.1

### Patch Changes

- Updated dependencies [8c4a4a5]
  - @weaveintel/connect@0.6.0

## 0.4.0

### Minor Changes

- f0f28dc: New subpath `@weaveintel/notifications/transports`: email, SMS and browser-push transports that take a `@weaveintel/connect` credential and send through the host's own outbound door. Email through SMTP (STARTTLS or implicit TLS, AUTH PLAIN, LOGIN or XOAUTH2, MIME with encoded headers; never signs in over an unencrypted connection), SendGrid, Postmark, Mailgun, Resend and Microsoft Graph; SMS through Twilio, Vonage and Sinch; Web Push with VAPID (RFC 8291 `aes128gcm` encryption and RFC 8292 signing, known push services only, `onGone` for expired subscriptions). `NOTIFICATION_PROVIDERS` describes each provider as data, and `transportFromConfig` builds a transport from a channel row.

## 0.3.3

### Patch Changes

- Updated dependencies [adc6816]
- Updated dependencies [634d6ab]
- Updated dependencies [6820dc8]
- Updated dependencies [65997db]
- Updated dependencies [d20ceb5]
  - @weaveintel/core@0.4.0
  - @weaveintel/resilience@0.1.4

## 0.3.2

### Patch Changes

- Updated dependencies
  - @weaveintel/core@0.3.0
  - @weaveintel/resilience@0.1.3

## 0.3.1

### Patch Changes

- Updated dependencies [766246e]
  - @weaveintel/core@0.2.0
  - @weaveintel/resilience@0.1.2

## 0.3.0

### Added

- `createPushChannel({ transport, render? })` over a host `PushTransport`, `createRecordingPushTransport`
  and `defaultPushRender`. `render` returns exactly the `PushContent` (title, body, data) a push carries,
  so a host can keep record titles off a lock screen (geniWeave slice 1i, G-HOST-16).
- `render` option on `createWebPushChannel`, `createApnsChannel` and `createFcmChannel`. Default unchanged
  (title, body and data).

## 0.2.0

### Added

- `NotificationTypeRegistry` (GAPS G-WI-15): `<app>.<module>.<event>` types with default channels,
  per-channel templates, priority, collapse/dedupe, `digestable`, `breakthrough` and `permission`;
  `buildNotification` sets `data.type_key`.
- `preferenceSuppression` (G-WI-16): org → role → user preference rows with final policy rows, quiet
  hours in the row's time zone, digests for digestable types, breakthrough types skip quiet hours;
  `createInMemoryDigestSink`, `buildDigestNotification`.
- Dispatcher options `types`, `permissionCheck`, `digest`: an unregistered type, an unconfirmed
  permission or a preference error withholds the notification (fail closed). `DispatchResult` gains
  `digested` and `skipped`; a `SuppressionPolicy` may implement `decide()`.
- Email, SMS and Microsoft Teams channels over host-supplied transports (G-WI-17):
  `createEmailChannel`, `createSmsChannel`, `createTeamsChannel`, `createTeamsWebhookTransport` (https
  Microsoft webhook hosts only, hardened fetch), and recording test doubles. No credentials in the
  library.
