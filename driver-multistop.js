/* MG Express Driver — multi-stop deliveries.
 *
 * Loaded before the main driver.html script. Functions here read the page's
 * globals (client, jobs, driver, helpers) at call time only.
 *
 * Data contract (production migration mg_multistop_delivery_stops_revision_2):
 *   - Reads:  client.from("delivery_stops").select("*") filtered by quote_id, ordered by sequence.
 *             RLS limits rows to the signed-in, active, assigned driver.
 *   - Writes: client.rpc("driver_update_delivery_stop", {p_stop_id, p_status, p_recipient_name, p_note})
 *             only. This portal sends just "completed" (recipient required) and
 *             "failed" (note required). It never sends en_route/arrived.
 *   - A job with no drop rows is a single-stop job and keeps the original workflow.
 *   - The job is finished with the existing driver_portal_update_job "delivered"
 *     action only once every drop is completed or dispatch-resolved (the
 *     database guard enforces the same rule).
 *
 * Per-stop photos (known limitation): photos are uploaded to the existing private
 * delivery-photos bucket using the existing path policy
 * (<driverId>/<jobId>/delivery-<13-digit timestamp>.jpg). There is no stop photo
 * reference column yet, so a stop photo is NOT linked to its stop in the database
 * and the legacy job delivery_photo_url is never overwritten by stop photos.
 * Dispatch can only match a stop photo to a stop by job folder and timestamp
 * until a coordinated stop photo reference migration is reviewed.
 */
(function () {
  "use strict";

  const TERMINAL = ["completed", "failed", "skipped"];
  const READ_CHUNK = 30; // 30 jobs × max 26 stops stays below the default 1000-row API cap.
  const PHOTO_KEY = "mg_ms_stop_photo_";

  class StopStateError extends Error {}

  const state = {
    inflight: new Set(),     // stop ids with a write in progress
    finalizing: new Set(),   // job ids with a finalization in progress
    selectedStops: new Map(), // job ID -> selected stop ID; never rewrites dispatch sequence
    drafts: {},              // stopId -> { name, note }
    problemOpen: {},         // stopId -> true when the problem form is shown
    photos: {},              // stopId -> { path, previewUrl }
    photoTarget: null,       // { jobId, stopId, button }
    uploading: new Set()     // stop ids with a photo upload in progress
  };
  window.mgMultiStopState = state;

  function esc(value) { return window.escapeHtml ? escapeHtml(value) : String(value ?? ""); }

  function isActiveJobRow(job) {
    const status = normalizeJobStatus(job);
    const acceptance = String(job?.driver_acceptance_status || "").toLowerCase();
    return !["delivered", "cancelled"].includes(status) && acceptance !== "rejected";
  }

  function msDrops(job) {
    if (!Array.isArray(job?._stops)) return [];
    return job._stops
      .filter(stop => String(stop?.stop_type || "").toLowerCase() === "drop")
      .sort((a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0));
  }

  function isMultiStopJob(job) { return msDrops(job).length > 0; }
  function msStopsError(job) { return job && job._stopsError ? String(job._stopsError) : ""; }
  function stopResolved(stop) { return stop.status === "completed" || Boolean(stop.dispatch_resolved_at); }
  function stopOpen(stop) { return !TERMINAL.includes(stop.status) && !stop.dispatch_resolved_at; }
  function stopAwaitingDispatch(stop) { return !stopOpen(stop) && !stopResolved(stop); }

  function fixedRoute(job) {
    return job?._stops?.find(stop=>stop.stop_type==="pickup")?.route_mode==="fixed";
  }
  function msProgress(job) {
    const drops = msDrops(job);
    const completed = drops.filter(s => s.status === "completed").length;
    const resolvedByDispatch = drops.filter(s => s.status !== "completed" && s.dispatch_resolved_at).length;
    const awaiting = drops.filter(stopAwaitingDispatch).length;
    const suggested = drops.find(stopOpen) || null;
    const chosen = !fixedRoute(job) && drops.find(stop=>stop.id===state.selectedStops.get(job.id)&&stopOpen(stop));
    const next = chosen || suggested;
    if (!chosen) state.selectedStops.delete(job.id);
    return {
      drops,
      total: drops.length,
      completed,
      resolvedByDispatch,
      awaiting,
      done: completed + resolvedByDispatch,
      next,
      nextIndex: next ? drops.indexOf(next) : -1,
      allResolved: drops.length > 0 && drops.every(stopResolved)
    };
  }

  function progressText(p) {
    return p.completed + " of " + p.total + " stop" + (p.total === 1 ? "" : "s") + " completed";
  }

  /* ---------- Reads ---------- */

  function friendlyReadError(error) {
    const message = String(error?.message || error || "");
    if (/permission|not allowed|42501|jwt/i.test(message)) return "You don't have access to this job's stop list. Contact dispatch.";
    if (/fetch|network|load failed/i.test(message)) return "Couldn't load the stop list. Check your connection and refresh.";
    return "Couldn't load the stop list. Refresh to try again.";
  }

  async function msLoadStopsForJobs(rows) {
    const list = Array.isArray(rows) ? rows : [];
    const active = list.filter(job => job?.id && isActiveJobRow(job));
    list.forEach(job => { delete job._stops; delete job._stopsError; });
    if (!active.length) return;

    const byJob = new Map(active.map(job => [job.id, []]));
    try {
      const ids = active.map(job => job.id);
      for (let i = 0; i < ids.length; i += READ_CHUNK) {
        const chunk = ids.slice(i, i + READ_CHUNK);
        const result = await client
          .from("delivery_stops")
          .select("*")
          .in("quote_id", chunk)
          .order("quote_id")
          .order("sequence");
        if (result.error) throw result.error;
        if (!Array.isArray(result.data)) throw new Error("Stop list response was not a list.");
        result.data.forEach(row => { byJob.get(row.quote_id)?.push(row); });
      }
      active.forEach(job => { job._stops = byJob.get(job.id) || []; });
    } catch (error) {
      console.error("Delivery stops could not be loaded", error);
      const message = friendlyReadError(error);
      // A failed read is an error, never a silent single-stop fallback.
      active.forEach(job => { job._stops = null; job._stopsError = message; });
    }
  }

  async function msFetchJobStops(jobId) {
    const result = await client
      .from("delivery_stops")
      .select("*")
      .eq("quote_id", jobId)
      .order("sequence");
    if (result.error || !Array.isArray(result.data)) {
      const error = new Error(friendlyReadError(result.error || "invalid response"));
      error.mgReadError = true;
      throw error;
    }
    return result.data;
  }

  /* ---------- Formatting ---------- */

  function formatDeliverBy(value) {
    const match = String(value || "").match(/^(\d{1,2}):(\d{2})/);
    if (!match) return "";
    let hour = Number(match[1]);
    const suffix = hour >= 12 ? "PM" : "AM";
    hour = hour % 12 || 12;
    return hour + ":" + match[2] + " " + suffix;
  }

  function stopAddress(stop) {
    const street = [stop.address, stop.suite_floor].filter(v => String(v || "").trim()).join(", ");
    const cityLine = [stop.city, [stop.state, stop.zip].filter(Boolean).join(" ")].filter(v => String(v || "").trim()).join(", ");
    return { street, cityLine, full: [stop.address, stop.city, stop.state, stop.zip].filter(v => String(v || "").trim()).join(", ") };
  }

  function stopChip(stop, isNext) {
    if (stop.status === "completed") return '<span class="ms-chip ms-chip-done">Completed</span>';
    if (stop.dispatch_resolved_at) return '<span class="ms-chip ms-chip-resolved">Resolved by dispatch</span>';
    if (stop.status === "failed") return '<span class="ms-chip ms-chip-problem">Problem · dispatch review</span>';
    if (stop.status === "skipped") return '<span class="ms-chip ms-chip-problem">Skipped · dispatch review</span>';
    return isNext ? '<span class="ms-chip ms-chip-next">Next</span>' : '<span class="ms-chip">Pending</span>';
  }

  function progressBlock(p) {
    const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
    const extras = [];
    if (p.resolvedByDispatch) extras.push(p.resolvedByDispatch + " resolved by dispatch");
    if (p.awaiting) extras.push(p.awaiting + " awaiting dispatch");
    return `
      <div class="ms-progress" role="group" aria-label="Stop progress">
        <div class="ms-progress-text"><strong>${esc(progressText(p))}</strong>${extras.length ? '<span>' + esc(extras.join(" · ")) + "</span>" : ""}</div>
        <div class="ms-progress-bar" role="progressbar" aria-valuemin="0" aria-valuemax="${p.total}" aria-valuenow="${p.done}"><span style="width:${pct}%"></span></div>
      </div>
    `;
  }

  /* ---------- Rendering ---------- */

  function msCardBadge(job) {
    if (msStopsError(job)) return '<div class="ms-card-badge ms-card-badge-error">Stops unavailable</div>';
    if (!isMultiStopJob(job)) return "";
    const p = msProgress(job);
    return '<div class="ms-card-badge">' + esc(p.completed + "/" + p.total + " stops") + "</div>";
  }

  function msCardDeliverySummary(job) {
    if (!isMultiStopJob(job)) return "";
    const p = msProgress(job);
    const target = p.next || p.drops[p.drops.length - 1];
    const city = String(target?.city || "").trim();
    return p.total + " stops" + (p.next && city ? " · next " + city : "");
  }

  function msRenderRouteSection(job) {
    const error = msStopsError(job);
    if (error) {
      return `
        <div class="stop-card ms-error-card" role="alert">
          <div class="stop-heading">Delivery stops</div>
          <div class="stop-meta"><div class="stop-line">${esc(error)}</div></div>
          <div class="stop-actions"><button class="action directions" type="button" onclick="msRetryLoad(this)">Retry</button></div>
        </div>
      `;
    }
    const p = msProgress(job);
    return `
      <div class="ms-drops">
        <div class="ms-drops-head"><strong>Drops (${p.total})</strong><span class="ms-route-mode">${fixedRoute(job)?"Fixed route":"Flexible route"}</span></div>
        ${!fixedRoute(job)&&canWorkDrops(job)&&p.next?'<div class="ms-select-hint">Choose any remaining delivery stop.</div>':""}
        ${progressBlock(p)}
        <ol class="ms-drop-list">
          ${p.drops.map((stop, index) => {
            const addr = stopAddress(stop);
            const isNext = p.next && p.next.id === stop.id;
            const title = String(stop.business_name || "").trim() || addr.street || "Stop " + (index + 1);
            const deliverBy = formatDeliverBy(stop.deliver_by);
            const detail = [];
            if (stop.status === "completed" && stop.recipient_name) detail.push("Received by " + stop.recipient_name);
            if (stop.dispatch_resolved_at && stop.dispatch_resolution_note) detail.push("Dispatch: " + stop.dispatch_resolution_note);
            else if (stop.status === "failed" && stop.status_note) detail.push("Note: " + stop.status_note);
            return `
              <li class="ms-drop ms-drop-${esc(stop.status || "pending")}${isNext ? " ms-drop-current" : ""}">
                <span class="ms-drop-num" aria-label="Stop ${index + 1}">${index + 1}</span>
                <div class="ms-drop-body">
                  <strong>${esc(title)}</strong>
                  ${title !== addr.street && addr.street ? '<span>' + esc(addr.street) + "</span>" : ""}
                  ${addr.cityLine ? '<span>' + esc(addr.cityLine) + "</span>" : ""}
                  ${deliverBy ? '<span class="ms-drop-meta">Deliver by ' + esc(deliverBy) + "</span>" : ""}
                  ${stop.contact_name ? '<span class="ms-drop-meta">Contact: ' + esc(stop.contact_name) + '</span>' : ""}
                  ${stop.contact_phone ? '<span class="ms-drop-meta">Phone: ' + esc(stop.contact_phone) + '</span>' : ""}
                  ${stop.instructions ? '<span class="ms-drop-meta">Instructions: ' + esc(stop.instructions) + '</span>' : ""}
                  ${detail.map(line => '<span class="ms-drop-meta">' + esc(line) + "</span>").join("")}
                </div>
                ${!fixedRoute(job)&&canWorkDrops(job)&&stopOpen(stop)?`<button type="button" class="ms-select-stop" aria-pressed="${Boolean(isNext)}" onclick="msChooseStop('${esc(job.id)}','${esc(stop.id)}')">${isNext?"Selected":"Select"}</button>`:stopChip(stop, isNext)}
              </li>
            `;
          }).join("")}
        </ol>
      </div>
    `;
  }

  function photoControls(job, stop) {
    const photo = state.photos[stop.id] || readStoredPhoto(stop.id);
    if (state.uploading.has(stop.id)) {
      return '<div class="photo-added ms-photo-status">Uploading photo…</div>';
    }
    if (!photo) {
      return `<div class="mg-photo-source"><button class="action photo-button" type="button" onclick="msOpenStopPhoto('${job.id}','${stop.id}',this,'camera')">📷 Take Photo</button><button class="action photo-button" type="button" onclick="msOpenStopPhoto('${job.id}','${stop.id}',this,'gallery')">Choose Photo</button></div>`;
    }
    return `
      <div class="photo-added ms-photo-status">✓ Photo added</div>
      <div class="photo-actions">
        <button class="action directions" type="button" onclick="msViewStopPhoto('${stop.id}')">View Photo</button>
        <button class="action photo-button" type="button" onclick="msOpenStopPhoto('${job.id}','${stop.id}',this,'camera')">Retake Photo</button>
        <button class="action photo-button" type="button" onclick="msOpenStopPhoto('${job.id}','${stop.id}',this,'gallery')">Choose Photo</button>
      </div>
    `;
  }

  function msRenderStopWorkflow(job) {
    const error = msStopsError(job);
    if (error) {
      return `
        <div class="message error ms-inline-message">${esc(error)} Delivery can't be completed until the stop list loads.</div>
        <div class="workflow-grid"><button class="action primary" type="button" onclick="msRetryLoad(this)">Retry Loading Stops</button></div>
      `;
    }

    const p = msProgress(job);
    const finalizeError = job._finalizeError ? `<div class="message error ms-inline-message">${esc(job._finalizeError)}</div>` : "";

    if (p.next) {
      const stop = p.next;
      const addr = stopAddress(stop);
      const draft = state.drafts[stop.id] || {};
      const deliverBy = formatDeliverBy(stop.deliver_by);
      const hasContact = [stop.contact_name, stop.contact_phone, stop.instructions].some(v => String(v || "").trim());
      const busy = state.inflight.has(stop.id);
      const problemOpen = Boolean(state.problemOpen[stop.id]);
      return `
        ${progressBlock(p)}
        <div class="ms-current-stop" data-stop-id="${esc(stop.id)}">
          <div class="ms-current-kicker">Stop ${p.nextIndex + 1} of ${p.total}${deliverBy ? " · Deliver by " + esc(deliverBy) : ""}</div>
          ${stop.business_name ? '<div class="ms-current-name">' + esc(stop.business_name) + "</div>" : ""}
          ${addr.street ? '<div class="ms-current-line">' + esc(addr.street) + "</div>" : ""}
          ${addr.cityLine ? '<div class="ms-current-line">' + esc(addr.cityLine) + "</div>" : ""}
          <button class="action directions ms-navigate" type="button" onclick="msNavigateStop('${job.id}','${stop.id}')"${addr.full ? "" : " disabled"}>Navigate</button>
          ${hasContact ? `
            <details class="ms-contact">
              <summary>Contact &amp; instructions</summary>
              ${stop.contact_name ? '<div><span class="modal-label">Contact</span> ' + esc(stop.contact_name) + "</div>" : ""}
              ${stop.contact_phone ? `<div><span class="modal-label">Phone</span> <a href="tel:${esc(String(stop.contact_phone).replace(/[^\d+]/g, ""))}">${esc(stop.contact_phone)}</a></div>` : ""}
              ${stop.instructions ? '<div class="ms-instructions"><span class="modal-label">Instructions</span> ' + esc(stop.instructions) + "</div>" : ""}
            </details>
          ` : ""}
        </div>

        <div class="pod-field">
          <label>
            Received By (Required)
            <input id="msRecipient-${esc(stop.id)}" type="text" placeholder="Name of person who received it"
              maxlength="160" autocomplete="off" required
              value="${esc(draft.name || "")}"
              oninput="msSaveDraft('${stop.id}','name',this.value)">
          </label>
        </div>

        <div class="workflow-grid">
          <button class="action primary" type="button" onclick="msCompleteStop('${job.id}','${stop.id}',this)"${busy ? " disabled" : ""}>${busy ? "Saving…" : "Complete Stop"}</button>
          ${photoControls(job, stop)}
          ${problemOpen ? "" : `<button class="action directions ms-problem-button" type="button" onclick="msToggleProblem('${job.id}','${stop.id}',true)"${busy ? " disabled" : ""}>Report Problem</button>`}
        </div>

        ${problemOpen ? `
          <div class="ms-problem">
            <label>
              What went wrong? (Required)
              <textarea id="msNote-${esc(stop.id)}" rows="3" maxlength="500" required
                placeholder="e.g. Business closed, nobody available to sign"
                oninput="msSaveDraft('${stop.id}','note',this.value)">${esc(draft.note || "")}</textarea>
            </label>
            <div class="modal-note">Dispatch reviews reported stops. You can't change a reported stop afterwards.</div>
            <div class="workflow-grid ms-problem-actions">
              <button class="action primary ms-problem-submit" type="button" onclick="msReportProblem('${job.id}','${stop.id}',this)"${busy ? " disabled" : ""}>Submit Problem</button>
              <button class="action directions" type="button" onclick="msToggleProblem('${job.id}','${stop.id}',false)"${busy ? " disabled" : ""}>Cancel</button>
            </div>
          </div>
        ` : ""}
        <div class="modal-note">Photo is optional. Stop photos are saved to this job's private photo folder.</div>
        ${finalizeError}
      `;
    }

    if (!p.allResolved) {
      return `
        ${progressBlock(p)}
        <div class="message info ms-inline-message">${p.awaiting} stop${p.awaiting === 1 ? "" : "s"} need${p.awaiting === 1 ? "s" : ""} dispatch review before this job can be finished. Your notes have been sent with the stop.</div>
        <div class="workflow-grid"><button class="action directions" type="button" onclick="msRetryLoad(this)">Refresh Status</button></div>
        ${finalizeError}
      `;
    }

    const finishing = state.finalizing.has(job.id);
    return `
      ${progressBlock(p)}
      <div class="message info ms-inline-message">All stops are done. ${job._finalizeError ? "Tap Finish Job to try again." : "Finish the job to close it out."}</div>
      ${finalizeError}
      <div class="workflow-grid"><button class="action primary" type="button" onclick="msFinalizeJob('${job.id}',this)"${finishing ? " disabled" : ""}>${finishing ? "Finishing…" : "Finish Job"}</button></div>
    `;
  }

  /* ---------- Helpers for actions ---------- */

  function findJob(jobId) { return (typeof jobs !== "undefined" ? jobs : []).find(job => job.id === jobId) || null; }
  function findStop(job, stopId) { return Array.isArray(job?._stops) ? job._stops.find(stop => stop.id === stopId) || null : null; }
  function msChooseStop(jobId,stopId) {
    if(modalBusy || state.finalizing.has(jobId) || state.uploading.size || state.inflight.size) return;
    const job=findJob(jobId),stop=findStop(job,stopId);
    if(!job || !stop || stop.stop_type!=="drop" || !canWorkDrops(job) || fixedRoute(job) || !stopOpen(stop))return;
    state.selectedStops.set(jobId,stopId);
    rerender(jobId);
    document.querySelector(".ms-current-stop")?.scrollIntoView({block:"nearest"});
  }

  function rerender(jobId) {
    try { renderJobs(); } catch (error) { console.error(error); }
    if (selectedJobId === jobId && !jobModal.hidden) {
      const job = findJob(jobId);
      if (job && !isProcessServeJob(job)) renderJobDetailsModal(job);
    }
  }

  function friendlyWriteError(error, fallback) {
    const message = String(error?.message || error || "");
    if (/recipient name is required/i.test(message)) return "Enter the name of the person who received this stop.";
    if (/note is required/i.test(message)) return "Describe the problem before reporting it.";
    if (/cannot change a/i.test(message)) return "This stop was already updated. The stop list has been refreshed.";
    if (/job is closed/i.test(message)) return "This job is already closed. Contact dispatch if something is wrong.";
    if (/not assigned to you|not authorized|permission|42501/i.test(message)) return "This stop isn't assigned to you. Contact dispatch.";
    if (/pickup progress/i.test(message)) return "Pickup is recorded with Complete Pickup.";
    if (/MULTI_STOP_INCOMPLETE/i.test(message)) return "Some stops still need to be completed or resolved by dispatch.";
    if (/fetch|network|load failed|timeout/i.test(message)) return "Couldn't reach the server. Nothing was lost. Tap again to retry; it won't be recorded twice.";
    return fallback + (message ? " (" + message + ")" : "");
  }

  function canWorkDrops(job) {
    return ["picked_up", "driving_to_delivery", "arrived_at_delivery"].includes(workflowState(job));
  }

  async function updateStop(stopId, status, recipient, note) {
    return client.rpc("driver_update_delivery_stop", {
      p_stop_id: stopId,
      p_status: status,
      p_recipient_name: recipient,
      p_note: note
    });
  }

  function applyStopResult(job, stopId, row) {
    const stop = findStop(job, stopId);
    if (stop && row && typeof row === "object" && !Array.isArray(row)) Object.assign(stop, row);
    else if (stop && Array.isArray(row) && row[0]) Object.assign(stop, row[0]);
  }

  /* ---------- Actions ---------- */

  async function msCompleteStop(jobId, stopId, button) {
    if (state.inflight.has(stopId) || state.finalizing.has(jobId)) return;
    if (modalBusy) { showToast("Another update is in progress. Try again in a moment.", "info"); return; }
    const job = findJob(jobId);
    const stop = findStop(job, stopId);
    if (!job || !stop) { showJobMessage(jobId, "This stop could not be found. Refresh and try again.", "error"); return; }
    if (!canWorkDrops(job)) { showJobMessage(jobId, "Complete pickup before completing stops.", "error"); return; }
    if (state.uploading.has(stopId)) { showJobMessage(jobId, "Wait for the photo upload to finish.", "info"); return; }
    if (!stopOpen(stop)) { rerender(jobId); return; }

    const input = document.getElementById("msRecipient-" + stopId);
    const name = String(input?.value ?? state.drafts[stopId]?.name ?? "").trim();
    if (!name) {
      showJobMessage(jobId, "Enter the name of the person who received this stop.", "error");
      if (input) { input.focus(); if (input.reportValidity) input.reportValidity(); }
      return;
    }

    state.inflight.add(stopId);
    setModalBusy(true);
    if (button) { button.disabled = true; button.textContent = "Saving…"; }
    showJobMessage(jobId, "Completing stop…", "info");
    let completed = false;
    let feedback = null;
    try {
      const result = await updateStop(stopId, "completed", name, null);
      if (result.error) throw result.error;
      applyStopResult(job, stopId, result.data);
      if (stop.status !== "completed") stop.status = "completed";
      if (!stop.recipient_name) stop.recipient_name = name;
      delete state.drafts[stopId];
      delete state.problemOpen[stopId];
      completed = true;
      showToast("Stop completed", "success");
    } catch (error) {
      if (/cannot change a/i.test(String(error?.message || ""))) await refreshJobStops(jobId);
      feedback = friendlyWriteError(error, "Stop could not be completed.");
    } finally {
      state.inflight.delete(stopId);
      setModalBusy(false);
    }

    rerender(jobId);
    if (feedback) showJobMessage(jobId, feedback, "error");
    else if (completed && msProgress(job).allResolved) await msFinalizeJob(jobId, null, { auto: true });
    else if (completed) showJobMessage(jobId, "Stop completed. Next stop is ready.", "info");
  }

  async function msReportProblem(jobId, stopId, button) {
    if (state.inflight.has(stopId) || state.finalizing.has(jobId)) return;
    if (modalBusy) { showToast("Another update is in progress. Try again in a moment.", "info"); return; }
    const job = findJob(jobId);
    const stop = findStop(job, stopId);
    if (!job || !stop) { showJobMessage(jobId, "This stop could not be found. Refresh and try again.", "error"); return; }
    if (!canWorkDrops(job)) { showJobMessage(jobId, "Complete pickup before reporting a stop problem.", "error"); return; }
    if (!stopOpen(stop)) { rerender(jobId); return; }

    const input = document.getElementById("msNote-" + stopId);
    const note = String(input?.value ?? state.drafts[stopId]?.note ?? "").trim();
    if (!note) {
      showJobMessage(jobId, "Describe the problem before reporting it.", "error");
      if (input) { input.focus(); if (input.reportValidity) input.reportValidity(); }
      return;
    }
    if (typeof window.confirm === "function" && !window.confirm("Report a problem for this stop? Dispatch will review it and you can't change it afterwards.")) return;

    state.inflight.add(stopId);
    setModalBusy(true);
    if (button) { button.disabled = true; button.textContent = "Submitting…"; }
    showJobMessage(jobId, "Reporting problem…", "info");
    let reported = false;
    let feedback = null;
    try {
      const result = await updateStop(stopId, "failed", null, note);
      if (result.error) throw result.error;
      applyStopResult(job, stopId, result.data);
      if (stop.status !== "failed") stop.status = "failed";
      if (!stop.status_note) stop.status_note = note;
      delete state.drafts[stopId];
      delete state.problemOpen[stopId];
      reported = true;
      showToast("Problem reported to dispatch", "success");
    } catch (error) {
      if (/cannot change a/i.test(String(error?.message || ""))) await refreshJobStops(jobId);
      feedback = friendlyWriteError(error, "Problem could not be reported.");
    } finally {
      state.inflight.delete(stopId);
      setModalBusy(false);
    }
    rerender(jobId);
    if (feedback) showJobMessage(jobId, feedback, "error");
    else if (reported) showJobMessage(jobId, "Problem reported. Continue with the next stop.", "info");
  }

  async function msFinalizeJob(jobId, button, options = {}) {
    if (state.finalizing.has(jobId)) return false;
    if (modalBusy && !options.auto) { showToast("Another update is in progress. Try again in a moment.", "info"); return false; }
    const job = findJob(jobId);
    if (!job) { showJobMessage(jobId, "Selected job could not be found.", "error"); return false; }

    state.finalizing.add(jobId);
    setModalBusy(true);
    if (button) { button.disabled = true; button.textContent = "Finishing…"; }
    showJobMessage(jobId, "Finishing job…", "info");
    try {
      // Re-read the stops so the job is only finalized against confirmed server state.
      const fresh = await msFetchJobStops(jobId);
      job._stops = fresh;
      delete job._stopsError;
      const p = msProgress(job);
      if (!p.total) throw new StopStateError("The stop list for this job changed. Contact dispatch before finishing.");
      if (!p.allResolved) {
        const open = p.total - p.done;
        throw new StopStateError(open + " stop" + (open === 1 ? " is" : "s are") + " not completed or resolved by dispatch yet.");
      }
      if (workflowState(job) === "delivered") {
        delete job._finalizeError;
      } else {
        const changes = { status: "delivered", completed_at: new Date().toISOString() };
        if (usesDriverWorkflowStatus(job)) changes.driver_workflow_status = workflowStatusForDatabase("delivered");
        const result = await updateDriverJobRecord(jobId, changes);
        if (result.error) throw result.error;
        delete job._finalizeError;
      }
      await loadJobs();
      closeJobDetails(true);
      showToast("All stops done. Job delivered.", "success");
      return true;
    } catch (error) {
      if (error instanceof StopStateError) job._finalizeError = error.message;
      else if (error?.mgReadError) job._finalizeError = error.message + " Your completed stops are saved.";
      else job._finalizeError = "Your stops are saved, but the job couldn't be finished. " +
        friendlyWriteError(error, "Tap Finish Job to retry.");
      console.error("Multi-stop finalization failed", error);
      return false;
    } finally {
      state.finalizing.delete(jobId);
      setModalBusy(false);
      if (findJob(jobId)) {
        rerender(jobId);
        if (job._finalizeError) showJobMessage(jobId, job._finalizeError, "error");
      }
    }
  }

  async function refreshJobStops(jobId) {
    const job = findJob(jobId);
    if (!job) return;
    try { job._stops = await msFetchJobStops(jobId); delete job._stopsError; }
    catch (error) { job._stops = null; job._stopsError = String(error?.message || error); }
  }

  async function msRetryLoad(button) {
    if (modalBusy) return;
    if (button) button.disabled = true;
    try { await loadJobs(); } finally { if (button) button.disabled = false; }
  }

  function msToggleProblem(jobId, stopId, open) {
    if (state.inflight.has(stopId)) return;
    if (open) state.problemOpen[stopId] = true; else delete state.problemOpen[stopId];
    rerender(jobId);
    if (open) document.getElementById("msNote-" + stopId)?.focus();
  }

  function msSaveDraft(stopId, field, value) {
    state.drafts[stopId] = Object.assign({}, state.drafts[stopId], { [field]: value });
  }

  function msNavigateStop(jobId, stopId) {
    const stop = findStop(findJob(jobId), stopId);
    if (stop) openGoogleMapsDirections(stopAddress(stop).full);
  }

  /* ---------- Stop photos (storage only; see limitation at top) ---------- */

  function readStoredPhoto(stopId) {
    try {
      const path = sessionStorage.getItem(PHOTO_KEY + stopId);
      if (path) { state.photos[stopId] = { path, previewUrl: "" }; return state.photos[stopId]; }
    } catch (_) {}
    return null;
  }

  function msOpenStopPhoto(jobId, stopId, button, source = "camera") {
    if (modalBusy || state.uploading.has(stopId)) return;
    const input = document.getElementById("msPhotoFile-" + jobId);
    if (!input) { showJobMessage(jobId, "Photo picker unavailable. Reopen this job and try again.", "error"); return; }
    state.photoTarget = { jobId, stopId, button: button || null };
    if (source === "gallery") input.removeAttribute("capture");
    else input.setAttribute("capture", "environment");
    input.value = "";
    input.click();
  }

  async function msUploadStopPhoto(jobId, input) {
    const target = state.photoTarget;
    state.photoTarget = null;
    const file = input.files?.[0];
    input.value = "";
    if (!file || !target || target.jobId !== jobId) return;
    const job = findJob(jobId);
    const stop = findStop(job, target.stopId);
    if (!job || !stop || !stopOpen(stop)) { showJobMessage(jobId, "This stop is no longer open.", "error"); return; }
    if (file.type && !file.type.startsWith("image/")) { showJobMessage(jobId, "Please choose an image.", "error"); return; }
    const driverId = job.assigned_driver_id;
    if (!driverId) { showJobMessage(jobId, "Photo could not be saved for this job. Contact dispatch.", "error"); return; }

    state.uploading.add(stop.id);
    setModalBusy(true);
    rerender(jobId);
    showJobMessage(jobId, "Uploading photo…", "info");
    try {
      const jpeg = await prepareProofJpeg(file);
      // Existing private path policy: <driverId>/<jobId>/delivery-<13-digit timestamp>.jpg
      const path = driverId + "/" + jobId + "/delivery-" + Date.now() + ".jpg";
      const upload = await client.storage.from("delivery-photos").upload(path, jpeg, {
        cacheControl: "3600",
        upsert: false,
        contentType: "image/jpeg"
      });
      if (upload.error) throw new Error("Photo upload failed: " + upload.error.message);
      const previous = state.photos[stop.id];
      if (previous?.previewUrl) { try { URL.revokeObjectURL(previous.previewUrl); } catch (_) {} }
      let previewUrl = "";
      try { previewUrl = URL.createObjectURL(jpeg); } catch (_) {}
      state.photos[stop.id] = { path, previewUrl };
      try { sessionStorage.setItem(PHOTO_KEY + stop.id, path); } catch (_) {}
      showToast("Stop photo saved", "success");
      state.uploading.delete(stop.id);
      setModalBusy(false);
      rerender(jobId);
      showJobMessage(jobId, "Photo saved. Enter the recipient name and tap Complete Stop.", "info");
    } catch (error) {
      state.uploading.delete(stop.id);
      setModalBusy(false);
      rerender(jobId);
      showJobMessage(jobId, (error?.message || "Photo upload failed.") + " The stop was not changed. Tap Add Photo to retry.", "error");
    }
  }

  async function msViewStopPhoto(stopId) {
    const photo = state.photos[stopId] || readStoredPhoto(stopId);
    if (!photo) return;
    if (photo.previewUrl) { window.open(photo.previewUrl, "_blank"); return; }
    const url = await signedDeliveryPhotoUrl(photo.path);
    if (url) window.open(url, "_blank");
    else showToast("Photo preview unavailable right now.", "error");
  }

  function msPhotoInput(job) {
    return `<input id="msPhotoFile-${esc(job.id)}" type="file" accept="image/*" capture="environment" hidden onchange="msUploadStopPhoto('${job.id}',this)">`;
  }

  Object.assign(window, {
    msDrops, isMultiStopJob, msStopsError, msProgress, msLoadStopsForJobs, msFetchJobStops,
    msCardBadge, msCardDeliverySummary, msRenderRouteSection, msRenderStopWorkflow, msPhotoInput,
    msCompleteStop, msReportProblem, msFinalizeJob, msRetryLoad, msToggleProblem, msSaveDraft,
    msChooseStop, msNavigateStop, msOpenStopPhoto, msUploadStopPhoto, msViewStopPhoto, msFormatDeliverBy: formatDeliverBy
  });
})();
