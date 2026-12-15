# Multi-stop deliveries in the driver portal

## What drivers see

- **Home (Active Jobs):** multi-stop cards add a small `2/5 stops` chip to the existing badge row. The delivery side
  reads `5 stops · next <city>` and the button says **Continue Stops**. No new rows were added, so about four compact
  jobs still fit on a phone screen. There is still no Route tab.
- **Job details → Route:** the pickup card is unchanged. Below it is the ordered drop list (by `sequence`) with a
  `2 of 5 stops completed` progress bar. Each drop shows its address, deliver-by time and a status chip: Pending, Next,
  Completed (with the recipient's name), Problem · dispatch review, Skipped · dispatch review, or Resolved by dispatch
  (with the dispatch note).
- **Job details → Job Actions** (only after pickup is completed): the current stop is the first drop that is not
  completed, failed, skipped or dispatch-resolved. It shows:
  - the address, a **Navigate** button, and optional contact name, phone and instructions;
  - a required **Received By** name, an optional photo, and **Complete Stop** / **Report Problem** buttons.

  Report Problem asks for a required note and a confirmation.
- There are no Arrived or En Route buttons.
- Acceptance, rejection, Complete Pickup, the pickup photo, pay, sign-in, process serve and return details are all
  unchanged.
- Jobs with no `delivery_stops` drop rows (single-stop jobs) use the original Complete Delivery workflow exactly as before.

## Data contract used (no schema, storage or policy changes)

| Purpose | Call |
|---|---|
| Read stops | `from('delivery_stops').select('*').in('quote_id', <active job ids>).order('quote_id').order('sequence')`, in batches of 30 jobs (≤ 780 rows, under the 1000-row API cap). Single-job re-read: `.eq('quote_id', jobId).order('sequence')`. |
| Complete a drop | `rpc('driver_update_delivery_stop', {p_stop_id, p_status:'completed', p_recipient_name, p_note:null})` |
| Report a problem | `rpc('driver_update_delivery_stop', {p_stop_id, p_status:'failed', p_recipient_name:null, p_note})` |
| Finish the job | existing `rpc('driver_portal_update_job', {p_job_id, p_changes:{status:'delivered', completed_at, driver_workflow_status:'delivered'}})` |

- The portal never sends `en_route` or `arrived`.
- A drop counts as done when `status = 'completed'` or `dispatch_resolved_at` is set. This is the same rule as the
  `quotes_multistop_completion_guard` trigger.
- A failed or skipped drop without dispatch resolution blocks finishing the job. The driver sees "N stops need dispatch
  review" and a Refresh Status button.
- The job is finished only after a fresh re-read of its stops confirms every drop is done.
- Finishing the job does **not** write `pod_recipient_name` or any photo field. The per-stop recipients are in
  `delivery_stops.recipient_name`.

## Failure handling

- **Stop list read fails:** this is treated as an error, not as a single-stop job. The card shows "Stops unavailable".
  The job shows an error and a Retry button, and Complete Delivery is blocked. Pickup and acceptance still work.
- **Stops the portal did not know about:** if legacy Complete Delivery hits the `MULTI_STOP_INCOMPLETE` guard (drops
  added after the page loaded), the portal reloads the stops and switches to the stop workflow.
- **Duplicate taps:** each stop has a lock, and the modal is marked busy while a write runs, so only one request is sent.
  The RPC also treats a repeat of the same status as a harmless retry, so retrying after a lost response is safe.
- **Last stop saved but finishing fails:** the stops stay saved. The driver sees "Your stops are saved, but the job
  couldn't be finished" and a **Finish Job** button. After a reload, the same button appears, because the state comes
  from the server. A retry never repeats stop writes.
- **Stop changed elsewhere** (for example skipped by dispatch): the driver gets a friendly message and the stop list
  refreshes.
- **Permission errors and closed jobs:** these show a plain-language message.

## Known limitation: per-stop photo evidence

- **Where stop photos go:** they upload to the existing private `delivery-photos` bucket with the existing path policy:
  `<driverId>/<jobId>/delivery-<13-digit timestamp>.jpg` (JPEG, `upsert:false`).
- **No link to the stop:** there is **no stop photo reference column**, so a photo is **not linked to its stop in the
  database**.
  - Dispatch can only match a stop photo to a stop by job folder and upload time, compared with
    `delivery_stops.completed_at`.
  - The driver's device remembers the upload for this browser session only, which is what drives the "✓ Photo added"
    state.
- **Legacy photo fields are untouched:** stop photos never write the job's `delivery_photo_url` or
  `delivery_photo_uploaded_at`, so the legacy job photo is not overwritten at each drop. The pickup photo workflow is
  unchanged.
- **BOL preview:** it embeds only the legacy job photo fields, so per-stop photos are **not** in the BOL.
- **What fixing this needs:** per-stop evidence is not fully integrated until a coordinated, reviewed migration adds a
  stop photo reference. That would be, for example, a `photo_path` on `delivery_stops`, set through
  `driver_update_delivery_stop`, plus dispatch and BOL support.

## Integration requirements for dispatch and BOL

1. Dispatch must resolve failed or skipped drops by setting `dispatch_resolved_at` and `dispatch_resolution_note`.
   Until then, the driver cannot finish the job.
2. Dispatch and BOL views must read recipients from `delivery_stops.recipient_name` for multi-stop jobs. The job-level
   `pod_recipient_name` stays empty for them.
3. For stop photos, see the limitation above. A reviewed stop photo reference migration is needed before photos can be
   tied to stops.
