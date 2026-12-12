// Driver-number sign-in for drivers.migenteexpress.com.
//
// The browser sends { driverNumber, password }. This endpoint, server-side only:
//   1. counts the attempt against persistent per-IP and per-account throttles
//      and resolves the number to an approved, enabled driver account
//      (public.driver_login_begin, callable by the service role only);
//   2. checks the password with Supabase Auth's normal password grant, so
//      existing passwords, password policy and auth rules stay in charge;
//   3. returns the resulting Supabase session to the browser, which stores it
//      exactly as before (RLS and the existing driver pages are unchanged).
// The account email never leaves the server and all failures are generic.

// Public values (already shipped in the existing pages). Overridable by env.
const DEFAULT_SUPABASE_URL = "https://dczlucwfjayymlwbzzdi.supabase.co";
const DEFAULT_PUBLISHABLE_KEY = "sb_publishable_kcv_a78ZyUxMo2neKUANdw_XN7eAMpI";

const GENERIC_INVALID = "Driver number or password is incorrect.";
const GENERIC_LOCKED = "Too many sign-in attempts. Please wait and try again.";
const GENERIC_UNAVAILABLE = "Sign-in is temporarily unavailable. Please try again or contact MG Express Dispatch.";

type BeginResult =
  | { status: "ok"; user_id: string; email: string; failures: number }
  | { status: "invalid"; failures: number }
  | { status: "locked"; retry_after: number };

type NetlifyContext = { ip?: string };

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extra,
    },
  });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Escalating response delay on failure (in addition to DB lockouts). Every
// failure waits until at least this long after the request started, so an
// unknown number (no password check) takes as long as a wrong password.
const failureDelay = (failures: number) => Math.min(4000, 1200 + Math.max(0, failures - 1) * 500);

const failAfter = async (startedAt: number, failures: number) => {
  const wait = failureDelay(failures) - (Date.now() - startedAt);
  if (wait > 0) await sleep(wait);
};

function serviceHeaders(key: string): Record<string, string> {
  const headers: Record<string, string> = {
    apikey: key,
    "content-type": "application/json",
  };
  // Legacy service_role keys are JWTs; new sb_secret_ keys go in apikey only.
  if (key.startsWith("eyJ")) headers.authorization = `Bearer ${key}`;
  return headers;
}

async function rpc<T>(url: string, key: string, fn: string, args: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: serviceHeaders(key),
    body: JSON.stringify(args),
  });
  if (!res.ok) throw new Error(`rpc ${fn} failed with ${res.status}`);
  return (await res.json()) as T;
}

export default async (req: Request, context: NetlifyContext) => {
  const startedAt = Date.now();
  if (req.method !== "POST") {
    return json({ error: "Method not allowed." }, 405, { allow: "POST" });
  }

  // Same-origin only (browsers always send Origin on cross-site POSTs).
  const origin = req.headers.get("origin");
  if (origin) {
    try {
      if (new URL(origin).host !== new URL(req.url).host) {
        return json({ error: GENERIC_INVALID }, 403);
      }
    } catch {
      return json({ error: GENERIC_INVALID }, 403);
    }
  }

  const supabaseUrl = (process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL).replace(/\/+$/, "");
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY || DEFAULT_PUBLISHABLE_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) {
    console.error("driver-login: SUPABASE_SERVICE_ROLE_KEY is not configured");
    return json({ error: GENERIC_UNAVAILABLE }, 503);
  }

  let body: { driverNumber?: unknown; password?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: GENERIC_INVALID }, 400);
  }

  const numberText = String(body.driverNumber ?? "").trim();
  const password = typeof body.password === "string" ? body.password : "";
  if (!/^\d{1,3}$/.test(numberText) || password.length === 0 || password.length > 128) {
    await failAfter(startedAt, 1);
    return json({ error: GENERIC_INVALID }, 401);
  }
  // Out-of-range numbers still go through the throttle so every guess costs the same.
  const driverNumber = Number(numberText);
  const clientIp = context?.ip || req.headers.get("x-nf-client-connection-ip") || "unknown";

  let begin: BeginResult;
  try {
    begin = await rpc<BeginResult>(supabaseUrl, serviceKey, "driver_login_begin", {
      p_driver_number: driverNumber,
      p_client_ip: clientIp,
    });
  } catch (error) {
    console.error("driver-login: begin failed", (error as Error).message);
    return json({ error: GENERIC_UNAVAILABLE }, 503);
  }

  if (begin.status === "locked") {
    return json({ error: GENERIC_LOCKED }, 429, { "retry-after": String(begin.retry_after) });
  }

  if (begin.status !== "ok") {
    await failAfter(startedAt, begin.failures);
    return json({ error: GENERIC_INVALID }, 401);
  }

  let tokenRes: Response;
  try {
    tokenRes = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: publishableKey, "content-type": "application/json" },
      body: JSON.stringify({ email: begin.email, password }),
    });
  } catch (error) {
    console.error("driver-login: auth request failed", (error as Error).message);
    return json({ error: GENERIC_UNAVAILABLE }, 503);
  }

  if (tokenRes.status === 429) {
    return json({ error: GENERIC_LOCKED }, 429, { "retry-after": "60" });
  }

  if (!tokenRes.ok) {
    if (tokenRes.status >= 500) {
      console.error("driver-login: auth returned", tokenRes.status);
      return json({ error: GENERIC_UNAVAILABLE }, 503);
    }
    await failAfter(startedAt, begin.failures);
    return json({ error: GENERIC_INVALID }, 401);
  }

  const session = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    user?: { id?: string };
  };

  if (!session.access_token || !session.refresh_token || session.user?.id !== begin.user_id) {
    console.error("driver-login: unexpected auth response");
    return json({ error: GENERIC_UNAVAILABLE }, 503);
  }

  try {
    await rpc(supabaseUrl, serviceKey, "driver_login_succeeded", {
      p_driver_number: driverNumber,
      p_client_ip: clientIp,
    });
  } catch (error) {
    // Not fatal: the driver authenticated; throttle simply is not cleared.
    console.error("driver-login: success bookkeeping failed", (error as Error).message);
  }

  return json({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
  });
};

export const config = {
  path: "/api/driver-login",
  method: "POST",
};
