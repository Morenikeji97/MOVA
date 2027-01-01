"use server";

import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkRateLimit, RATE_LIMIT_MESSAGE } from "@/lib/rate-limit";
import { getRequestIp } from "@/lib/request-ip";
import {
  validatePartnerWaitlist,
  validateWaitlist,
  WAITLIST_SOURCES,
  type WaitlistAudience,
  type WaitlistSource,
} from "@/lib/prelaunch";
import { notifyWaitlistSignup } from "@/lib/notifications";

/** `confirmed`: whether a confirmation email was actually sent (false for a
 * WhatsApp-only signup, or if Resend didn't accept it) — the form uses this
 * to decide whether "check your inbox" is true, not just whether the signup
 * itself succeeded, which it always did by the time `ok: true` comes back.
 * `already`: this email had signed up before, so nothing was saved or sent.
 * `values`: what was typed, so the form can put it back after an error
 * (React clears a form once its action finishes). */
export type JoinWaitlistResult =
  | { ok: true; confirmed: boolean; already?: boolean }
  | { ok: false; error: string; values?: WaitlistFormValues };

export type WaitlistFormValues = {
  name: string;
  email: string;
  whatsapp: string;
  country: string;
  audience: string;
};

const GENERIC_ERROR =
  "We couldn't add you just now. Please try again, or message us on WhatsApp.";

/**
 * Whether a buyer or seller already signed up with this email. The unique
 * index (migration 0072) is the real guarantee; this lookup also covers the
 * time before that migration is applied. Uses the service role because the
 * public can't read the table. If it fails, the insert goes ahead.
 */
async function isOnWaitlist(email: string): Promise<boolean> {
  try {
    const { data, error } = await createAdminClient()
      .from("waitlist_signups")
      .select("id")
      .eq("email", email)
      .in("audience", ["buyer", "seller"])
      .limit(1);
    if (error) throw error;
    return data.length > 0;
  } catch (err) {
    console.error("isOnWaitlist failed:", err);
    return false;
  }
}

/**
 * "Join the waitlist" — the pre-launch replacement for Reserve and the fee
 * checkout, and the "get notified" form for sellers on /sell. Anyone may
 * sign up, signed in or not.
 *
 * Inserts with the caller's own session (anon or authenticated), so the
 * waitlist_signups grants + RLS policy (insert-only; admin read) are what
 * actually apply — this action adds validation and a per-IP rate limit.
 *
 * Never throws: every failure comes back as { ok: false, error } so the
 * form always shows a message instead of an error page.
 */
export async function joinWaitlist(
  _prev: JoinWaitlistResult | null,
  formData: FormData,
): Promise<JoinWaitlistResult> {
  const str = (k: string) => String(formData.get(k) ?? "");
  const values: WaitlistFormValues = {
    name: str("name"),
    email: str("email"),
    whatsapp: str("whatsapp"),
    country: str("country"),
    audience: str("audience"),
  };
  try {
    const v = validateWaitlist(values);
    if (!v.ok) return { ...v, values };

    const rawSource = formData.get("source");
    const source: WaitlistSource = WAITLIST_SOURCES.includes(rawSource as WaitlistSource)
      ? (rawSource as WaitlistSource)
      : "site";
    // The buyer/seller form only; partners go through joinPartnerWaitlist.
    const audience: WaitlistAudience = values.audience === "seller" ? "seller" : "buyer";
    const rawVehicle = formData.get("vehicleId");
    const vehicleId =
      typeof rawVehicle === "string" && /^[0-9a-f-]{36}$/i.test(rawVehicle) ? rawVehicle : null;

    const ip = await getRequestIp();
    const allowed = await checkRateLimit(`waitlist:${ip ?? "unknown"}`, 5, 60 * 60);
    if (!allowed) return { ok: false, error: RATE_LIMIT_MESSAGE, values };

    if (v.email && (await isOnWaitlist(v.email))) return { ok: true, confirmed: false, already: true };

    const supabase = await createClient();
    const { error } = await supabase.from("waitlist_signups").insert({
      full_name: v.name,
      email: v.email,
      whatsapp: v.whatsapp,
      country: v.country,
      vehicle_id: vehicleId,
      source,
      audience,
    });
    // Unique violation: the same email got in between the lookup and here.
    if (error?.code === "23505") return { ok: true, confirmed: false, already: true };
    if (error) {
      console.error("joinWaitlist: insert failed", error);
      return { ok: false, error: GENERIC_ERROR, values };
    }
    const confirmed = await notifyWaitlistSignup({ email: v.email, audience, country: v.country });
    return { ok: true, confirmed };
  } catch (err) {
    console.error("joinWaitlist: unexpected failure", err);
    return { ok: false, error: GENERIC_ERROR, values };
  }
}

/**
 * "Register your interest" for partners: /inspectors (audience inspector)
 * and /clearing-agents (audience clearing_agent). Same table and same
 * insert-only grants as joinWaitlist; lib/prelaunch.ts validatePartnerWaitlist
 * decides which fields each audience needs. Never throws.
 */
export async function joinPartnerWaitlist(
  _prev: JoinWaitlistResult | null,
  formData: FormData,
): Promise<JoinWaitlistResult> {
  try {
    const audience = formData.get("audience");
    if (audience !== "inspector" && audience !== "clearing_agent") {
      return { ok: false, error: GENERIC_ERROR };
    }
    const str = (k: string) => String(formData.get(k) ?? "");
    const v = validatePartnerWaitlist({
      audience,
      fullName: str("full_name"),
      email: str("email"),
      whatsapp: str("whatsapp"),
      company: str("company"),
      cityState: str("city_state"),
      experience: str("experience"),
      ports: formData.getAll("ports").map(String),
      licenseNumber: str("license_number"),
    });
    if (!v.ok) return v;

    const ip = await getRequestIp();
    const allowed = await checkRateLimit(`waitlist:${ip ?? "unknown"}`, 5, 60 * 60);
    if (!allowed) return { ok: false, error: RATE_LIMIT_MESSAGE };

    const supabase = await createClient();
    const { error } = await supabase.from("waitlist_signups").insert({
      ...v.row,
      source: audience === "inspector" ? "inspectors" : "clearing_agents",
    });
    if (error) {
      console.error("joinPartnerWaitlist: insert failed", error);
      return { ok: false, error: GENERIC_ERROR };
    }
    const confirmed = await notifyWaitlistSignup({
      email: v.row.email,
      audience: v.row.audience,
      country: v.row.country,
    });
    return { ok: true, confirmed };
  } catch (err) {
    console.error("joinPartnerWaitlist: unexpected failure", err);
    return { ok: false, error: GENERIC_ERROR };
  }
}
