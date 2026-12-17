-- Apply before publishing the signature-enabled driver portal.
begin;
alter table public.quotes add column if not exists delivery_signature_url text,
  add column if not exists delivery_signature_uploaded_at timestamptz;
create policy "Assigned drivers upload delivery signatures" on storage.objects for insert to authenticated
with check (
 bucket_id='delivery-photos' and cardinality(storage.foldername(name))=2
 and storage.filename(name) ~ '^signature-[0-9]{13}[.]jpg$'
 and exists (select 1 from public.driver_portal_jobs() j(job)
 where j.job->>'id'=(storage.foldername(objects.name))[2]
 and j.job->>'assigned_driver_id'=(storage.foldername(objects.name))[1]
 and j.job->>'completed_at' is null)
);
CREATE OR REPLACE FUNCTION public.driver_portal_update_job(p_job_id uuid, p_changes jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  updated_job public.quotes%rowtype;
  invalid_key text;
  v_uid uuid := auth.uid();
  v_acceptance text;
  v_workflow text;
  v_status text;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  if p_job_id is null or p_changes is null or jsonb_typeof(p_changes) <> 'object' or p_changes = '{}'::jsonb then
    raise exception 'Invalid driver job update';
  end if;

  select key into invalid_key
  from jsonb_object_keys(p_changes) as key
  where key not in (
    'status','driver_acceptance_status','driver_accepted_at','driver_rejected_at',
    'driver_workflow_status','en_route_pickup_at','picked_up_at','en_route_delivery_at',
    'pickup_photo_url','pickup_photo_uploaded_at','delivery_photo_url',
    'delivery_photo_uploaded_at','delivery_signature_url','completed_at','pod_recipient_name',
    'delivery_recipient_name','exception_type','exception_notes','exception_reported_at'
  )
  limit 1;

  if invalid_key is not null then
    raise exception 'Driver field is not permitted: %', invalid_key;
  end if;

  if not exists (
    select 1
    from public.profiles p
    join public.drivers d on d.auth_user_id = p.id
    join public.quotes q on q.assigned_driver_id = d.id
    where p.id = v_uid
      and lower(coalesce(p.role, '')) = 'driver'
      and d.active = true
      and q.id = p_job_id
  ) then
    raise exception 'Driver is not authorized for this job';
  end if;

  v_acceptance := nullif(btrim(p_changes->>'driver_acceptance_status'), '');
  if p_changes ? 'driver_acceptance_status' and v_acceptance not in ('pending','accepted','rejected') then
    raise exception 'Invalid driver acceptance status';
  end if;

  v_workflow := nullif(btrim(p_changes->>'driver_workflow_status'), '');
  if p_changes ? 'driver_workflow_status' and v_workflow not in ('assigned','en_route_pickup','picked_up','en_route_delivery','delivered') then
    raise exception 'Invalid driver workflow status';
  end if;

  v_status := nullif(btrim(p_changes->>'status'), '');
  if p_changes ? 'status' and (v_status is null or length(v_status) > 40) then
    raise exception 'Invalid job status';
  end if;

  if length(coalesce(p_changes->>'pod_recipient_name','')) > 200
     or length(coalesce(p_changes->>'delivery_recipient_name','')) > 200
     or length(coalesce(p_changes->>'exception_type','')) > 100
     or length(coalesce(p_changes->>'exception_notes','')) > 2000
     or length(coalesce(p_changes->>'pickup_photo_url','')) > 2000
     or length(coalesce(p_changes->>'delivery_photo_url','')) > 2000 then
    raise exception 'Driver update value is too long';
  end if;

  if p_changes ? 'delivery_signature_url' then
    if coalesce(v_status,'') <> 'delivered' or nullif(btrim(p_changes->>'pod_recipient_name'),'') is null then
      raise exception 'A signature requires delivery completion and recipient name';
    end if;
    if not exists (
      select 1 from public.quotes q join public.drivers d on d.id=q.assigned_driver_id
      join storage.objects o on o.bucket_id='delivery-photos' and o.name=p_changes->>'delivery_signature_url'
      where q.id=p_job_id and d.auth_user_id=v_uid and d.active=true
      and o.name ~ ('^'||d.id::text||'/'||q.id::text||'/signature-[0-9]{13}[.]jpg
  set
    status = case when p_changes ? 'status' then v_status else q.status end,
    driver_acceptance_status = case when p_changes ? 'driver_acceptance_status' then v_acceptance else q.driver_acceptance_status end,
    driver_accepted_at = case
      when v_acceptance = 'accepted' then coalesce(q.driver_accepted_at, now())
      else q.driver_accepted_at
    end,
    driver_rejected_at = case
      when v_acceptance = 'rejected' then coalesce(q.driver_rejected_at, now())
      else q.driver_rejected_at
    end,
    driver_workflow_status = case when p_changes ? 'driver_workflow_status' then v_workflow else q.driver_workflow_status end,
    en_route_pickup_at = case
      when v_workflow = 'en_route_pickup' then coalesce(q.en_route_pickup_at, now())
      else q.en_route_pickup_at
    end,
    picked_up_at = case
      when v_workflow = 'picked_up' then coalesce(q.picked_up_at, now())
      else q.picked_up_at
    end,
    en_route_delivery_at = case
      when v_workflow = 'en_route_delivery' then coalesce(q.en_route_delivery_at, now())
      else q.en_route_delivery_at
    end,
    pickup_photo_url = case when p_changes ? 'pickup_photo_url' then nullif(btrim(p_changes->>'pickup_photo_url'), '') else q.pickup_photo_url end,
    pickup_photo_uploaded_at = case when p_changes ? 'pickup_photo_url' and nullif(btrim(p_changes->>'pickup_photo_url'), '') is not null then coalesce(q.pickup_photo_uploaded_at, now()) else q.pickup_photo_uploaded_at end,
    delivery_photo_url = case when p_changes ? 'delivery_photo_url' then nullif(btrim(p_changes->>'delivery_photo_url'), '') else q.delivery_photo_url end,
    delivery_photo_uploaded_at = case when p_changes ? 'delivery_photo_url' and nullif(btrim(p_changes->>'delivery_photo_url'), '') is not null then coalesce(q.delivery_photo_uploaded_at, now()) else q.delivery_photo_uploaded_at end,
    delivery_signature_url = case when p_changes ? 'delivery_signature_url' then p_changes->>'delivery_signature_url' else q.delivery_signature_url end,
    delivery_signature_uploaded_at = case when p_changes ? 'delivery_signature_url' then now() else q.delivery_signature_uploaded_at end,
    completed_at = case
      when v_workflow = 'delivered' or v_status = 'delivered' then coalesce(q.completed_at, now())
      else q.completed_at
    end,
    pod_recipient_name = case when p_changes ? 'pod_recipient_name' then nullif(btrim(p_changes->>'pod_recipient_name'), '') else q.pod_recipient_name end,
    delivery_recipient_name = case when p_changes ? 'delivery_recipient_name' then nullif(btrim(p_changes->>'delivery_recipient_name'), '') else q.delivery_recipient_name end,
    exception_type = case when p_changes ? 'exception_type' then nullif(btrim(p_changes->>'exception_type'), '') else q.exception_type end,
    exception_notes = case when p_changes ? 'exception_notes' then nullif(btrim(p_changes->>'exception_notes'), '') else q.exception_notes end,
    exception_reported_at = case when (p_changes ? 'exception_type' or p_changes ? 'exception_notes') then coalesce(q.exception_reported_at, now()) else q.exception_reported_at end
  where q.id = p_job_id
    and exists (
      select 1 from public.drivers d
      where d.id = q.assigned_driver_id
        and d.auth_user_id = v_uid
        and d.active = true
    )
  returning q.* into updated_job;

  if updated_job.id is null then
    raise exception 'Driver job update failed';
  end if;

  return jsonb_build_object(
    'id', updated_job.id,
    'status', updated_job.status,
    'driver_acceptance_status', updated_job.driver_acceptance_status,
    'driver_workflow_status', updated_job.driver_workflow_status,
    'pickup_photo_url', updated_job.pickup_photo_url,
    'delivery_photo_url', updated_job.delivery_photo_url,
    'delivery_signature_url', updated_job.delivery_signature_url,
    'completed_at', updated_job.completed_at
  );
end;
$function$
)
      and q.completed_at is null
    ) then raise exception 'Signature is not valid for this delivery'; end if;
  end if;

  update public.quotes q
  set
    status = case when p_changes ? 'status' then v_status else q.status end,
    driver_acceptance_status = case when p_changes ? 'driver_acceptance_status' then v_acceptance else q.driver_acceptance_status end,
    driver_accepted_at = case
      when v_acceptance = 'accepted' then coalesce(q.driver_accepted_at, now())
      else q.driver_accepted_at
    end,
    driver_rejected_at = case
      when v_acceptance = 'rejected' then coalesce(q.driver_rejected_at, now())
      else q.driver_rejected_at
    end,
    driver_workflow_status = case when p_changes ? 'driver_workflow_status' then v_workflow else q.driver_workflow_status end,
    en_route_pickup_at = case
      when v_workflow = 'en_route_pickup' then coalesce(q.en_route_pickup_at, now())
      else q.en_route_pickup_at
    end,
    picked_up_at = case
      when v_workflow = 'picked_up' then coalesce(q.picked_up_at, now())
      else q.picked_up_at
    end,
    en_route_delivery_at = case
      when v_workflow = 'en_route_delivery' then coalesce(q.en_route_delivery_at, now())
      else q.en_route_delivery_at
    end,
    pickup_photo_url = case when p_changes ? 'pickup_photo_url' then nullif(btrim(p_changes->>'pickup_photo_url'), '') else q.pickup_photo_url end,
    pickup_photo_uploaded_at = case when p_changes ? 'pickup_photo_url' and nullif(btrim(p_changes->>'pickup_photo_url'), '') is not null then coalesce(q.pickup_photo_uploaded_at, now()) else q.pickup_photo_uploaded_at end,
    delivery_photo_url = case when p_changes ? 'delivery_photo_url' then nullif(btrim(p_changes->>'delivery_photo_url'), '') else q.delivery_photo_url end,
    delivery_photo_uploaded_at = case when p_changes ? 'delivery_photo_url' and nullif(btrim(p_changes->>'delivery_photo_url'), '') is not null then coalesce(q.delivery_photo_uploaded_at, now()) else q.delivery_photo_uploaded_at end,
    completed_at = case
      when v_workflow = 'delivered' or v_status = 'delivered' then coalesce(q.completed_at, now())
      else q.completed_at
    end,
    pod_recipient_name = case when p_changes ? 'pod_recipient_name' then nullif(btrim(p_changes->>'pod_recipient_name'), '') else q.pod_recipient_name end,
    delivery_recipient_name = case when p_changes ? 'delivery_recipient_name' then nullif(btrim(p_changes->>'delivery_recipient_name'), '') else q.delivery_recipient_name end,
    exception_type = case when p_changes ? 'exception_type' then nullif(btrim(p_changes->>'exception_type'), '') else q.exception_type end,
    exception_notes = case when p_changes ? 'exception_notes' then nullif(btrim(p_changes->>'exception_notes'), '') else q.exception_notes end,
    exception_reported_at = case when (p_changes ? 'exception_type' or p_changes ? 'exception_notes') then coalesce(q.exception_reported_at, now()) else q.exception_reported_at end
  where q.id = p_job_id
    and exists (
      select 1 from public.drivers d
      where d.id = q.assigned_driver_id
        and d.auth_user_id = v_uid
        and d.active = true
    )
  returning q.* into updated_job;

  if updated_job.id is null then
    raise exception 'Driver job update failed';
  end if;

  return jsonb_build_object(
    'id', updated_job.id,
    'status', updated_job.status,
    'driver_acceptance_status', updated_job.driver_acceptance_status,
    'driver_workflow_status', updated_job.driver_workflow_status,
    'pickup_photo_url', updated_job.pickup_photo_url,
    'delivery_photo_url', updated_job.delivery_photo_url,
    'completed_at', updated_job.completed_at
  );
end;
$function$
;
CREATE OR REPLACE FUNCTION public.driver_portal_jobs()
 RETURNS SETOF jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select
    jsonb_build_object(
      'id', q.id,
      'job_number', q.job_number,
      'customer_name', q.customer_name,
      'customer_phone', q.customer_phone,
      'pickup_address', q.pickup_address,
      'pickup_business_name', q.pickup_business_name,
      'pickup_suite_floor', q.pickup_suite_floor,
      'pickup_city', q.pickup_city,
      'pickup_state', q.pickup_state,
      'pickup_zip', q.pickup_zip,
      'delivery_address', q.delivery_address,
      'delivery_business_name', q.delivery_business_name,
      'delivery_suite_floor', q.delivery_suite_floor,
      'delivery_city', q.delivery_city,
      'delivery_state', q.delivery_state,
      'delivery_zip', q.delivery_zip,
      'vehicle_type', q.vehicle_type,
      'delivery_speed', q.delivery_speed,
      'package_type', q.package_type,
      'weight', q.weight,
      'special_instructions', q.special_instructions,
      'status', q.status,
      'created_at', q.created_at,
      'assigned_driver_id', q.assigned_driver_id,
      'driver_pay', q.driver_pay,
      'estimated_delivery_start', q.estimated_delivery_start,
      'estimated_delivery_end', q.estimated_delivery_end
    ) || jsonb_build_object(
      'pickup_photo_url', q.pickup_photo_url,
      'delivery_photo_url', q.delivery_photo_url,
      'delivery_signature_url', q.delivery_signature_url,
      'delivery_signature_uploaded_at', q.delivery_signature_uploaded_at,
      'pickup_photo_uploaded_at', q.pickup_photo_uploaded_at,
      'delivery_photo_uploaded_at', q.delivery_photo_uploaded_at,
      'completed_at', q.completed_at,
      'scheduled_date', q.scheduled_date,
      'estimated_delivery_time', q.estimated_delivery_time,
      'requested_pickup_time', q.requested_pickup_time,
      'priority', q.priority,
      'exception_type', q.exception_type,
      'exception_notes', q.exception_notes,
      'exception_reported_at', q.exception_reported_at,
      'customer_visible_notes', q.customer_visible_notes,
      'delivery_recipient_name', q.delivery_recipient_name,
      'driver_acceptance_status', q.driver_acceptance_status,
      'driver_accepted_at', q.driver_accepted_at,
      'driver_rejected_at', q.driver_rejected_at,
      'driver_workflow_status', q.driver_workflow_status,
      'en_route_pickup_at', q.en_route_pickup_at,
      'picked_up_at', q.picked_up_at,
      'en_route_delivery_at', q.en_route_delivery_at,
      'pod_recipient_name', q.pod_recipient_name,
      'job_category', q.job_category,
      'delivery_type', q.delivery_type,
      'service_level', q.service_level,
      'return_required', q.return_required,
      'return_location_type', q.return_location_type,
      'return_address', q.return_address,
      'return_suite_floor', q.return_suite_floor,
      'return_zip', q.return_zip,
      'return_timing', q.return_timing
    )
  from public.quotes q
  join public.drivers d on d.id = q.assigned_driver_id
  join public.profiles p on p.id = (select auth.uid())
  where (select auth.uid()) is not null
    and d.auth_user_id = (select auth.uid())
    and d.active = true
    and lower(coalesce(p.role, '')) = 'driver'
  order by q.created_at desc;
$function$
;
commit;