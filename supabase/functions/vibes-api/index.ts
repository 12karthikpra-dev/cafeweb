import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import bcrypt from "npm:bcryptjs@2.4.3";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const JWT_SECRET = Deno.env.get("JWT_SECRET") || SERVICE_KEY;

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS"
};

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
      ...extraHeaders
    }
  });
}

// Lightweight WebCrypto HS256 JWT helpers
const textEncoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let str = "";
  for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str: string): Uint8Array {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function signJwt(payload: Record<string, unknown>, ttlSeconds = 7 * 86400): Promise<string> {
  const header = base64UrlEncode(textEncoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const now = Math.floor(Date.now() / 1000);
  const body = base64UrlEncode(textEncoder.encode(JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds })));
  const data = `${header}.${body}`;
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(JWT_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(data));
  return `${data}.${base64UrlEncode(new Uint8Array(sig))}`;
}

async function verifyJwt(token: string): Promise<Record<string, unknown> | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const key = await crypto.subtle.importKey(
      "raw",
      textEncoder.encode(JWT_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const ok = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlDecode(sig),
      textEncoder.encode(`${header}.${body}`)
    );
    if (!ok) return null;
    const decoded = JSON.parse(new TextDecoder().decode(base64UrlDecode(body)));
    if (decoded.exp && decoded.exp < Math.floor(Date.now() / 1000)) return null;
    return decoded;
  } catch {
    return null;
  }
}

async function getAuthUser(req: Request) {
  const authHeader = req.headers.get("authorization");
  let token = authHeader && authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!token) {
    const cookie = req.headers.get("cookie") || "";
    const match = cookie.match(/(?:^|;\s*)token=([^;]+)/);
    if (match) token = decodeURIComponent(match[1]);
  }
  if (!token) return null;
  const decoded = await verifyJwt(token);
  if (!decoded || !decoded.id) return null;

  const { data: user } = await supabase
    .from("users")
    .select("id, name, email, role, avatar_url")
    .eq("id", decoded.id)
    .maybeSingle();

  return user || null;
}

async function broadcastKdsEvent(event: string, payload: unknown) {
  try {
    await fetch(`${SUPABASE_URL}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: SERVICE_KEY,
        Authorization: `Bearer ${SERVICE_KEY}`
      },
      body: JSON.stringify({
        messages: [{ topic: "realtime:kds-orders", event, payload }]
      })
    });
  } catch {
    // Non-fatal if realtime broadcast fails; KDS also polls
  }
}

function normalizePath(pathname: string): string {
  let p = pathname;
  p = p.replace(/^\/functions\/v1\/vibes-api/, "");
  p = p.replace(/^\/vibes-api/, "");
  p = p.replace(/^\/api/, "");
  if (!p.startsWith("/")) p = "/" + p;
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p || "/";
}

async function parseBody(req: Request) {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  const url = new URL(req.url);
  const path = normalizePath(url.pathname);
  const method = req.method;

  try {
    // Health
    if (path === "/" || path === "/health") {
      return json({ ok: true, service: "vibes-cafe-supabase-api" });
    }

    // AUTH ROUTES
    if (path === "/auth/login" && method === "POST") {
      const { email, password, requiredRole } = await parseBody(req);
      if (!email || !password) {
        return json({ error: "Email and password are required." }, 400);
      }

      const { data: user } = await supabase
        .from("users")
        .select("*")
        .eq("email", String(email).toLowerCase().trim())
        .maybeSingle();

      if (!user) return json({ error: "Invalid email or password." }, 401);

      const isMatch = bcrypt.compareSync(String(password), user.password_hash);
      if (!isMatch) return json({ error: "Invalid ID or password." }, 401);

      if (requiredRole && user.role !== requiredRole) {
        if (requiredRole === "admin") {
          return json({ error: "Access Denied: Barista credentials cannot open the Owner & Admin Portal." }, 403);
        }
        if (requiredRole === "worker") {
          return json({ error: "Access Denied: Please use your Barista credentials for the Kitchen Display System." }, 403);
        }
      }

      const token = await signJwt({ id: user.id, email: user.email, role: user.role });
      return json(
        {
          success: true,
          token,
          user: {
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            avatar_url: user.avatar_url
          }
        },
        200,
        { "Set-Cookie": `token=${token}; Path=/; Max-Age=${7 * 86400}; SameSite=Lax` }
      );
    }

    if (path === "/auth/register" && method === "POST") {
      const { name, email, password } = await parseBody(req);
      if (!name || !email || !password) {
        return json({ error: "Name, email, and password are required." }, 400);
      }
      const normalizedEmail = String(email).toLowerCase().trim();
      const { data: existing } = await supabase
        .from("users")
        .select("id")
        .eq("email", normalizedEmail)
        .maybeSingle();

      if (existing) return json({ error: "An account with this email already exists." }, 400);

      const password_hash = bcrypt.hashSync(String(password), 10);
      const { data: created, error } = await supabase
        .from("users")
        .insert({ name: String(name).trim(), email: normalizedEmail, password_hash, role: "customer" })
        .select("id, name, email, role")
        .single();

      if (error || !created) return json({ error: "Failed to register user." }, 500);
      const token = await signJwt({ id: created.id, email: created.email, role: created.role });
      return json({ success: true, token, user: created }, 201);
    }

    if (path === "/auth/me" && method === "GET") {
      const user = await getAuthUser(req);
      if (!user) return json({ error: "Unauthorized. No token provided." }, 401);
      return json({ user });
    }

    if (path === "/auth/logout" && method === "POST") {
      return json(
        { success: true, message: "Logged out successfully." },
        200,
        { "Set-Cookie": "token=; Path=/; Max-Age=0" }
      );
    }

    // MENU ROUTES
    if (path === "/menu" && method === "GET") {
      const category = url.searchParams.get("category");
      const search = url.searchParams.get("search");
      const popular = url.searchParams.get("popular");

      let q = supabase.from("menu_items").select("*").order("id", { ascending: true });
      if (category && category !== "All") {
        q = q.ilike("category", category);
      }
      if (popular === "true" || popular === "1") {
        q = q.eq("is_popular", 1);
      }
      const { data: rows, error } = await q;
      if (error) return json({ error: "Failed to retrieve menu items." }, 500);

      let items = rows || [];
      if (search) {
        const term = search.toLowerCase().trim();
        items = items.filter(
          (it) =>
            String(it.name || "").toLowerCase().includes(term) ||
            String(it.description || "").toLowerCase().includes(term)
        );
      }
      return json({ success: true, items });
    }

    if (path === "/menu/categories" && method === "GET") {
      const { data, error } = await supabase.from("menu_items").select("category");
      if (error) return json({ error: "Failed to retrieve categories." }, 500);
      const cats = Array.from(new Set((data || []).map((r) => r.category))).sort();
      return json({ success: true, categories: cats });
    }

    if (path === "/menu" && method === "POST") {
      const user = await getAuthUser(req);
      if (!user) return json({ error: "Unauthorized." }, 401);
      if (user.role !== "admin") return json({ error: "Forbidden. Admin privileges required." }, 403);

      const body = await parseBody(req);
      const { name, category, price, description, image_url, is_vegetarian, is_available, is_popular } = body;
      if (!name || !category || price === undefined) {
        return json({ error: "Name, category, and price are required." }, 400);
      }
      const { data: item, error } = await supabase
        .from("menu_items")
        .insert({
          name: String(name).trim(),
          category: String(category).trim(),
          price: parseFloat(price),
          description: description || "",
          image_url: image_url || "",
          is_vegetarian: is_vegetarian ? 1 : 0,
          is_available: is_available !== undefined ? (is_available ? 1 : 0) : 1,
          is_popular: is_popular ? 1 : 0
        })
        .select("*")
        .single();
      if (error) return json({ error: "Failed to create menu item." }, 500);
      return json({ success: true, item }, 201);
    }

    const menuToggleMatch = path.match(/^\/menu\/(\d+)\/toggle$/);
    if (menuToggleMatch && method === "PATCH") {
      const user = await getAuthUser(req);
      if (!user) return json({ error: "Unauthorized." }, 401);
      const id = Number(menuToggleMatch[1]);
      const { data: existing } = await supabase.from("menu_items").select("*").eq("id", id).maybeSingle();
      if (!existing) return json({ error: "Menu item not found." }, 404);
      const { data: item, error } = await supabase
        .from("menu_items")
        .update({ is_available: existing.is_available ? 0 : 1 })
        .eq("id", id)
        .select("*")
        .single();
      if (error) return json({ error: "Failed to toggle item availability." }, 500);
      return json({ success: true, item });
    }

    const menuIdMatch = path.match(/^\/menu\/(\d+)$/);
    if (menuIdMatch && method === "PUT") {
      const user = await getAuthUser(req);
      if (!user) return json({ error: "Unauthorized." }, 401);
      if (user.role !== "admin") return json({ error: "Forbidden. Admin privileges required." }, 403);
      const id = Number(menuIdMatch[1]);
      const body = await parseBody(req);
      const patch: Record<string, unknown> = {};
      if (body.name !== undefined) patch.name = body.name;
      if (body.category !== undefined) patch.category = body.category;
      if (body.price !== undefined) patch.price = parseFloat(body.price);
      if (body.description !== undefined) patch.description = body.description;
      if (body.image_url !== undefined) patch.image_url = body.image_url;
      if (body.is_vegetarian !== undefined) patch.is_vegetarian = body.is_vegetarian ? 1 : 0;
      if (body.is_available !== undefined) patch.is_available = body.is_available ? 1 : 0;
      if (body.is_popular !== undefined) patch.is_popular = body.is_popular ? 1 : 0;
      const { data: item, error } = await supabase.from("menu_items").update(patch).eq("id", id).select("*").maybeSingle();
      if (error) return json({ error: "Failed to update menu item." }, 500);
      if (!item) return json({ error: "Menu item not found." }, 404);
      return json({ success: true, item });
    }

    if (menuIdMatch && method === "DELETE") {
      const user = await getAuthUser(req);
      if (!user) return json({ error: "Unauthorized." }, 401);
      if (user.role !== "admin") return json({ error: "Forbidden. Admin privileges required." }, 403);
      const id = Number(menuIdMatch[1]);
      await supabase.from("menu_items").delete().eq("id", id);
      return json({ success: true, message: "Item deleted." });
    }

    // ORDERS ROUTES
    if (path === "/orders" && method === "GET") {
      const status = url.searchParams.get("status");
      const limit = url.searchParams.get("limit");
      let q = supabase.from("orders").select("*").order("id", { ascending: false });
      if (status && status !== "all") q = q.eq("status", status);
      if (limit) q = q.limit(parseInt(limit, 10));
      const { data: rows, error } = await q;
      if (error) return json({ error: "Failed to retrieve orders." }, 500);

      const orders = (rows || []).map((r) => {
        let items = [];
        try {
          items = JSON.parse(r.items_json);
        } catch {
          items = [];
        }
        return { ...r, items };
      });
      return json({ success: true, orders });
    }

    if (path === "/orders" && method === "POST") {
      const body = await parseBody(req);
      const { customer_name, customer_email, customer_phone, order_type, table_number, items, notes } = body;
      if (!customer_name || !Array.isArray(items) || items.length === 0) {
        return json({ error: "Customer name and at least one item are required." }, 400);
      }

      let total_amount = 0;
      const validatedItems = items.map((item: Record<string, unknown>) => {
        const price = parseFloat(String(item.price || 0)) || 0;
        const quantity = parseInt(String(item.quantity || 1), 10) || 1;
        total_amount += price * quantity;
        return {
          id: item.id,
          name: item.name,
          price,
          quantity,
          notes: item.notes || ""
        };
      });

      const randomSuffix = Math.floor(1000 + Math.random() * 9000);
      const order_number = `VC-${randomSuffix}`;

      const { data: newOrder, error } = await supabase
        .from("orders")
        .insert({
          order_number,
          customer_name: String(customer_name).trim(),
          customer_email: customer_email ? String(customer_email).trim() : null,
          customer_phone: customer_phone ? String(customer_phone).trim() : null,
          order_type: order_type === "takeaway" ? "takeaway" : "dine-in",
          table_number: table_number || null,
          items_json: JSON.stringify(validatedItems),
          total_amount: parseFloat(total_amount.toFixed(2)),
          status: "pending",
          notes: notes || ""
        })
        .select("*")
        .single();

      if (error || !newOrder) return json({ error: "Failed to place order." }, 500);

      const enriched = { ...newOrder, items: validatedItems };
      await broadcastKdsEvent("new_order", enriched);
      return json({ success: true, message: "Order placed successfully.", order: enriched }, 201);
    }

    const orderStatusMatch = path.match(/^\/orders\/(\d+)\/status$/);
    if (orderStatusMatch && method === "PATCH") {
      const id = Number(orderStatusMatch[1]);
      const { status } = await parseBody(req);
      const validStatuses = ["pending", "preparing", "ready", "completed", "cancelled"];
      if (!status || !validStatuses.includes(status)) {
        return json({ error: `Invalid status. Must be one of: ${validStatuses.join(", ")}` }, 400);
      }

      const { data: updated, error } = await supabase
        .from("orders")
        .update({ status })
        .eq("id", id)
        .select("*")
        .maybeSingle();

      if (error) return json({ error: "Failed to update order status." }, 500);
      if (!updated) return json({ error: "Order not found." }, 404);

      let items = [];
      try {
        items = JSON.parse(updated.items_json);
      } catch {
        items = [];
      }
      const enriched = { ...updated, items };
      await broadcastKdsEvent("order_status_updated", enriched);
      return json({ success: true, order: enriched });
    }

    // RESERVATIONS ROUTES
    if (path === "/reservations" && method === "GET") {
      const status = url.searchParams.get("status");
      const date = url.searchParams.get("date");
      let q = supabase.from("reservations").select("*").order("id", { ascending: false });
      if (status && status !== "all") q = q.eq("status", status);
      if (date) q = q.eq("reservation_date", date);
      const { data: reservations, error } = await q;
      if (error) return json({ error: "Failed to retrieve reservations." }, 500);
      return json({ success: true, reservations: reservations || [] });
    }

    if (path === "/reservations" && method === "POST") {
      const body = await parseBody(req);
      const {
        customer_name,
        customer_email,
        customer_phone,
        branch_name,
        table_info,
        guests,
        reservation_date,
        reservation_time,
        notes
      } = body;
      if (!customer_name || !customer_email || !customer_phone || !branch_name || !reservation_date || !reservation_time) {
        return json({ error: "Name, email, phone, branch, date, and time are required." }, 400);
      }
      const { data: reservation, error } = await supabase
        .from("reservations")
        .insert({
          customer_name: String(customer_name).trim(),
          customer_email: String(customer_email).trim(),
          customer_phone: String(customer_phone).trim(),
          branch_name: String(branch_name).trim(),
          table_info: table_info || "Standard Seating",
          guests: parseInt(String(guests || 2), 10) || 2,
          reservation_date: String(reservation_date).trim(),
          reservation_time: String(reservation_time).trim(),
          status: "active",
          notes: notes || ""
        })
        .select("*")
        .single();
      if (error) return json({ error: "Failed to book reservation." }, 500);
      return json({ success: true, message: "Reservation booked successfully.", reservation }, 201);
    }

    const resStatusMatch = path.match(/^\/reservations\/(\d+)\/status$/);
    if (resStatusMatch && method === "PATCH") {
      const id = Number(resStatusMatch[1]);
      const { status } = await parseBody(req);
      const validStatuses = ["active", "seated", "cancelled"];
      if (!status || !validStatuses.includes(status)) {
        return json({ error: `Invalid status. Must be one of: ${validStatuses.join(", ")}` }, 400);
      }
      const { data: reservation, error } = await supabase
        .from("reservations")
        .update({ status })
        .eq("id", id)
        .select("*")
        .maybeSingle();
      if (error) return json({ error: "Failed to update reservation status." }, 500);
      if (!reservation) return json({ error: "Reservation not found." }, 404);
      return json({ success: true, reservation });
    }

    const resIdMatch = path.match(/^\/reservations\/(\d+)$/);
    if (resIdMatch && method === "DELETE") {
      const id = Number(resIdMatch[1]);
      await supabase.from("reservations").delete().eq("id", id);
      return json({ success: true, message: "Reservation removed." });
    }

    // BRANCHES
    if (path === "/branches" && method === "GET") {
      const district = url.searchParams.get("district");
      let q = supabase.from("branches").select("*").order("id", { ascending: true });
      if (district && district !== "All Locations") {
        q = q.ilike("district", district);
      }
      const { data: branches, error } = await q;
      if (error) return json({ error: "Failed to retrieve branches." }, 500);
      return json({ success: true, branches: branches || [] });
    }

    // GALLERY
    if (path === "/gallery" && method === "GET") {
      const category = url.searchParams.get("category");
      let q = supabase.from("gallery_items").select("*").order("id", { ascending: true });
      if (category && category !== "ALL") {
        q = q.ilike("category", category);
      }
      const { data: items, error } = await q;
      if (error) return json({ error: "Failed to retrieve gallery." }, 500);
      return json({ success: true, items: items || [] });
    }

    // CONTACT
    if (path === "/contact" && method === "POST") {
      const { name, email, subject, message } = await parseBody(req);
      if (!name || !email || !message) {
        return json({ error: "Name, email, and message are required." }, 400);
      }
      const { data, error } = await supabase
        .from("contact_messages")
        .insert({
          name: String(name).trim(),
          email: String(email).trim(),
          subject: subject ? String(subject).trim() : "General Inquiry",
          message: String(message).trim()
        })
        .select("*")
        .single();
      if (error) return json({ error: "Failed to submit message. Please try again." }, 500);
      return json({ success: true, message: "Thank you for reaching out! We will get back to you shortly.", data }, 201);
    }

    if (path === "/contact" && method === "GET") {
      const { data: messages, error } = await supabase
        .from("contact_messages")
        .select("*")
        .order("id", { ascending: false });
      if (error) return json({ error: "Failed to retrieve messages." }, 500);
      return json({ success: true, messages: messages || [] });
    }

    const contactReadMatch = path.match(/^\/contact\/(\d+)\/read$/);
    if (contactReadMatch && method === "PATCH") {
      const id = Number(contactReadMatch[1]);
      await supabase.from("contact_messages").update({ is_read: 1 }).eq("id", id);
      return json({ success: true, message: "Marked as read." });
    }

    // METRICS
    if (path === "/metrics" && method === "GET") {
      const { data: orders } = await supabase.from("orders").select("total_amount, status");
      const validOrders = (orders || []).filter((o) => o.status !== "cancelled");
      const totalRevenue = validOrders.reduce((s, o) => s + parseFloat(String(o.total_amount || 0)), 0);
      const totalOrders = validOrders.length;
      const avgTicket = totalOrders > 0 ? totalRevenue / totalOrders : 0;
      const activeOrders = validOrders.filter((o) => o.status === "pending" || o.status === "preparing").length;

      const { count: activeReservations } = await supabase
        .from("reservations")
        .select("id", { count: "exact", head: true })
        .eq("status", "active");

      return json({
        success: true,
        metrics: {
          todayRevenue: totalRevenue.toFixed(2),
          totalOrders,
          activeReservations: activeReservations || 0,
          activeOrders,
          avgTicket: avgTicket.toFixed(2),
          revenueGrowth: "+12%",
          ordersGrowth: "+5%"
        }
      });
    }

    // REVIEWS
    if (path === "/reviews" && method === "GET") {
      const { data, error } = await supabase
        .from("reviews")
        .select("*")
        .eq("is_visible", 1)
        .order("created_at", { ascending: false });
      if (error) return json({ error: "Failed to fetch reviews." }, 500);
      return json(data || []);
    }

    if (path === "/reviews/all" && method === "GET") {
      const { data, error } = await supabase
        .from("reviews")
        .select("*")
        .order("created_at", { ascending: false });
      if (error) return json({ error: "Failed to fetch reviews." }, 500);
      return json(data || []);
    }

    if (path === "/reviews" && method === "POST") {
      const { author_name, type, rating, title, message } = await parseBody(req);
      if (!author_name || !title || !message) {
        return json({ error: "Name, title, and message are required." }, 400);
      }
      const validType = ["review", "complaint", "suggestion"].includes(type) ? type : "review";
      const validRating = rating >= 1 && rating <= 5 ? rating : null;
      const { data: review, error } = await supabase
        .from("reviews")
        .insert({ author_name, type: validType, rating: validRating, title, message })
        .select("*")
        .single();
      if (error) return json({ error: "Failed to submit review." }, 500);
      return json({ success: true, review }, 201);
    }

    const revVisMatch = path.match(/^\/reviews\/(\d+)\/visibility$/);
    if (revVisMatch && method === "PATCH") {
      const id = Number(revVisMatch[1]);
      const { is_visible } = await parseBody(req);
      await supabase.from("reviews").update({ is_visible: is_visible ? 1 : 0 }).eq("id", id);
      return json({ success: true });
    }

    const revResMatch = path.match(/^\/reviews\/(\d+)\/resolve$/);
    if (revResMatch && method === "PATCH") {
      const id = Number(revResMatch[1]);
      const { staff_response } = await parseBody(req);
      const { data: review, error } = await supabase
        .from("reviews")
        .update({ is_resolved: 1, staff_response: staff_response || "" })
        .eq("id", id)
        .select("*")
        .single();
      if (error) return json({ error: "Failed to resolve review." }, 500);
      return json({ success: true, review });
    }

    const revIdMatch = path.match(/^\/reviews\/(\d+)$/);
    if (revIdMatch && method === "DELETE") {
      const id = Number(revIdMatch[1]);
      await supabase.from("reviews").delete().eq("id", id);
      return json({ success: true });
    }

    return json({ error: "Endpoint not found." }, 404);
  } catch (err) {
    console.error("vibes-api error:", err);
    return json({ error: "Internal server error." }, 500);
  }
});
