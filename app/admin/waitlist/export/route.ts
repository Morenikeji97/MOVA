import { requireAdmin } from "@/lib/admin-auth";
import { logAdminAction } from "@/lib/admin-audit";
import { toCsv } from "@/lib/csv";
import { WAITLIST_AUDIENCES, type WaitlistAudience } from "@/lib/prelaunch";

export const dynamic = "force-dynamic";

// The API returns at most 1,000 rows per request.
const BATCH = 1000;

const HEADER = [
  "Joined (UTC)", "Name", "Email", "WhatsApp", "Role", "Country", "Source",
  "Company", "City and state", "Experience", "Ports served", "License / CAC",
];

/**
 * Every waitlist signup as a CSV (?audience= to match the page's filter).
 * Reads with the admin's own session, so RLS decides what comes back. The
 * export is written to the audit log first: if that fails, no file.
 */
export async function GET(request: Request) {
  const admin = await requireAdmin();
  if (!admin) return new Response("Not found", { status: 404 });
  const { supabase } = admin;

  const raw = new URL(request.url).searchParams.get("audience");
  const audience = WAITLIST_AUDIENCES.find((a): a is WaitlistAudience => a === raw) ?? null;

  const rows: string[][] = [];
  for (let from = 0; ; from += BATCH) {
    // Oldest first, so a signup arriving mid-export can't shift the batches.
    let query = supabase
      .from("waitlist_signups")
      .select(
        "full_name, email, whatsapp, audience, country, source, company, city_state, experience, ports_served, license_number, created_at",
      )
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + BATCH - 1);
    if (audience) query = query.eq("audience", audience);
    const { data, error } = await query;
    if (error) {
      console.error("waitlist export failed:", error);
      return new Response("Couldn't export the waitlist. Please try again.", { status: 500 });
    }
    for (const r of data) {
      rows.push([
        new Date(r.created_at).toISOString().slice(0, 19).replace("T", " "),
        r.full_name ?? "", r.email ?? "", r.whatsapp ?? "", r.audience, r.country, r.source,
        r.company ?? "", r.city_state ?? "", r.experience ?? "",
        r.ports_served?.join("; ") ?? "", r.license_number ?? "",
      ]);
    }
    if (data.length < BATCH) break;
  }

  const auditError = await logAdminAction(
    supabase,
    "waitlist.export",
    { table: "waitlist_signups", id: null },
    { rows: rows.length, audience: audience ?? "all" },
  );
  if (auditError) {
    return new Response("Not exported: the audit entry couldn't be saved. Please try again.", { status: 500 });
  }

  const date = new Date().toISOString().slice(0, 10);
  return new Response(toCsv(HEADER, rows.reverse()), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="shipmova-waitlist-${audience ? `${audience}-` : ""}${date}.csv"`,
      "Cache-Control": "private, no-store",
    },
  });
}
