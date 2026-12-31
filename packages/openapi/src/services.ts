// Per-service document metadata for the public spec.
//
// This is the ONLY hand-written content in the generated documents; everything
// else is projected from the Zod registry. Servers follow the deployment
// contract in product/deployment/SECRETS_AND_KEYS.md: one public edge,
// `https://app.gtm-api.com/{service}/v4`, path-routed by the gateway on the id
// host. There are no per-service subdomains.
//
// The public document lists the PRODUCTION server and nothing else. Local
// Docker ports belong to the dev API, not to the contract we publish: a
// `http://localhost:...` entry here reaches the reference site and its
// playground, where it is at best noise and at worst a reader pointing their
// first call at a port that does not exist on their machine.

import type { ServiceId } from '@gtm/mcp-runtime/types';

export type PublicServiceId = Exclude<ServiceId, 'support'>;

export interface ServerEntry {
  url: string;
  description: string;
}

export interface ServiceMeta {
  title: string;
  summary: string;
  servers: ServerEntry[];
  /** Conventions of this service alone, appended to the shared list of the document. */
  conventions?: string[];
}

/** The services that have a public `/api` surface in the registry. */
export const PUBLIC_SERVICES: PublicServiceId[] = ['linkedin', 'id', 'orchestration', 'email', 'calendars'];

export const SERVICE_META: Record<PublicServiceId, ServiceMeta> = {
  linkedin: {
    title: 'GTM API public contract: gtm.service.linkedin',
    summary:
      'Connected LinkedIn accounts and everything driven through them: account health and smart limits, conversations and messages, the connection graph, outbound posting, scraping, profile and company enrichment, and the antidetect browsers that execute it all.',
    servers: [
      { url: 'https://app.gtm-api.com/linkedin/v4', description: 'Production, through the app.gtm-api.com gateway' },
    ],
  },
  id: {
    title: 'GTM API public contract: gtm.service.id',
    summary:
      'Identity, access and money: users, teams and members, API keys, OAuth clients and authorizations, billing products, subscriptions, transactions and payment methods, notifications, TLS certificates and support requests.',
    servers: [
      { url: 'https://app.gtm-api.com/id/v4', description: 'Production, through the app.gtm-api.com gateway' },
    ],
  },
  orchestration: {
    title: 'GTM API public contract: gtm.service.orchestration',
    summary:
      'The cross-service execution plane: the platform-wide webhook registry and delivery log, plus mass actions (preview, commit, pace, pause, resume, canary) and their per-item child rows.',
    servers: [
      { url: 'https://app.gtm-api.com/orchestration/v4', description: 'Production, through the app.gtm-api.com gateway' },
    ],
  },
  email: {
    title: 'GTM API public contract: gtm.service.email',
    summary:
      "Connected mailboxes and everything driven through them: Google, Microsoft and IMAP/SMTP accounts with their limits, warmup and health, the hosted connect links their owners sign in through, the mirrored inbox (threads, messages, folders), sending now or on a schedule (a repeat under the caller's own key is answered by the first send), the stop-list, bounces and engagement, the sign-in applications mailboxes connect through, and tracking and sending domains.",
    servers: [
      { url: 'https://app.gtm-api.com/email/v4', description: 'Production, through the app.gtm-api.com gateway' },
    ],
    conventions: [
      "- A workspace may own several email servers, each with its own mailboxes and data, behind this one address. The `Email-Box-SID` header names the server a call is for (`em_bx_...`, listed by `POST /api/email-boxes/search` of gtm.service.id); without it the call goes to the workspace's primary server. A sid belongs to the server that answered it: on another server it is `not_found`. A workspace with no server serving yet answers 409 `conflict`, reason `email_box_not_ready`.",
    ],
  },
  calendars: {
    title: 'GTM API public contract: gtm.service.calendars',
    summary:
      'Connected calendars and everything driven through them: Google, Microsoft and CalDAV calendar accounts, the hosted links their owners sign in through, their calendars and events (read, written and answered at the provider, a repeating meeting as its dates), free-busy and availability over several people, and the log of what happened to each account.',
    servers: [
      { url: 'https://app.gtm-api.com/calendars/v4', description: 'Production, through the app.gtm-api.com gateway' },
    ],
    conventions: [
      '- Every time is ISO 8601 in UTC. An all-day event starts at midnight UTC of its first day; `ends_at` is exclusive.',
      '- A repeating event is a `master` row with its rule and one row per date inside a window of 30 days back and 395 days ahead: an `occurrence`, or an `exception` where that date was changed. A search lists the dates and leaves the masters out unless `kind` asks for them.',
      '- A write goes to the calendar at its provider first, and the answer is what the provider then holds. What an account\'s provider cannot do is said on the account (`capabilities`) and refused with what works instead.',
    ],
  },
};

export const CONTACT = {
  name: 'GTM API',
  url: 'https://gtm-api.com',
  email: 'support@gtm-api.com',
};

export const LICENSE = {
  name: 'Proprietary',
  url: 'https://gtm-api.com/license',
};

/** Bumped by hand when the shape of the generated document changes. */
export const SPEC_VERSION = '1.0';
