import { formatDay } from "@/lib/shipper-verification";
import { createAdminClient } from "@/lib/supabase/admin";
import { sendEmail, renderEmailShell, escapeHtml } from "@/lib/email";
import { checkRateLimit } from "@/lib/rate-limit";
import { appUrl } from "@/lib/app-url";
import { dealEmails, type DealEvent, type DealRole } from "@/lib/deal-emails";
import {
  WAITLIST_AUDIENCE_LABEL,
  WAITLIST_COUNTRIES,
  type WaitlistAudience,
  type WaitlistCountryCode,
} from "@/lib/prelaunch";

/**
 * Email notifications for the moments buyers/sellers/shippers need to know
 * about, per trigger. Every function here is self-contained (does its own
 * admin-client lookups) and never throws — `sendEmail` itself never throws,
 * and every lookup below is defensive (a missing row/email just means no
 * email goes out, not an error surfaced to the caller). Call sites can
 * `await` these without a try/catch and without risking the underlying
 * action (message sent, payment recorded, status changed) failing because
 * a notification couldn't be built or sent.
 *
 * All recipient-email lookups go through the service-role client
 * (createAdminClient) regardless of which client the calling action itself
 * uses — "users read own" RLS means a regular session can only read its own
 * row, never the other party's email.
 */

function vehicleTitle(v: { year: number; make: string; model: string; trim?: string | null }) {
  return `${v.year} ${v.make} ${v.model}${v.trim ? ` ${v.trim}` : ""}`;
}

const usdCents = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
});

// ── Chat ─────────────────────────────────────────────────────────────────

/**
 * New chat message. Debounced per (conversation, recipient) — at most one
 * email every 5 minutes regardless of how many messages arrive in that
 * window, reusing the same check_rate_limit RPC the rate-limiting feature
 * added (migration 0024) as a debounce primitive: max_count=1 within
 * window_seconds is exactly "don't notify again until this much time has
 * passed."
 */
export async function notifyNewChatMessage(
  conversationId: string,
  recipientId: string,
): Promise<void> {
  const allowed = await checkRateLimit(`chat-notify:${conversationId}:${recipientId}`, 1, 300);
  if (!allowed) return;

  const admin = createAdminClient();
  const { data: conversation } = await admin
    .from("conversations")
    .select("vehicle_id, buyer_id, seller_id")
    .eq("id", conversationId)
    .maybeSingle();
  if (!conversation) return;

  const [{ data: recipient }, { data: vehicle }] = await Promise.all([
    admin.from("users").select("email").eq("id", recipientId).maybeSingle(),
    admin
      .from("vehicles")
      .select("year, make, model, trim")
      .eq("id", conversation.vehicle_id)
      .maybeSingle(),
  ]);
  if (!recipient?.email || !vehicle) return;

  const isBuyerRecipient = recipientId === conversation.buyer_id;
  const origin = await appUrl();
  const link = isBuyerRecipient
    ? `${origin}/browse/${conversation.vehicle_id}`
    : `${origin}/seller/messages/${conversationId}`;

  await sendEmail({
    to: recipient.email,
    subject: `New message about the ${vehicleTitle(vehicle)}`,
    html: renderEmailShell({
      heading: "New message",
      bodyHtml: `<p style="margin:0;">You have a new message about the ${vehicleTitle(vehicle)}.</p>`,
      ctaLabel: "View conversation",
      ctaHref: link,
    }),
  });
}

// ── Fee payment ──────────────────────────────────────────────────────────

/**
 * ShipMova facilitation fee confirmed as paid — covers both trigger paths
 * (Stripe card payment, admin bank-transfer confirmation), since both land
 * on the exact same event: mova_fee_payment_status = 'paid'.
 */
export async function notifyFeePaymentConfirmed(purchaseRequestId: string): Promise<void> {
  // The seller hears too (both paths — card webhook and bank transfer — land here).
  await notifyDealEvent("fee_paid", { purchaseRequestId });
  const admin = createAdminClient();
  const { data: pr } = await admin
    .from("purchase_requests")
    .select("buyer_id, vehicle_id")
    .eq("id", purchaseRequestId)
    .maybeSingle();
  if (!pr) return;

  const [{ data: buyer }, { data: vehicle }] = await Promise.all([
    admin.from("users").select("email").eq("id", pr.buyer_id).maybeSingle(),
    admin.from("vehicles").select("year, make, model, trim").eq("id", pr.vehicle_id).maybeSingle(),
  ]);
  if (!buyer?.email || !vehicle) return;

  const origin = await appUrl();
  await sendEmail({
    to: buyer.email,
    subject: `ShipMova fee confirmed — ${vehicleTitle(vehicle)}`,
    html: renderEmailShell({
      heading: "Payment confirmed",
      bodyHtml: `<p style="margin:0 0 8px;">Your ShipMova fee for the ${vehicleTitle(vehicle)} is confirmed. Next, the car price goes into Escrow.com &mdash; ShipMova sets up the escrow transaction and it appears on your dashboard.</p><p style="margin:0;">ShipMova will never send you bank details by email, WhatsApp or text, or ask you to pay a person directly. If anyone does, it&rsquo;s a scam &mdash; stop and message us.</p>`,
      ctaLabel: "View your dashboard",
      ctaHref: `${origin}/buyer/dashboard`,
    }),
  });
}

// ── Reservation status changes ───────────────────────────────────────────

/** Auto-released for non-payment (lib/auto-release.ts / the release cron). */
export async function notifyReservationExpired(purchaseRequestId: string): Promise<void> {
  const admin = createAdminClient();
  const { data: pr } = await admin
    .from("purchase_requests")
    .select("buyer_id, vehicle_id")
    .eq("id", purchaseRequestId)
    .maybeSingle();
  if (!pr) return;

  const [{ data: buyer }, { data: vehicle }] = await Promise.all([
    admin.from("users").select("email").eq("id", pr.buyer_id).maybeSingle(),
    admin.from("vehicles").select("year, make, model, trim").eq("id", pr.vehicle_id).maybeSingle(),
  ]);
  if (!buyer?.email || !vehicle) return;

  const origin = await appUrl();
  await sendEmail({
    to: buyer.email,
    subject: `Your reservation expired — ${vehicleTitle(vehicle)}`,
    html: renderEmailShell({
      heading: "Reservation expired",
      bodyHtml: `<p style="margin:0;">Your reservation for the ${vehicleTitle(vehicle)} expired because payment wasn&rsquo;t completed in time. You can reserve it again if it&rsquo;s still available.</p>`,
      ctaLabel: "Browse vehicles",
      ctaHref: `${origin}/browse`,
    }),
  });
}

/** Seller proposed (or revised) a negotiated price — app/chat/actions.ts. */
export async function notifyNegotiatedPriceProposed(
  purchaseRequestId: string,
  priceUsd: number,
): Promise<void> {
  const admin = createAdminClient();
  const { data: pr } = await admin
    .from("purchase_requests")
    .select("buyer_id, vehicle_id")
    .eq("id", purchaseRequestId)
    .maybeSingle();
  if (!pr) return;

  const [{ data: buyer }, { data: vehicle }] = await Promise.all([
    admin.from("users").select("email").eq("id", pr.buyer_id).maybeSingle(),
    admin.from("vehicles").select("year, make, model, trim").eq("id", pr.vehicle_id).maybeSingle(),
  ]);
  if (!buyer?.email || !vehicle) return;

  const origin = await appUrl();
  await sendEmail({
    to: buyer.email,
    subject: `New price offer — ${vehicleTitle(vehicle)}`,
    html: renderEmailShell({
      heading: "The seller sent a new price",
      bodyHtml: `<p style="margin:0;">The seller offered ${usdCents.format(priceUsd)} for the ${vehicleTitle(vehicle)}. Review it on your dashboard.</p>`,
      ctaLabel: "Review offer",
      ctaHref: `${origin}/buyer/dashboard`,
    }),
  });
}

/** Admin rejected a buyer's bank-transfer proof. */
export async function notifyBankTransferRejected(
  purchaseRequestId: string,
  reason: string,
): Promise<void> {
  const admin = createAdminClient();
  const { data: pr } = await admin
    .from("purchase_requests")
    .select("buyer_id, vehicle_id")
    .eq("id", purchaseRequestId)
    .maybeSingle();
  if (!pr) return;

  const [{ data: buyer }, { data: vehicle }] = await Promise.all([
    admin.from("users").select("email").eq("id", pr.buyer_id).maybeSingle(),
    admin.from("vehicles").select("year, make, model, trim").eq("id", pr.vehicle_id).maybeSingle(),
  ]);
  if (!buyer?.email || !vehicle) return;

  const origin = await appUrl();
  await sendEmail({
    to: buyer.email,
    subject: `Bank transfer needs another look — ${vehicleTitle(vehicle)}`,
    html: renderEmailShell({
      heading: "We couldn't confirm your transfer",
      bodyHtml: `<p style="margin:0 0 8px;">ShipMova couldn&rsquo;t confirm your bank transfer for the ${vehicleTitle(vehicle)}: ${reason}</p><p style="margin:0;">You can upload new proof or pay by card instead.</p>`,
      ctaLabel: "Try again",
      ctaHref: `${origin}/buyer/dashboard`,
    }),
  });
}

// ── Reviews ──────────────────────────────────────────────────────────────

/** A review about you was published — app/reviews/actions.ts moderateReview. */
export async function notifyNewReview(reviewId: string): Promise<void> {
  const admin = createAdminClient();
  const { data: review } = await admin
    .from("reviews")
    .select("reviewee_id, reviewee_shipper_id, rating")
    .eq("id", reviewId)
    .maybeSingle();
  if (!review) return;

  let email: string | null = null;
  if (review.reviewee_id) {
    const { data } = await admin
      .from("users")
      .select("email")
      .eq("id", review.reviewee_id)
      .maybeSingle();
    email = data?.email ?? null;
  } else if (review.reviewee_shipper_id) {
    const { data } = await admin
      .from("shippers")
      .select("contact_email")
      .eq("id", review.reviewee_shipper_id)
      .maybeSingle();
    email = data?.contact_email ?? null;
  }
  if (!email) return;

  const origin = await appUrl();
  await sendEmail({
    to: email,
    subject: "You received a new review on ShipMova",
    html: renderEmailShell({
      heading: "New review",
      bodyHtml: `<p style="margin:0;">You received a ${review.rating}-star review on ShipMova.</p>`,
      ctaLabel: "View your reviews",
      ctaHref: origin,
    }),
  });
}

// ── Disputes ─────────────────────────────────────────────────────────────

/** A dispute was filed against the other party on this reservation. */
export async function notifyDisputeFiled(
  purchaseRequestId: string,
  reporterId: string,
): Promise<void> {
  const admin = createAdminClient();
  const { data: pr } = await admin
    .from("purchase_requests")
    .select("buyer_id, vehicle_id")
    .eq("id", purchaseRequestId)
    .maybeSingle();
  if (!pr) return;

  const { data: vehicle } = await admin
    .from("vehicles")
    .select("year, make, model, trim, seller_id")
    .eq("id", pr.vehicle_id)
    .maybeSingle();
  if (!vehicle) return;

  // The other party — whoever on this reservation didn't file the report.
  const recipientId = reporterId === pr.buyer_id ? vehicle.seller_id : pr.buyer_id;
  const { data: recipient } = await admin
    .from("users")
    .select("email")
    .eq("id", recipientId)
    .maybeSingle();
  if (!recipient?.email) return;

  const origin = await appUrl();
  const isSellerRecipient = recipientId === vehicle.seller_id;
  await sendEmail({
    to: recipient.email,
    subject: `A dispute was filed — ${vehicleTitle(vehicle)}`,
    html: renderEmailShell({
      heading: "A dispute was filed",
      bodyHtml: `<p style="margin:0;">A dispute was filed regarding the ${vehicleTitle(vehicle)}. ShipMova will review it and reach a decision.</p>`,
      ctaLabel: "View details",
      ctaHref: `${origin}${isSellerRecipient ? "/seller/reservations" : "/buyer/dashboard"}`,
    }),
  });
}

/** Admin approved (for refund) or denied a dispute. */
export async function notifyDisputeDecision(disputeId: string): Promise<void> {
  const admin = createAdminClient();
  const { data: dispute } = await admin
    .from("disputes")
    .select("reporter_id, purchase_request_id, status, decision_reason")
    .eq("id", disputeId)
    .maybeSingle();
  if (!dispute || (dispute.status !== "approved_pending_refund" && dispute.status !== "denied")) {
    return;
  }

  const { data: pr } = await admin
    .from("purchase_requests")
    .select("buyer_id, vehicle_id")
    .eq("id", dispute.purchase_request_id)
    .maybeSingle();
  if (!pr) return;

  const [{ data: reporter }, { data: vehicle }] = await Promise.all([
    admin.from("users").select("email").eq("id", dispute.reporter_id).maybeSingle(),
    admin.from("vehicles").select("year, make, model, trim").eq("id", pr.vehicle_id).maybeSingle(),
  ]);
  if (!reporter?.email || !vehicle) return;

  const approved = dispute.status === "approved_pending_refund";
  const origin = await appUrl();
  const reporterIsBuyer = dispute.reporter_id === pr.buyer_id;
  await sendEmail({
    to: reporter.email,
    subject: `Dispute decision — ${vehicleTitle(vehicle)}`,
    html: renderEmailShell({
      heading: approved ? "Your dispute was approved" : "Your dispute was denied",
      bodyHtml: `<p style="margin:0;">${
        approved
          ? "ShipMova approved your dispute for a refund."
          : `ShipMova reviewed your dispute and didn&rsquo;t approve it${dispute.decision_reason ? `: ${dispute.decision_reason}` : "."}`
      }</p>`,
      ctaLabel: "View details",
      ctaHref: `${origin}${reporterIsBuyer ? "/buyer/dashboard" : "/seller/reservations"}`,
    }),
  });
}

// ── Shipper applications ─────────────────────────────────────────────────

/**
 * A shipper applied at /shipper/signup: confirm to the applicant, and alert
 * every admin so the application is reviewed. Returns whether the
 * applicant's confirmation was accepted by Resend, so the signup page can
 * say so if it wasn't (the application itself is already saved).
 */
export async function notifyShipperApplication(
  shipperId: string,
): Promise<{ applicantEmailed: boolean }> {
  const admin = createAdminClient();
  const { data: shipper } = await admin
    .from("shippers")
    .select("company_name, contact_name, contact_email, status")
    .eq("id", shipperId)
    .maybeSingle();
  if (!shipper) return { applicantEmailed: false };

  const origin = await appUrl();
  const applicantEmailed = await sendEmail({
    to: shipper.contact_email,
    subject: "We received your ShipMova shipper application",
    html: renderEmailShell({
      heading: "Application received",
      bodyHtml: `<p style="margin:0 0 8px;">Thanks, ${escapeHtml(shipper.contact_name)}. Your application for ${escapeHtml(shipper.company_name)} is with the ShipMova team for review. We&rsquo;ll email you when it&rsquo;s approved.</p><p style="margin:0;">No fees for founding partners: ShipMova charges you nothing.</p>`,
      ctaLabel: "About shipping with ShipMova",
      ctaHref: `${origin}/shipper`,
    }),
  });

  const { data: admins } = await admin.from("users").select("email").eq("role", "admin");
  for (const a of admins ?? []) {
    await sendEmail({
      to: a.email,
      subject: `New shipper application — ${shipper.company_name}`,
      html: renderEmailShell({
        heading: "New shipper application",
        bodyHtml: `<p style="margin:0;">${escapeHtml(shipper.company_name)} (${escapeHtml(shipper.contact_email)}) applied to ship with ShipMova. It stays pending until you approve it.</p>`,
        ctaLabel: "Review applications",
        ctaHref: `${origin}/admin/shippers`,
      }),
    });
  }

  return { applicantEmailed };
}


// ── Buyer ID review ──────────────────────────────────────────────────────

/** A buyer's ID needs the founder's review (name mismatch or Togo/Benin photo). */
export async function notifyBuyerIdReview(buyerId: string, reason: string): Promise<void> {
  const admin = createAdminClient();
  const [{ data: buyer }, { data: admins }] = await Promise.all([
    admin.from("users").select("email").eq("id", buyerId).maybeSingle(),
    admin.from("users").select("email").eq("role", "admin"),
  ]);
  const origin = await appUrl();
  for (const a of admins ?? []) {
    await sendEmail({
      to: a.email,
      subject: "A buyer's ID needs your review",
      html: renderEmailShell({
        heading: "Buyer ID to review",
        bodyHtml: `<p style="margin:0;">${escapeHtml(buyer?.email ?? "A buyer")}: ${escapeHtml(reason)}. Their account stays on hold until you decide.</p>`,
        ctaLabel: "Review buyer IDs",
        ctaHref: `${origin}/admin/buyer-ids`,
      }),
    });
  }
}

/** Tells a buyer the outcome of an admin ID review. */
export async function notifyBuyerIdDecision(buyerId: string, approved: boolean, note: string | null): Promise<boolean> {
  const admin = createAdminClient();
  const { data: buyer } = await admin.from("users").select("email").eq("id", buyerId).maybeSingle();
  if (!buyer?.email) return false;
  const origin = await appUrl();
  return sendEmail({
    to: buyer.email,
    subject: approved ? "Your ShipMova ID is verified" : "We couldn't verify your ID",
    html: renderEmailShell({
      heading: approved ? "You're verified" : "ID not verified yet",
      bodyHtml: approved
        ? `<p style="margin:0;">Thanks — your ID is verified. Your ShipMova account is ready to use.</p>`
        : `<p style="margin:0;">We couldn't verify your ID${note ? `: ${escapeHtml(note)}` : ""}. Please try again from your account.</p>`,
      ctaLabel: approved ? "Browse cars" : "Verify your ID",
      ctaHref: `${origin}${approved ? "/browse" : "/buyer/verify-id"}`,
    }),
  });
}

// ── Shipper verification (0060) ──────────────────────────────────────────

async function adminEmails(): Promise<string[]> {
  const { data } = await createAdminClient().from("users").select("email").eq("role", "admin");
  return (data ?? []).map((a) => a.email).filter(Boolean);
}

/** A shipper sent an insurance certificate to check. */
export async function notifyShipperCoiSubmitted(shipperId: string): Promise<void> {
  const { data: s } = await createAdminClient().from("shippers").select("company_name").eq("id", shipperId).maybeSingle();
  const origin = await appUrl();
  for (const to of await adminEmails()) {
    await sendEmail({
      to,
      subject: "A shipper's insurance certificate needs checking",
      html: renderEmailShell({
        heading: "Insurance certificate to check",
        bodyHtml: `<p style="margin:0;">${escapeHtml(s?.company_name ?? "A shipper")} uploaded a marine cargo insurance certificate. They stay hidden from buyers until you approve it.</p>`,
        ctaLabel: "Review shippers",
        ctaHref: `${origin}/admin/shippers`,
      }),
    });
  }
}

/** Tells a shipper the outcome of a certificate or license check. */
export async function notifyShipperVerificationDecision(
  shipperId: string,
  what: "coi" | "license",
  ok: boolean,
  note: string | null,
): Promise<boolean> {
  const { data: s } = await createAdminClient()
    .from("shippers")
    .select("contact_email, company_name")
    .eq("id", shipperId)
    .maybeSingle();
  if (!s?.contact_email) return false;
  const origin = await appUrl();
  const subject =
    what === "coi"
      ? ok ? "Your insurance certificate is approved" : "We couldn't accept your insurance certificate"
      : ok ? "Your FMC/OTI license is checked" : "We couldn't find your FMC/OTI license";
  const body =
    what === "coi"
      ? ok
        ? "Your marine cargo insurance certificate is approved. Buyers see an \"Insured ✓\" badge on your rates while it's in date."
        : `Your insurance certificate wasn't accepted${note ? `: ${escapeHtml(note)}` : ""}. Please upload a new one in your shipper portal.`
      : ok
        ? "We found your license on the FMC's OTI list."
        : `We couldn't find your license on the FMC's OTI list${note ? `: ${escapeHtml(note)}` : ""}. Reply to this email with your correct license number.`;
  return sendEmail({
    to: s.contact_email,
    subject,
    html: renderEmailShell({
      heading: subject,
      bodyHtml: `<p style="margin:0;">${body}</p>`,
      ctaLabel: "Open your shipper portal",
      ctaHref: `${origin}/shipper/portal`,
    }),
  });
}

/** Insurance expiry reminder to the shipper (and admins on expiry). */
export async function notifyShipperCoiReminder(
  shipperId: string,
  stage: "30d" | "7d" | "expired",
  expiresOn: string,
): Promise<boolean> {
  const { data: s } = await createAdminClient()
    .from("shippers")
    .select("contact_email, company_name")
    .eq("id", shipperId)
    .maybeSingle();
  if (!s?.contact_email) return false;
  const origin = await appUrl();
  const when = escapeHtml(formatDay(expiresOn));
  const subject =
    stage === "expired"
      ? "Your insurance has expired — you're hidden from buyers"
      : `Your insurance certificate expires in ${stage === "30d" ? "30" : "7"} days`;
  const body =
    stage === "expired"
      ? `Your marine cargo insurance certificate expired on ${when}. Buyers can't see or book you until you upload your renewed certificate.`
      : `Your marine cargo insurance certificate expires on ${when}. Upload your renewed certificate before then to stay visible to buyers.`;
  const sent = await sendEmail({
    to: s.contact_email,
    subject,
    html: renderEmailShell({ heading: subject, bodyHtml: `<p style="margin:0;">${body}</p>`, ctaLabel: "Upload certificate", ctaHref: `${origin}/shipper/portal` }),
  });
  if (stage === "expired") {
    for (const to of await adminEmails()) {
      await sendEmail({
        to,
        subject: `${s.company_name}: insurance expired`,
        html: renderEmailShell({
          heading: "Shipper insurance expired",
          bodyHtml: `<p style="margin:0;">${escapeHtml(s.company_name)}'s certificate expired on ${when}. They're hidden from buyers automatically until a new one is approved.</p>`,
          ctaLabel: "Review shippers",
          ctaHref: `${origin}/admin/shippers`,
        }),
      });
    }
  }
  return sent;
}

/** A new inspector application (0063). */
export async function notifyInspectorApplication(name: string): Promise<void> {
  const { data: admins } = await createAdminClient().from("users").select("email").eq("role", "admin");
  const origin = await appUrl();
  for (const a of admins ?? []) {
    await sendEmail({
      to: a.email,
      subject: "New inspector application",
      html: renderEmailShell({
        heading: "Inspector application",
        bodyHtml: `<p style="margin:0;">${escapeHtml(name)} applied to inspect cars for ShipMova.</p>`,
        ctaLabel: "Review inspectors",
        ctaHref: `${origin}/admin/inspectors`,
      }),
    });
  }
}

// ── Account deletion (0069) ──────────────────────────────────────────────

/** A person asked to delete their account: confirm to them, alert staff. */
export async function notifyAccountDeletionRequested(requestId: string): Promise<void> {
  try {
    const admin = createAdminClient();
    const { data: r } = await admin.from("account_deletion_requests").select("user_id").eq("id", requestId).maybeSingle();
    if (!r) return;
    const [{ data: u }, { data: admins }] = await Promise.all([
      admin.from("users").select("email").eq("id", r.user_id).maybeSingle(),
      admin.from("users").select("email").eq("role", "admin"),
    ]);
    const origin = await appUrl();
    if (u?.email) {
      await sendEmail({
        to: u.email,
        subject: "We received your request to delete your ShipMova account",
        html: renderEmailShell({
          heading: "Account deletion requested",
          bodyHtml: `<p style="margin:0;">ShipMova has your request to delete your account. We'll email you when it's done, usually within 3 days. If you didn't ask for this, reply to this email or message us on WhatsApp straight away.</p>`,
        }),
      });
    }
    for (const a of admins ?? []) {
      await sendEmail({
        to: a.email,
        subject: "Account deletion request",
        html: renderEmailShell({
          heading: "Account deletion request",
          bodyHtml: `<p style="margin:0;">Someone asked to delete their account. It's in Action required.</p>`,
          ctaLabel: "Open account deletions",
          ctaHref: `${origin}/admin/account-deletions`,
        }),
      });
    }
  } catch (err) {
    console.error("notifyAccountDeletionRequested failed:", err);
  }
}

/** Sent to the person's ORIGINAL address — call before it's anonymised. */
export async function notifyAccountDeleted(email: string): Promise<boolean> {
  return sendEmail({
    to: email,
    subject: "Your ShipMova account has been deleted",
    html: renderEmailShell({
      heading: "Your account has been deleted",
      bodyHtml: `<p style="margin:0;">Your ShipMova account and the personal details on it have been deleted, as you asked. Records of completed deals and the policies you accepted are kept, no longer linked to your name or contact details. Thank you for using ShipMova.</p>`,
    }),
  });
}

// ── Deal stages (lib/deal-emails.ts) ─────────────────────────────────────

/**
 * Emails everyone a deal event concerns (lib/deal-emails.ts has who and
 * what). Give it whichever ids the caller has; the rest is looked up with
 * the service role. Never throws: a missing row or address means that
 * person isn't emailed, never that the caller's action fails. Call it only
 * after the stage change is confirmed, and only when the stage actually
 * changed, so nobody is emailed twice.
 */
export async function notifyDealEvent(
  event: DealEvent,
  ids: { purchaseRequestId?: string | null; shipmentId?: string | null; inspectionId?: string | null },
): Promise<void> {
  try {
    const admin = createAdminClient();
    let prId = ids.purchaseRequestId ?? null;
    let inspectorUserId: string | null = null;
    let payUsd: number | null = null;

    if (ids.inspectionId) {
      const { data: x } = await admin
        .from("inspections")
        .select("purchase_request_id, inspector_id, pay_usd")
        .eq("id", ids.inspectionId)
        .maybeSingle();
      if (x) {
        prId = prId ?? x.purchase_request_id;
        payUsd = x.pay_usd != null ? Number(x.pay_usd) : null;
        const { data: who } = await admin.from("inspectors").select("user_id").eq("id", x.inspector_id).maybeSingle();
        inspectorUserId = who?.user_id ?? null;
      }
    }

    type Shipment = { id: string; shipper_id: string; buyer_id: string; purchase_request_id: string | null; shipper_company_name: string | null; vehicle_year: number | null; vehicle_make: string | null; vehicle_model: string | null };
    const shipmentCols = "id, shipper_id, buyer_id, purchase_request_id, shipper_company_name, vehicle_year, vehicle_make, vehicle_model";
    let shipment: Shipment | null = null;
    if (ids.shipmentId) {
      const { data } = await admin.from("shipment_requests").select(shipmentCols).eq("id", ids.shipmentId).maybeSingle();
      shipment = (data as Shipment | null) ?? null;
      prId = prId ?? shipment?.purchase_request_id ?? null;
    } else if (prId) {
      const { data } = await admin
        .from("shipment_requests")
        .select(shipmentCols)
        .eq("purchase_request_id", prId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      shipment = (data as Shipment | null) ?? null;
    }

    let reference = "";
    let car = "";
    let buyerId: string | null = shipment?.buyer_id ?? null;
    let sellerId: string | null = null;
    if (prId) {
      const { data: pr } = await admin.from("purchase_requests").select("reference, buyer_id, vehicle_id").eq("id", prId).maybeSingle();
      if (pr) {
        reference = pr.reference ?? "";
        buyerId = pr.buyer_id;
        const { data: v } = await admin.from("vehicles").select("year, make, model, trim, seller_id").eq("id", pr.vehicle_id).maybeSingle();
        if (v) {
          car = vehicleTitle(v);
          sellerId = v.seller_id;
        }
      }
    }
    if (!car && shipment) {
      car = [shipment.vehicle_year, shipment.vehicle_make, shipment.vehicle_model].filter(Boolean).join(" ");
    }
    if (!car) car = "your car";

    let shipperUserId: string | null = null;
    let shipperContact: string | null = null;
    if (shipment) {
      const { data: s } = await admin.from("shippers").select("user_id, contact_email").eq("id", shipment.shipper_id).maybeSingle();
      shipperUserId = s?.user_id ?? null;
      shipperContact = s?.contact_email ?? null;
    }

    const userIds = [buyerId, sellerId, shipperUserId, inspectorUserId].filter((x): x is string => !!x);
    const { data: users } = userIds.length
      ? await admin.from("users").select("id, email").in("id", userIds)
      : { data: [] as { id: string; email: string | null }[] };
    const emailOf = (id: string | null) => (id ? (users ?? []).find((u) => u.id === id)?.email ?? null : null);
    const address: Record<DealRole, string | null> = {
      buyer: emailOf(buyerId),
      seller: emailOf(sellerId),
      shipper: emailOf(shipperUserId) ?? shipperContact,
      inspector: emailOf(inspectorUserId),
    };

    const origin = await appUrl();
    const emails = dealEmails(event, { reference, car, shipper: shipment?.shipper_company_name ?? null, payUsd });
    await Promise.all(
      emails.map((m) => {
        const to = address[m.to];
        if (!to) return Promise.resolve(false);
        return sendEmail({
          to,
          subject: m.subject,
          html: renderEmailShell({
            heading: escapeHtml(m.heading),
            bodyHtml: m.lines.map((l) => `<p style="margin:0 0 8px;">${escapeHtml(l)}</p>`).join(""),
            ctaLabel: escapeHtml(m.cta.label),
            ctaHref: `${origin}${m.cta.path}`,
          }),
        });
      }),
    );
  } catch (err) {
    console.error(`notifyDealEvent(${event}) failed:`, err);
  }
}

// ── Listing and inspector decisions ──────────────────────────────────────

/** A listing was approved (now live) or rejected (with the admin's reason). */
export async function notifyListingDecision(vehicleId: string, approved: boolean, reason: string | null): Promise<void> {
  try {
    const admin = createAdminClient();
    const { data: v } = await admin.from("vehicles").select("seller_id, year, make, model, trim").eq("id", vehicleId).maybeSingle();
    if (!v) return;
    const { data: seller } = await admin.from("users").select("email").eq("id", v.seller_id).maybeSingle();
    if (!seller?.email) return;
    const origin = await appUrl();
    const car = escapeHtml(vehicleTitle(v));
    await sendEmail({
      to: seller.email,
      subject: approved ? `Your ${vehicleTitle(v)} is live on ShipMova` : `Your ${vehicleTitle(v)} listing needs changes`,
      html: renderEmailShell({
        heading: approved ? "Your listing is live" : "Your listing wasn't approved",
        bodyHtml: approved
          ? `<p style="margin:0;">ShipMova approved your ${car}. Buyers can see and reserve it now.</p>`
          : `<p style="margin:0 0 8px;">ShipMova couldn't approve your ${car}.</p><p style="margin:0;">Reason: ${escapeHtml(reason ?? "")}</p>`,
        ctaLabel: approved ? "View your listing" : "Open My listings",
        ctaHref: approved ? `${origin}/browse/${vehicleId}` : `${origin}/seller/listings`,
      }),
    });
  } catch (err) {
    console.error("notifyListingDecision failed:", err);
  }
}

/** An inspector application was approved, rejected or the inspector suspended. */
export async function notifyInspectorDecision(
  inspectorId: string,
  status: "approved" | "rejected" | "suspended",
  reason: string | null,
): Promise<void> {
  try {
    const admin = createAdminClient();
    const { data: i } = await admin.from("inspectors").select("user_id").eq("id", inspectorId).maybeSingle();
    if (!i?.user_id) return;
    const { data: u } = await admin.from("users").select("email").eq("id", i.user_id).maybeSingle();
    if (!u?.email) return;
    const origin = await appUrl();
    const copy = {
      approved: ["You're a ShipMova inspector", "Your application is approved. ShipMova assigns inspections at random; new jobs appear in your inspections and by email."],
      rejected: ["Your inspector application", "ShipMova couldn't approve your application."],
      suspended: ["Your inspector account is paused", "ShipMova has paused your inspector account."],
    }[status];
    await sendEmail({
      to: u.email,
      subject: copy[0],
      html: renderEmailShell({
        heading: copy[0],
        bodyHtml: `<p style="margin:0 0 8px;">${escapeHtml(copy[1])}</p>${reason ? `<p style="margin:0;">Reason: ${escapeHtml(reason)}</p>` : ""}`,
        ctaLabel: "Open your inspections",
        ctaHref: `${origin}/inspector`,
      }),
    });
  } catch (err) {
    console.error("notifyInspectorDecision failed:", err);
  }
}

// ── Waitlist signups ─────────────────────────────────────────────────────

/**
 * Where the founder hears about every new waitlist / partner-interest
 * signup, instead of having to keep checking /admin/waitlist. Deliberately
 * not "every admin" (adminEmails()) — this is the founder's own inbox,
 * independent of who else is registered as an admin user.
 */
const WAITLIST_ALERT_EMAIL = "tobi@shipmova.com";

const waitlistJoinedAt = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** What a signup is told to expect next, by audience — kept to one line. */
const WAITLIST_CONFIRM_LINE: Record<WaitlistAudience, (country: string) => string> = {
  buyer: (country) => `We&rsquo;ll email you the moment buying opens in ${country}.`,
  seller: () => "We&rsquo;ll email you the moment buyers can start reserving cars.",
  shipper: (country) => `We&rsquo;ll email you as soon as ShipMova is ready for shippers in ${country}.`,
  inspector: (country) => `We&rsquo;ll email you as soon as ShipMova is ready for inspectors in ${country}.`,
  clearing_agent: (country) =>
    `We&rsquo;ll email you as soon as ShipMova is ready for clearing agents in ${country}.`,
};

/**
 * A new row in waitlist_signups (app/waitlist/actions.ts, both the buyer/
 * seller form and the inspector/clearing-agent "register your interest"
 * form) — right after the insert succeeds. Confirms to the signer, only if
 * they gave an email (a WhatsApp-only buyer/seller signup gets no
 * confirmation email, since there's nowhere to send one), and always alerts
 * the founder directly so new signups don't require checking the admin
 * page. Returns whether the signer's own confirmation was accepted by
 * Resend, so the form can say so if it wasn't — the signup itself is
 * already saved either way.
 */
export async function notifyWaitlistSignup({
  email,
  audience,
  country,
}: {
  email: string | null;
  audience: WaitlistAudience;
  country: WaitlistCountryCode;
}): Promise<boolean> {
  const countryName = WAITLIST_COUNTRIES.find((c) => c.code === country)?.name ?? country;
  // As it reads in a sentence ("opens in …").
  const countryInText =
    country === "OTHER" ? "your country" : country === "US" ? "the United States" : countryName;
  const roleLabel = WAITLIST_AUDIENCE_LABEL[audience];

  let confirmed = false;
  if (email) {
    confirmed = await sendEmail({
      to: email,
      subject: "You're on the list",
      html: renderEmailShell({
        heading: "You're on the list",
        bodyHtml: `<p style="margin:0 0 8px;">Thanks for joining the ShipMova waitlist. ${WAITLIST_CONFIRM_LINE[audience](countryInText)}</p><p style="margin:0;">ShipMova will never ask you to pay a person directly. If anyone does, it&rsquo;s a scam &mdash; stop and message us.</p>`,
        footerNote: "You&rsquo;re receiving this because you joined the ShipMova waitlist.",
      }),
    });
  }

  await sendEmail({
    to: WAITLIST_ALERT_EMAIL,
    subject: `New waitlist signup — ${roleLabel}, ${countryName}`,
    html: renderEmailShell({
      heading: "New waitlist signup",
      bodyHtml: `<p style="margin:0;">${escapeHtml(roleLabel)} &middot; ${escapeHtml(countryName)} &middot; ${waitlistJoinedAt.format(new Date())}</p>`,
    }),
  });

  return confirmed;
}
