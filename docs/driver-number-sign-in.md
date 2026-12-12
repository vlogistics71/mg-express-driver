# Driver-number sign-in: rollout and dispatch changes

## How it works

- Drivers sign in at drivers.migenteexpress.com with a **Driver Number** (30–99) and their **existing password**.
- The browser posts to `/api/driver-login`, a Netlify Function. It calls
  `public.driver_login_begin` (service role only). That function counts the attempt against persistent
  per-IP and per-account throttles and resolves the number to an approved driver. It then checks the
  password with Supabase Auth's normal password grant. The browser gets back a regular Supabase
  session, so RLS, the driver pages and sign-out behave exactly as before.
- An account counts as approved only if `drivers.active` is true, `profiles.role = 'driver'`,
  `profiles.team_disabled_at` is null, and the auth user is not deleted or banned.
- Every failure returns the same generic message after the same minimum delay. Emails never leave the server.
- Throttling works like this:
  - Account: 5 attempts, then a lock of 30 s, doubling on each repeat, capped at 1 h.
  - IP: 20 attempts, then a lock of 60 s, doubling on each repeat, capped at 1 h.
  - Counters reset after 24 h idle, and a successful sign-in clears the account counter.
  - Keys are stored as SHA-256 hashes only.
- Dispatch sign-in, email addresses, password recovery, internal IDs, deliveries and earnings are untouched.

## Required before going live (in this order)

1. **Apply the migration** `supabase/migrations/20261212220000_driver_number_sign_in.sql` to the
   Supabase project "MG express Portal". It is additive only and safe to re-run. Until it is applied,
   driver sign-in on any deploy that uses this code shows "Sign-in is temporarily unavailable".
2. Make sure the `SUPABASE_SERVICE_ROLE_KEY` Netlify env var is set (already set for production and
   deploy previews). It is used only server-side.
3. **Resolve number 32.** No approved driver is named exactly "Andre Villa", so 32 stays reserved.
   Drivers whose names have a word starting with "Andr" or "Villa" are put on hold and get no automatic number. A
   dispatcher confirms the right account and runs:
   ```sql
   select public.staff_assign_driver_number('<drivers.id>', 32::smallint);
   ```
   For a held driver who is *not* Andre Villa, run `staff_assign_driver_number('<drivers.id>')` to give them the next free number.
4. Tell each driver their number. Dispatch can list the numbers with `select * from public.staff_driver_numbers();`.
5. Publish the drivers site only after steps 1 and 3. Otherwise held drivers cannot sign in.

## Dispatch portal (portal.migenteexpress.com, the mgexportal repo)

The dispatch driver-management screen is not in this repository. Add the following there; the
database functions already exist after the migration and work with the dispatcher's own session.

- **Show numbers:** call `rpc('staff_driver_numbers')`. It returns `driver_id, driver_name,
  driver_active, driver_number, number_state ('assigned'|'reserved'|'held'|'unassigned'),
  reserved_for, assigned_at`. Show the number in the driver list and in the driver detail view.
- **Assign:** call `rpc('staff_assign_driver_number', { p_driver_id, p_driver_number })`. Leave out
  `p_driver_number` to get the next free number. Surface these errors:
  - `DRIVER_ALREADY_NUMBERED`
  - `DRIVER_NUMBER_UNAVAILABLE`
  - `DRIVER_NUMBER_OUT_OF_RANGE`
  - `DRIVER_NUMBERS_EXHAUSTED`: all 70 numbers are used and the range has to be widened
- **Retire:** call `rpc('staff_retire_driver_number', { p_driver_number, p_note })`. A retired number is never reused.
- New active drivers with a linked login get a number automatically, through a database trigger.
- **Authorized password resets:** keep using the existing email recovery flow
  (`auth.resetPasswordForEmail` to the driver's email on file). If dispatch needs to set a password
  directly, do it in a server-side function in mgexportal. That function must verify the caller with
  `is_staff()` and that the target is a driver, then call `auth.admin.updateUserById`. Never ship the
  service key to the browser.
- The dispatch sign-in itself needs no change.

## migenteexpress.com (the mgex repo)

No change is needed unless it links to the driver login with email-specific wording. The URL
(drivers.migenteexpress.com) is unchanged.

## Minimum password length of 4: blocked

Supabase Auth has one minimum password length for the whole project. Dispatch staff and customers
share that project, and Supabase does not allow a minimum below 6. Admin password updates enforce
the same rule. A driver-only minimum of 4 would require lowering security for every account, or
storing and checking driver passwords outside Supabase Auth. Both are ruled out, so the existing
minimum stays in place.

## Operational notes

- All server-side password checks come from Netlify's IP pool. If many drivers sign in at the same
  moment, Supabase Auth's per-IP sign-in rate limit could be reached. The endpoint then returns
  "Too many sign-in attempts". With the current number of drivers this is not a concern. If it
  becomes one, raise the sign-in rate limit under Auth → Rate Limits.
- Anyone who knows a driver's number can lock that account for up to 1 h by guessing passwords.
  This is the trade-off of having a per-account lockout.
- `select public.driver_login_throttle_prune();` (service role) deletes throttle rows idle for 7+ days.
