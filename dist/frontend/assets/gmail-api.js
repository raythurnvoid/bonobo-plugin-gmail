import {
  a as e,
  c as t,
  i as n,
  l as r,
  n as i,
  o as a,
  r as o,
  s,
  t as c,
} from "./zod.js";
var l = [7, 30, 90, 365],
  u = {
    "https://grand-finch-267.convex.site": `https://kindhearted-mallard-511.convex.site`,
    "https://dev-site.bonobo-senate.com": `https://dev-gmail-site.bonobo-senate.com`,
  },
  d = t().min(1).max(128),
  f = a().finite().nonnegative().nullable(),
  p = a().int().nonnegative(),
  m = s({
    organizationId: d,
    workspaceId: d,
    installationId: d,
    actorUserId: d,
  }),
  h = s({
    binding: m,
    clientRequestId: t().regex(/^[0-9a-f]{64}$/),
    accountId: d.nullable(),
    attemptId: d.nullable(),
    purpose: c([`connect`, `compose`]),
    backfillDays: e(l).nullable(),
  }),
  g = c([
    `preparing`,
    `pending`,
    `exchanging`,
    `awaiting_finish`,
    `finished`,
    `failed`,
    `cancelled`,
  ]),
  _ = s({
    attemptId: d,
    status: g,
    consentUrl: r()
      .refine((e) => new URL(e).origin === `https://accounts.google.com`)
      .optional(),
  }),
  v = s({
    binding: m,
    canWrite: o(),
    cursor: t().nullable(),
    attempt: s({
      attemptId: d,
      status: g,
      expiresAt: a().finite().positive(),
      clientRequestId: t().regex(/^[0-9a-f]{64}$/),
      accountId: d.nullable(),
      purpose: c([`connect`, `compose`]),
      backfillDays: e(l).nullable(),
    }).nullable(),
    backfillMaxDays: e(l).nullable(),
    accounts: i(
      s({
        accountId: d,
        emailAddress: n(),
        destinationPath: t().min(1),
        connectionGeneration: a().int().positive(),
        syncStatus: c([
          `backfilling`,
          `live`,
          `blocked`,
          `error`,
          `disconnected`,
        ]),
        syncError: t().nullable(),
        sourceError: c([
          `google_revoked`,
          `gmail_request`,
          `history_response_too_large`,
        ]).nullable(),
        pressReady: o(),
        canRepair: o(),
        needsReconnect: o(),
        isComposer: o(),
        canCompose: o(),
        backfillComplete: o(),
        messagesSynced: p,
        messagesSkipped: p,
        ledgerCounts: s({
          pending: p,
          done: p,
          skipped: p,
          failed: p,
          given_up: p,
          emailAssumed: p,
          permissionHeld: p,
        }),
        attachmentsSkippedReason: c([`plan`, `storage`]).nullable(),
        nextSyncAt: f,
        nextPermissionRetryAt: f,
        lastSyncedAt: f,
        watchExpiresAt: f,
        newestEmailAt: f,
        backfillAfter: a().int().nonnegative().nullable(),
      }),
    ).max(25),
  }),
  y = s({
    items: i(
      s({ gmailMessageId: t().regex(/^[0-9a-f]+$/), reasonCode: t() }),
    ).max(25),
    cursor: t().nullable(),
  });
function b(e) {
  return u[new URL(e).origin] ?? null;
}
var x = s({ code: t() }),
  S = class extends Error {
    code;
    constructor(e) {
      (super(e), (this.code = e));
    }
  },
  C = {
    unknown_host: `This page has no Gmail service for this Bonobo Senate host.`,
    press_access_changed: `Bonobo Senate access changed. Reopen the page to resume.`,
    page_write_refused: `You need write access to change this connection.`,
    account_capacity: `This service has reached its connection limit. Ask the operator to check hosting capacity.`,
    backfill_too_long: `This service saves less old mail now. Reload the page and choose a shorter time.`,
    rate_limited: `Too many requests. Wait a minute and try again.`,
    start_again: `This connection expired or stopped. Start again.`,
    choose_reconnect: `This Gmail account already exists here. Use Reconnect Gmail.`,
    gmail_account_changed: `Use the same Gmail account for Reconnect.`,
    invalid_finish_code: `The finish code is not valid. Copy it from the Google callback page.`,
    connection_changed: `The connection changed. Refresh this page.`,
    google_reconnect_needed: `Use Reconnect Gmail for this account.`,
    attempt_expired: `This connection expired. Start again.`,
    compose_not_granted: `Drafts are off for this account. Open the Gmail page and press Allow drafts and Send.`,
    not_composer: `Only the member who connected this account can write drafts for it.`,
    account_not_found: `This Gmail account is no longer connected here.`,
    draft_gone: `This draft is no longer in Gmail. It was sent or deleted there.`,
    draft_saving: `The draft is still being saved. Try again in a moment.`,
    draft_unreadable: `This draft was changed in Gmail into a form this page cannot edit. Open it in Gmail.`,
    draft_too_large: `A draft can have at most 50 KB of text. Shorten the body.`,
    invalid_recipient: `One of the addresses is not a valid email address. Use name@example.com or Name <name@example.com>.`,
    invalid_header: `The subject or an address has a line break. Remove it.`,
    no_recipient: `Add at least one recipient before you send.`,
    email_not_found: `Gmail no longer has the email this reply answers.`,
    gmail_busy: `Gmail is busy. Try again in a moment.`,
    gmail_refused: `Gmail refused the request. Try again, or check the draft in Gmail.`,
    body_too_large: `This draft is too large to save.`,
  };
function w() {
  return [...crypto.getRandomValues(new Uint8Array(32))]
    .map((e) => e.toString(16).padStart(2, `0`))
    .join(``);
}
function T(e) {
  return e instanceof S
    ? (C[e.code] ??
        `Gmail service is unavailable. Retry or ask the operator to check Convex.`)
    : `Gmail service is unavailable. Retry or ask the operator to check Convex.`;
}
async function E(e, t, n, r, i = 2e4) {
  let a = b(e.apiOrigin);
  if (!a) throw new S(`unknown_host`);
  let o = await e.getToken();
  for (let s = 0; s < 2; s++) {
    let c = await fetch(`${a}${t}`, {
      method: `POST`,
      redirect: `error`,
      headers: {
        Authorization: `Bearer ${o}`,
        "Content-Type": `application/json`,
      },
      body: JSON.stringify(n),
      signal: AbortSignal.timeout(i),
    });
    if (c.status === 401 && s === 0) {
      o = await e.refreshToken();
      continue;
    }
    let l = await c.json();
    if (!c.ok) {
      let e = x.safeParse(l);
      throw new S(e.success ? e.data.code : `service_unavailable`);
    }
    let u = r.safeParse(l);
    if (!u.success) throw new S(`service_unavailable`);
    return u.data;
  }
  throw new S(`press_access_changed`);
}
function D(e, t, n) {
  let r = n !== null && n > t ? 42e5 : 12e5;
  return e === null ? `unchecked` : t - e > r ? `delayed` : `recent`;
}
export {
  w as a,
  _ as c,
  y as i,
  v as l,
  D as n,
  E as o,
  T as r,
  h as s,
  S as t,
  l as u,
};
