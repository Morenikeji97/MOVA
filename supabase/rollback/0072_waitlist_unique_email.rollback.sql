-- Rollback for 0072. Safe at any time: no data is touched, and the app still
-- looks up existing emails before inserting.
drop index if exists public.waitlist_signups_email_unique;
