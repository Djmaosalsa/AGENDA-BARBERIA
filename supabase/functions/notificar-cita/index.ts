import webpush from "npm:web-push@3.6.7";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  // La API moderna de Supabase expone las secret keys como un JSON en
  // SUPABASE_SECRET_KEYS. El Database Webhook las envía en el encabezado apikey.
  // Se conserva compatibilidad con el service_role JWT de proyectos antiguos.
  let secretKeys: Record<string, string> = {};
  try {
    secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
  } catch (_) {
    secretKeys = {};
  }
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const defaultSecretKey = secretKeys.default ?? serviceRoleKey;
  const suppliedKey = req.headers.get("apikey") ??
    (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!defaultSecretKey || suppliedKey !== defaultSecretKey) {
    return new Response("Unauthorized", { status: 401 });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const vapidPublicKey = Deno.env.get("VAPID_PUBLIC_KEY") ?? "";
  const vapidPrivateKey = Deno.env.get("VAPID_PRIVATE_KEY") ?? "";
  const vapidSubject = Deno.env.get("VAPID_SUBJECT") ?? "mailto:mauriciopl56@gmail.com";
  if (!supabaseUrl || !vapidPublicKey || !vapidPrivateKey) {
    return new Response("Missing push configuration secrets", { status: 500 });
  }

  let payload: any;
  try {
    payload = await req.json();
  } catch {
    return new Response("Invalid JSON payload", { status: 400 });
  }

  const record = payload?.record ?? payload?.data?.record ?? payload;
  if (payload?.type && payload.type !== "INSERT") {
    return Response.json({ ignored: true, reason: "not an insert" });
  }
  if (!record?.id || !record?.fecha || !record?.hora) {
    return new Response("Webhook payload has no appointment record", { status: 400 });
  }

  webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
  const supabase = createClient(supabaseUrl, defaultSecretKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: subscriptions, error } = await supabase
    .from("push_subscriptions")
    .select("endpoint,p256dh,auth_key");

  if (error) {
    console.error("Could not read push subscriptions", error);
    return new Response("Could not read push subscriptions", { status: 500 });
  }

  const hora = String(record.hora).slice(0, 5);
  const fecha = String(record.fecha).split("-").reverse().join("/");
  const nombre = String(record.nombre_cliente ?? "Cliente");
  const telefono = String(record.whatsapp_cliente ?? "");
  const message = {
    title: "💈 Nueva cita - Barbería JM",
    body: `${nombre} · ${fecha} · ${hora}${telefono ? ` · WhatsApp: ${telefono}` : ""}`,
    citaId: record.id,
    tag: `barberia-jm-cita-${record.id}`,
    url: "./admin.html",
  };

  let enviados = 0;
  let eliminados = 0;
  for (const item of subscriptions ?? []) {
    const subscription = {
      endpoint: item.endpoint,
      keys: { p256dh: item.p256dh, auth: item.auth_key },
    };
    try {
      await webpush.sendNotification(subscription, JSON.stringify(message), { TTL: 60 });
      enviados++;
    } catch (pushError: any) {
      const status = pushError?.statusCode;
      console.error("Push delivery failed", status, pushError?.body ?? pushError);
      if (status === 404 || status === 410) {
        await supabase.from("push_subscriptions").delete().eq("endpoint", item.endpoint);
        eliminados++;
      }
    }
  }

  return Response.json({ ok: true, enviados, suscripcionesEliminadas: eliminados });
});
