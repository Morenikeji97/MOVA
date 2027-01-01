-- ShipMova — waitlist: one buyer/seller signup per email.
--
-- The waitlist itself (waitlist_signups, public insert-only, admin-only read)
-- has existed since 0039, and its name column (full_name) since 0046. This
-- adds the one rule still missing. Nothing is dropped, changed or deleted.
--
--   * Case-insensitive: the app lower-cases emails, a direct API insert may not.
--   * Buyers and sellers only: inspectors and clearing agents use the same
--     table for partner applications, and a buyer may also be one.
--   * WhatsApp-only signups (no email) are unaffected.
--
-- Safe before or after the matching app build. If two signups already share
-- an email this fails and changes nothing. To check first (read-only):
--   select lower(email), count(*) from public.waitlist_signups
--   where audience in ('buyer', 'seller') and email is not null
--   group by 1 having count(*) > 1;

create unique index waitlist_signups_email_unique
  on public.waitlist_signups (lower(email))
  where audience in ('buyer', 'seller');
