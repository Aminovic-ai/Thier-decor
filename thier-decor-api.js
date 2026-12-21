
/**
 * Thier Décor API Worker
 * Cloudflare Worker
 *
 * Required bindings:
 * SUPABASE_URL             Variable
 * SUPABASE_SERVICE_ROLE_KEY Secret
 * FIREBASE_API_KEY         Variable (public Firebase project API key)
 * ADMIN_UID                Variable
 * CUSTOMER_SESSION_SECRET  Secret
 * AUTH_RATE_SECRET         Secret
 * VISIT_RATE_SECRET        Secret
 * ALLOWED_ORIGINS          Variable (comma-separated exact origins)
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Cache-Control": "no-store"
};

function isAllowedOrigin(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;

  // Match the production CORS policy: only exact origins configured in
  // ALLOWED_ORIGINS are accepted. Keep the migration preview out of production.
  const allowed = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(value => value.trim())
    .filter(Boolean);
  return allowed.includes(origin);
}

function withCors(response, request, env) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    // Preserve explicit public-cache headers on the two anonymous GET endpoints.
    if (key === "Cache-Control" && headers.has("Cache-Control")) continue;
    headers.set(key, value);
  }
  const origin = request.headers.get("Origin");
  if (origin && isAllowedOrigin(request, env)) {
    headers.set("Access-Control-Allow-Origin", origin);
  }
  // Always vary on Origin, including requests without an Origin header, so an
  // origin-less cache fill can never be reused for a browser CORS response.
  const vary = new Set((headers.get("Vary") || "").split(",").map(value => value.trim()).filter(Boolean));
  vary.add("Origin");
  headers.set("Vary", [...vary].join(", "));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

function fail(message, status = 400) {
  return json({ success: false, error: message }, status);
}

function normalizePhone(value) {
  let p = String(value || "").replace(/\D/g, "");

  if (p.startsWith("00213")) p = p.slice(5);
  else if (p.startsWith("213")) p = p.slice(3);

  if (p.startsWith("0")) p = p.slice(1);

  return p;
}

function phoneVariants(value) {
  const n = normalizePhone(value);
  if (!n) return [];

  return [...new Set([
    n,
    "0" + n,
    "213" + n,
    "00213" + n
  ])];
}


function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function hexToBytes(hex) {
  if (typeof hex !== "string" || !/^(?:[a-f0-9]{2})+$/i.test(hex)) throw new Error("Invalid hex value");
  return Uint8Array.from(hex.match(/.{2}/g), part => parseInt(part, 16));
}
function constantTimeEqual(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  return diff === 0;
}
async function pbkdf2Hash(value, saltBytes = null, iterations = 100000, env = null) {
  if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 1000000) {
    throw new Error("Invalid PBKDF2 work factor");
  }
  const salt = saltBytes
    ? new Uint8Array(saltBytes)
    : crypto.getRandomValues(new Uint8Array(16));
  if (salt.length !== 16) throw new Error("Invalid PBKDF2 salt length");

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(value)),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256
  );
  return `pbkdf2$${iterations}$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(bits))}`;
}

async function verifyStoredSecret(stored, supplied, env = null) {
  const value = String(stored || "");
  if (value.startsWith("pbkdf2$")) {
    const parts = value.split("$");
    if (parts.length !== 4) return { valid: false, needsUpgrade: false };
    const iterations = Number(parts[1]);
    if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 1000000) {
      return { valid: false, needsUpgrade: false };
    }
    let salt;
    try {
      salt = hexToBytes(parts[2]);
    } catch (_) {
      return { valid: false, needsUpgrade: false };
    }
    if (salt.length !== 16 || !/^[a-f0-9]{64}$/i.test(parts[3])) {
      return { valid: false, needsUpgrade: false };
    }
    const candidate = await pbkdf2Hash(String(supplied), salt, iterations);
    return { valid: constantTimeEqual(candidate.toLowerCase(), value.toLowerCase()), needsUpgrade: false };
  }

  // Backward compatibility for accounts created before PBKDF2 was introduced.
  const legacy = await sha256(supplied);
  return { valid: constantTimeEqual(value, legacy) || constantTimeEqual(value, supplied), needsUpgrade: true };
}

async function recordAuthAttempt(action, phone, request, env) {
  if (!env.AUTH_RATE_SECRET) throw new Error("AUTH_RATE_SECRET is missing");
  const phoneKey = await hmacSha256Hex(env.AUTH_RATE_SECRET, "phone:" + normalizePhone(phone));
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const ipKey = await hmacSha256Hex(env.AUTH_RATE_SECRET, "ip:" + ip);
  const windowMinutes = (action === "register" || action === "request") ? 60 : 15;
  const phoneLimit = action === "reset" ? 5 : (action === "register" ? 5 : (action === "message" ? 8 : (action === "request" ? 10 : 8)));
  const ipLimit = action === "register" ? 20 : (action === "message" ? 10 : (action === "request" ? 20 : 30));
  const since = encodeURIComponent(new Date(Date.now() - windowMinutes * 60 * 1000).toISOString());
  const [phoneAttempts, ipAttempts] = await Promise.all([
    dbRequest(env, "td_customer_auth_attempts?select=id&phone_hash=eq." + phoneKey + "&action=eq." + action + "&attempted_at=gte." + since + "&limit=" + (phoneLimit + 1)),
    dbRequest(env, "td_customer_auth_attempts?select=id&ip_hash=eq." + ipKey + "&attempted_at=gte." + since + "&limit=" + (ipLimit + 1))
  ]);
  if ((phoneAttempts || []).length >= phoneLimit || (ipAttempts || []).length >= ipLimit) return false;
  await dbRequest(env, "td_customer_auth_attempts", {
    method: "POST",
    headers: { "Prefer": "return=minimal" },
    body: JSON.stringify({ phone_hash: phoneKey, ip_hash: ipKey, action })
  });
  return true;
}

async function sha256(text) {
  const data = new TextEncoder().encode(String(text));
  const hash = await crypto.subtle.digest("SHA-256", data);

  return [...new Uint8Array(hash)]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function base64UrlEncode(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlDecode(value) {
  let s = value.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";

  const binary = atob(s);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

async function signCustomerToken(customerId, env, passwordSessionVersion = null) {
  const secret = env.CUSTOMER_SESSION_SECRET;

  if (!secret) throw new Error("CUSTOMER_SESSION_SECRET is missing");

  const payload = {
    sub: String(customerId),
    ...(passwordSessionVersion ? { psv: String(passwordSessionVersion) } : {}),
    exp: Math.floor(Date.now() / 1000) + (90 * 24 * 60 * 60)
  };

  const body = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify(payload))
  );

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body)
  );

  return body + "." + base64UrlEncode(new Uint8Array(signature));
}

async function verifyCustomerToken(token, env) {
  try {
    if (!token || !env.CUSTOMER_SESSION_SECRET) return null;

    const parts = token.split(".");
    if (parts.length !== 2) return null;

    const [body, signature] = parts;

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(env.CUSTOMER_SESSION_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );

    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlDecode(signature),
      new TextEncoder().encode(body)
    );

    if (!valid) return null;

    const payload = JSON.parse(
      new TextDecoder().decode(base64UrlDecode(body))
    );

    if (!payload.sub || payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }

    return payload;
  } catch (_) {
    return null;
  }
}

function supabaseHeaders(env, extra = {}) {
  return {
    "apikey": env.SUPABASE_SERVICE_ROLE_KEY,
    "Authorization": "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
    "Content-Type": "application/json",
    ...extra
  };
}

function supabaseUrl(env, path) {
  return env.SUPABASE_URL.replace(/\/+$/, "") +
    "/rest/v1/" + path;
}

async function dbRequest(env, path, options = {}) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Supabase configuration is missing");
  }

  const response = await fetch(supabaseUrl(env, path), {
    ...options,
    headers: supabaseHeaders(env, options.headers || {})
  });

  const text = await response.text();

  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (_) {
    data = text;
  }

  if (!response.ok) {
    console.error("Supabase error:", response.status, data);
    throw new Error(
      typeof data === "object" && data?.message
        ? data.message
        : "Database request failed"
    );
  }

  return data;
}


async function posDbRequest(env, path, options = {}) {
  if (!env.POS_SUPABASE_URL || !env.POS_SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("POS database configuration is missing");
  }
  const url = new URL("/rest/v1/" + path, env.POS_SUPABASE_URL).toString();
  const response = await fetch(url, {
    ...options,
    headers: {
      "apikey": env.POS_SUPABASE_SERVICE_ROLE_KEY,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
  if (!response.ok) {
    console.error("POS Supabase error:", response.status, data);
    throw new Error(typeof data === "object" && data?.message ? data.message : "POS database request failed");
  }
  return data;
}

async function dbRequestPaged(env, path, pageSize = 1000, maxRows = 50000) {
  const all = [];
  for (let offset = 0; offset < maxRows; offset += pageSize) {
    const rows = await dbRequest(env, path, {
      method: "GET",
      headers: { "Range-Unit": "items", "Range": offset + "-" + (offset + pageSize - 1) }
    });
    const page = Array.isArray(rows) ? rows : [];
    all.push(...page);
    if (page.length < pageSize) return all;
  }
  const extra = await dbRequest(env, path, {
    method: "GET",
    headers: { "Range-Unit": "items", "Range": maxRows + "-" + (maxRows + pageSize - 1) }
  });
  if (Array.isArray(extra) && extra.length) throw new Error("Dataset exceeds the safe pagination limit; use cursor-based admin search.");
  return all;
}

async function findCustomerByPhone(phone, env) {
  const rows = await dbRequest(env, "rpc/td_find_customer_by_phone", {
    method: "POST",
    body: JSON.stringify({ p_phone: String(phone || "") })
  });

  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

function safeCustomer(customer) {
  if (!customer) return null;

  const copy = { ...customer };

  delete copy.password;
  delete copy.recoveryPin;

  return copy;
}

async function getBearerToken(request) {
  const header = request.headers.get("Authorization") || "";

  if (!header.startsWith("Bearer ")) return null;

  return header.slice(7).trim();
}

async function verifyFirebaseAdmin(request, env) {
  const token = await getBearerToken(request);

  if (!token || !env.FIREBASE_API_KEY || !env.ADMIN_UID) {
    return false;
  }

  const url =
    "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" +
    encodeURIComponent(env.FIREBASE_API_KEY);

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken: token })
  });

  if (!response.ok) return false;

  const result = await response.json();
  const user = result.users?.[0];

  return !!(
    user &&
    user.localId === env.ADMIN_UID &&
    user.disabled !== true
  );
}

async function requireCustomer(request, env) {
  const token = await getBearerToken(request);
  const session = await verifyCustomerToken(token, env);
  if (!session) return null;

  // A password reset rotates this database-backed version, revoking every
  // older customer token without affecting other customers' sessions.
  const rows = await dbRequest(
    env,
    "customers?select=id,isBlocked,passwordSessionVersion&id=eq." +
      encodeURIComponent(session.sub) + "&limit=1"
  );
  const customer = rows?.[0];
  if (!customer || customer.isBlocked === true) return null;
  if ((customer.passwordSessionVersion || null) !== (session.psv || null)) return null;
  return session;
}

/* ---------------- CUSTOMER LOGIN ---------------- */

async function customerLogin(request, body, env) {
  const phone = String(body.phone || "").trim();
  const password = String(body.password || "");
  if (!phone || !password) return fail("يرجى إدخال رقم الهاتف وكلمة المرور.", 400);
  if (!(await recordAuthAttempt("login", phone, request, env))) return fail("محاولات كثيرة. انتظر قليلاً ثم أعد المحاولة.", 429);
  const customer = await findCustomerByPhone(phone, env);
  if (!customer) return fail("رقم الهاتف غير مسجل.", 401);
  const verification = await verifyStoredSecret(customer.password, password, env);
  if (!verification.valid) return fail("كلمة المرور غير صحيحة.", 401);
  if (customer.isBlocked === true) return fail("هذا الحساب محظور.", 403);
  if (verification.needsUpgrade) {
    customer.password = await pbkdf2Hash(password, null, 100000, env);
    await dbRequest(env, "customers?id=eq." + encodeURIComponent(customer.id), {
      method: "PATCH", headers: { "Prefer": "return=minimal" },
      body: JSON.stringify({ password: customer.password })
    });
  }
  const token = await signCustomerToken(customer.id, env, customer.passwordSessionVersion || null);
  return json({ success: true, customer: safeCustomer(customer), token });
}

/* ---------------- CUSTOMER SESSION RENEWAL ----------------
 * A still-valid signed session may be renewed without asking the customer
 * to re-enter their password. Renewal is rolling and requires the customer
 * record to remain active and unblocked.
 */
async function customerRefreshSession(request, env) {
  const session = await requireCustomer(request, env);
  if (!session) return fail("انتهت جلسة الزبون. سجّل الدخول مجدداً.", 401);

  const rows = await dbRequest(
    env,
    "customers?select=id,isBlocked,passwordSessionVersion&id=eq." + encodeURIComponent(session.sub) + "&limit=1"
  );
  const customer = rows?.[0];
  if (!customer || customer.isBlocked === true) {
    return fail("الحساب غير متاح. يرجى تسجيل الدخول مجدداً.", 403);
  }

  const token = await signCustomerToken(customer.id, env, customer.passwordSessionVersion || null);
  return json({ success: true, token });
}

/* ---------------- CUSTOMER ORDER CREATION ---------------- */
async function createCustomerOrder(request, body, env) {
  const session = await requireCustomer(request, env);
  if (!session) return fail("انتهت جلسة الزبون. سجّل الدخول مجدداً.", 401);

  const order = body.order;
  if (!order || typeof order !== "object" || Array.isArray(order)) {
    return fail("بيانات الطلبية غير صالحة.", 400);
  }
  if (String(order.customerId || "") !== String(session.sub)) {
    return fail("لا يمكنك إنشاء طلبية لحساب زبون آخر.", 403);
  }

  const customerRows = await dbRequest(
    env,
    "customers?select=id,name,phone,points,isBlocked,isTop&id=eq." +
      encodeURIComponent(session.sub) + "&limit=1"
  );
  const customer = customerRows?.[0];
  if (!customer || customer.isBlocked === true) return fail("الحساب غير متاح.", 403);

  const orderId = Number(order.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) return fail("رقم الطلبية غير صالح.");
  if (!Array.isArray(order.items) || order.items.length < 1 || order.items.length > 100) {
    return fail("قائمة المنتجات غير صالحة.");
  }

  // The live Supabase td_create_order function currently expects the legacy
  // full order-item snapshot and totals. Rebuild both here from trusted DB rows.
  // Never accept browser-supplied names, prices, costs, pack composition or totals.
  const requested = [];
  const ids = [];
  for (const item of order.items) {
    const productId = Number(item?.id);
    const quantity = Number(item?.qty);
    if (!Number.isSafeInteger(productId) || productId <= 0 ||
        !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 1000) {
      return fail("معرّف المنتج أو الكمية غير صالحين.");
    }
    requested.push({ id: productId, qty: quantity });
    ids.push(productId);
  }

  const uniqueIds = [...new Set(ids)];
  const productRows = await dbRequest(
    env,
    "products?select=id,name,price,cost,qty,isPack,packItems,promoPrice,promoStart,promoEnd&id=in.(" +
      uniqueIds.join(",") + ")"
  );
  const productMap = new Map((productRows || []).map(row => [String(row.id), row]));
  if (productMap.size !== uniqueIds.length) {
    return fail("أحد المنتجات لم يعد متوفراً. حدّث السلة وحاول مجدداً.", 409);
  }

  const today = new Date().toISOString().slice(0, 10);
  const money = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  const canonicalItems = [];
  let subtotal = 0;

  for (const requestedItem of requested) {
    const product = productMap.get(String(requestedItem.id));
    if (!product) return fail("أحد المنتجات لم يعد متوفراً.", 409);

    const regularPrice = Number(product.price);
    if (!Number.isFinite(regularPrice) || regularPrice < 0) {
      return fail("يوجد سعر غير صالح لأحد المنتجات. يرجى التواصل مع المتجر.", 409);
    }
    const promoPrice = Number(product.promoPrice);
    const promoIsActive = Number.isFinite(promoPrice) && promoPrice > 0 &&
      promoPrice < regularPrice &&
      (!product.promoStart || String(product.promoStart) <= today) &&
      (!product.promoEnd || String(product.promoEnd) >= today);
    const unitPrice = promoIsActive ? promoPrice : regularPrice;

    const isPack = product.isPack === true;
    const packItems = isPack && Array.isArray(product.packItems)
      ? product.packItems.map(component => ({
          id: Number(component?.id),
          qty: Number(component?.qty)
        }))
      : [];

    if (isPack && (!packItems.length || packItems.some(component =>
      !Number.isSafeInteger(component.id) || component.id <= 0 ||
      !Number.isSafeInteger(component.qty) || component.qty <= 0
    ))) {
      return fail("مكونات إحدى الحزم غير صالحة. يرجى التواصل مع المتجر.", 409);
    }

    canonicalItems.push({
      id: Number(product.id),
      name: String(product.name || ""),
      price: money(unitPrice),
      cost: money(product.cost || 0),
      qty: requestedItem.qty,
      isPack,
      packItems
    });
    subtotal += unitPrice * requestedItem.qty;
  }
  subtotal = money(subtotal);

  // Crown discount is granted from the customer's trusted database flag only.
  // It replaces coupon discounts and is calculated on merchandise subtotal only.
  const isTopCustomer = customer.isTop === true;
  const promoCode = isTopCustomer
    ? ""
    : String(order.promoCode || order.couponCode || "").trim().toUpperCase().slice(0, 80);
  let discountPercent = 0;
  let discountAmount = 0;
  let crownDiscountPercent = 0;
  let crownDiscountAmount = 0;

  if (isTopCustomer) {
    crownDiscountPercent = 4;
    crownDiscountAmount = money(subtotal * crownDiscountPercent / 100);
    discountPercent = crownDiscountPercent;
    discountAmount = crownDiscountAmount;
  } else if (promoCode) {
    const validation = await dbRequest(env, "rpc/td_check_promo", {
      method: "POST",
      body: JSON.stringify({ p_code: promoCode, p_phone: customer.phone })
    });
    if (!validation || validation.valid !== true) {
      return fail("الكوبون غير صالح أو منتهي أو غير متاح لهذا الحساب.", 409);
    }
    discountPercent = Math.max(0, Math.min(100, Number(validation.discount) || 0));
    discountAmount = money(subtotal * discountPercent / 100);
  }

  // Loyalty redemption is validated and deducted atomically inside td_create_order.
  const useLoyaltyPoints = order.useLoyaltyPoints === true;
  if (useLoyaltyPoints && Number(customer.points || 0) < 200) {
    return fail("رصيد نقاط الولاء غير كافٍ. تحتاج إلى 200 نقطة للتوصيل المجاني.", 409);
  }

  let wilayaCode = Number(order.wilayaCode);
  if (!Number.isSafeInteger(wilayaCode) || wilayaCode <= 0) {
    // Compatibility for already-open storefront tabs that do not send wilayaCode yet.
    const wilayaName = String(order.wilaya || "").trim();
    if (wilayaName) {
      const matchingWilayas = await dbRequest(
        env,
        "td_delivery_defaults?select=code,name&name=eq." + encodeURIComponent(wilayaName) + "&limit=1"
      );
      wilayaCode = Number(matchingWilayas?.[0]?.code);
    }
  }
  if (!Number.isSafeInteger(wilayaCode) || wilayaCode <= 0) {
    return fail("تعذر تحديد ولاية التوصيل. حدّث الصفحة وأعد اختيار الولاية.", 400);
  }
  const courier = String(order.courier || "noest").trim().toLowerCase();
  const rawDeliveryType = String(order.deliveryType || "home").trim().toLowerCase();
  const deliveryType = ["stopdesk", "desk", "office", "bureau", "pickup", "pointrelais"].includes(rawDeliveryType)
    ? "desk" : "home";
  const deliveryRows = await dbRequest(env, "rpc/td_compute_delivery_price", {
    method: "POST",
    body: JSON.stringify({
      p_wilaya_code: wilayaCode,
      p_courier: courier,
      p_delivery_type: deliveryType
    })
  });
  const deliveryPrice = money(deliveryRows);
  if (!Number.isFinite(deliveryPrice) || deliveryPrice < 0) {
    return fail("تعذر حساب سعر التوصيل. حاول مجدداً.", 409);
  }
  if (useLoyaltyPoints && deliveryPrice <= 0) {
    return fail("لا يمكن استبدال النقاط عندما يكون التوصيل مجانياً أصلاً.", 409);
  }
  const chargedDeliveryPrice = useLoyaltyPoints ? 0 : deliveryPrice;

  const finalTotal = money(Math.max(0, subtotal - discountAmount) + chargedDeliveryPrice);
  const trustedOrder = {
    id: orderId,
    customerId: customer.id,
    customerName: customer.name,
    customerPhone: customer.phone,
    items: canonicalItems,
    itemsTotal: subtotal,
    discount: discountAmount,
    couponCode: promoCode || null,
    promoCode: promoCode || null,
    promoDiscountPercent: isTopCustomer ? 0 : discountPercent,
    promoDiscountAmount: isTopCustomer ? 0 : discountAmount,
    crownDiscountPercent,
    crownDiscountAmount,
    deliveryPrice,
    useLoyaltyPoints,
    total: finalTotal,
    courier,
    deliveryType: rawDeliveryType,
    wilaya: String(order.wilaya || "").trim().slice(0, 120),
    commune: String(order.commune || "").trim().slice(0, 120),
    address: String(order.address || "").trim().slice(0, 500),
    stationCode: String(order.stationCode || "").trim().slice(0, 80),
    stationName: String(order.stationName || "").trim().slice(0, 160),
    stationAddress: String(order.stationAddress || "").trim().slice(0, 300),
    status: "new",
    createdAt: new Date().toISOString(),
    paidAmount: 0,
    trackingNumber: null,
    weight: String(order.weight || "").trim().slice(0, 40),
    phone2: String(order.phone2 || "").trim().slice(0, 40)
  };

  // Preserve idempotency on retries if the same order ID was already committed.
  const existingRows = await dbRequest(
    env,
    "orders?select=*&id=eq." + encodeURIComponent(orderId) + "&limit=1"
  );
  if (existingRows?.length) {
    const existing = existingRows[0];
    if (String(existing.customerId || "") !== String(customer.id)) {
      return fail("رقم الطلبية مستخدم مسبقاً.", 409);
    }
    const refreshed = await dbRequest(
      env,
      "customers?select=id,name,phone,points,isVip,isTop,isBlocked,wishlist,address&id=eq." +
        encodeURIComponent(session.sub) + "&limit=1"
    );
    return json({
      success: true,
      order: existing,
      customer: safeCustomer(refreshed?.[0] || customer),
      pointsRedeemed: 0,
      alreadyCreated: true
    });
  }

  let created;
  try {
    created = await dbRequest(env, "rpc/td_create_order", {
      method: "POST",
      body: JSON.stringify({ p_order: trustedOrder })
    });
  } catch (error) {
    const reason = String(error?.message || "");
    // A timeout/retry may occur after the DB transaction committed. Read by the
    // idempotency key before reporting failure to avoid duplicate checkout attempts.
    const retryRows = await dbRequest(
      env,
      "orders?select=*&id=eq." + encodeURIComponent(orderId) + "&limit=1"
    ).catch(() => []);
    if (retryRows?.length && String(retryRows[0].customerId || "") === String(customer.id)) {
      const refreshed = await dbRequest(
        env,
        "customers?select=id,name,phone,points,isVip,isTop,isBlocked,wishlist,address&id=eq." +
          encodeURIComponent(session.sub) + "&limit=1"
      );
      return json({ success: true, order: retryRows[0], customer: safeCustomer(refreshed?.[0] || customer), pointsRedeemed: 0, alreadyCreated: true });
    }
    if (reason.includes("Insufficient stock")) {
      return fail("بعض المنتجات لم تعد متوفرة بالكمية المطلوبة. حدّث السلة وحاول مجدداً.", 409);
    }
    if (reason.includes("Coupon could not be consumed")) {
      return fail("الكوبون منتهي أو غير صالح أو استُنفدت استعمالاته.", 409);
    }
    if (reason.includes("Order ID already belongs")) {
      return fail("رقم الطلبية مستخدم مسبقاً.", 409);
    }
    console.error("Customer order RPC failed:", error);
    return fail("تعذر إتمام الطلبية. تحقق من الاتصال وحاول مجدداً.", 409);
  }

  if (!created?.ok || !created.order_id) return fail("لم يتم تأكيد إنشاء الطلبية.", 409);

  const [orders, refreshedCustomers] = await Promise.all([
    dbRequest(env, "orders?select=*&id=eq." + encodeURIComponent(created.order_id) + "&limit=1"),
    dbRequest(env, "customers?select=id,name,phone,points,isVip,isTop,isBlocked,wishlist,address&id=eq." + encodeURIComponent(session.sub) + "&limit=1")
  ]);
  if (!orders?.length || !refreshedCustomers?.length) {
    return fail("تعذر تأكيد بيانات الطلبية بعد الحفظ. حدّث صفحة طلباتك قبل إعادة المحاولة.", 202);
  }

  return json({
    success: true,
    order: orders[0],
    customer: safeCustomer(refreshedCustomers[0]),
    pointsRedeemed: useLoyaltyPoints ? 200 : 0
  });
}

/* ---------------- CUSTOMER REGISTER ---------------- */

async function customerRegister(request, body, env) {
  const name = String(body.name || "").trim();
  const phone = String(body.phone || "").trim();
  const password = String(body.password || "");
  const recoveryPin = String(body.recoveryPin || "").trim();

  if (!name || !phone || !password || !recoveryPin) {
    return fail("يرجى إكمال جميع البيانات المطلوبة.");
  }
  if (!(await recordAuthAttempt("register", phone, request, env))) return fail("محاولات تسجيل كثيرة. حاول لاحقاً.", 429);

  if (password.length < 4) {
    return fail("كلمة المرور قصيرة جداً.");
  }

  if (recoveryPin.length < 2) {
    return fail("رمز الاسترجاع غير صالح.");
  }

  const existing = await findCustomerByPhone(phone, env);

  if (existing) {
    return fail(
      "رقم الهاتف مسجل مسبقاً. يرجى تسجيل الدخول.",
      409
    );
  }

  const customer = {
    id: Date.now(),
    name,
    phone,
    password: await pbkdf2Hash(password, null, 100000, env),
    isVip: false,
    isTop: false,
    isBlocked: false,
    points: 0,
    recoveryPin: await pbkdf2Hash(recoveryPin, null, 100000, env),
    wishlist: []
  };

  let inserted;
  try {
    inserted = await dbRequest(
      env,
      "customers?select=*",
      {
        method: "POST",
        headers: {
          "Prefer": "return=representation"
        },
        body: JSON.stringify(customer)
      }
    );
  } catch (error) {
    const reason = String(error?.message || "");
    if (reason.includes("duplicate key") || reason.includes("customers_phone_canonical_uidx")) {
      return fail("رقم الهاتف مسجل مسبقاً. يرجى تسجيل الدخول.", 409);
    }
    throw error;
  }

  const created = Array.isArray(inserted)
    ? inserted[0]
    : inserted;

  if (!created) {
    return fail("تعذر إنشاء الحساب.", 500);
  }

  const token = await signCustomerToken(created.id, env, created.passwordSessionVersion || null);

  return json({
    success: true,
    customer: safeCustomer(created),
    token
  });
}


/* ---------------- CUSTOMER PASSWORD RECOVERY ---------------- */
async function customerResetPassword(request, body, env) {
  const phone = String(body.phone || "").trim();
  const recoveryPin = String(body.recoveryPin || "").trim();
  const password = String(body.password || "");
  if (!phone || !recoveryPin || password.length < 4) return fail("تحقق من رقم الهاتف ورمز الاسترجاع وكلمة المرور (4 أحرف على الأقل).");
  if (!(await recordAuthAttempt("reset", phone, request, env))) return fail("محاولات استرجاع كثيرة. حاول لاحقاً.", 429);
  const customer = await findCustomerByPhone(phone, env);
  if (!customer || !customer.recoveryPin) return fail("رقم الهاتف أو رمز الاسترجاع غير صحيح.", 401);
  const pinVerification = await verifyStoredSecret(customer.recoveryPin, recoveryPin, env);
  if (!pinVerification.valid) return fail("رقم الهاتف أو رمز الاسترجاع غير صحيح.", 401);
  if (customer.isBlocked === true) return fail("هذا الحساب محظور.", 403);
  const patch = {
    password: await pbkdf2Hash(password, null, 100000, env),
    passwordSessionVersion: crypto.randomUUID()
  };
  if (pinVerification.needsUpgrade) patch.recoveryPin = await pbkdf2Hash(recoveryPin, null, 100000, env);
  await dbRequest(env, "customers?id=eq." + encodeURIComponent(customer.id), {
    method: "PATCH", headers: { "Prefer": "return=minimal" }, body: JSON.stringify(patch)
  });
  return json({ success: true });
}

/* ---------------- CUSTOMER PROFILE ---------------- */
async function updateCustomerProfile(request, body, env) {
  const session = await requireCustomer(request, env);
  if (!session) return fail("انتهت جلسة الزبون. سجّل الدخول مجدداً.", 401);
  const name = String(body.name || "").trim();
  const phone = String(body.phone || "").trim();
  const address = String(body.address || "").trim();
  if (!name || !phone) return fail("الاسم ورقم الهاتف إجباريان.");
  const rows = await dbRequest(env, "customers?select=id,phone&id=eq." + encodeURIComponent(session.sub) + "&limit=1");
  const current = rows?.[0];
  if (!current) return fail("الحساب غير موجود.", 404);
  if (normalizePhone(current.phone) !== normalizePhone(phone)) {
    const duplicate = await findCustomerByPhone(phone, env);
    if (duplicate && String(duplicate.id) !== String(session.sub)) return fail("رقم الهاتف مستعمل من حساب آخر.", 409);
    const orders = await dbRequest(env, "orders?select=id&customerPhone=eq." + encodeURIComponent(current.phone) + "&limit=1");
    if (orders?.length) return fail("لا يمكن تغيير رقم الهاتف بعد وجود طلبيات سابقة. اتصل بالمتجر.", 409);
  }
  const updated = await dbRequest(env, "customers?id=eq." + encodeURIComponent(session.sub) + "&select=id,name,phone,address,points,wishlist,isVip,isTop,isBlocked", {
    method: "PATCH", headers: { "Prefer": "return=representation" },
    body: JSON.stringify({ name, phone, address })
  });
  if (!Array.isArray(updated) || !updated.length) return fail("لم يؤكد الخادم حفظ التعديلات.", 409);
  return json({ success: true, customer: safeCustomer(updated[0]) });
}

/* ---------------- CUSTOMER DATA ---------------- */

async function customerData(request, env) {
  const session = await requireCustomer(request, env);

  if (!session) {
    return fail("انتهت جلسة الزبون. يرجى تسجيل الدخول مجدداً.", 401);
  }

  const id = encodeURIComponent(session.sub);

  const customers = await dbRequest(
    env,
    "customers?select=*&id=eq." + id + "&limit=1"
  );

  const customer = customers?.[0];

  if (!customer || customer.isBlocked === true) {
    return fail("الحساب غير متاح.", 403);
  }

  const [orders, messages, requests] = await Promise.all([
    dbRequestPaged(env, "orders?select=*&customerId=eq." + id + "&order=createdAt.desc,id.desc"),
    dbRequestPaged(env, "messages?select=*&customerId=eq." + id + "&order=date.desc,id.desc"),
    dbRequestPaged(env, "requests?select=*&customerId=eq." + id + "&order=date.desc,id.desc")
  ]);

  return json({
    success: true,
    customer: safeCustomer(customer),
    orders: orders || [],
    messages: messages || [],
    requests: requests || []
  });
}

/* ---------------- CUSTOMER PROMO VALIDATION ---------------- */
async function customerCheckPromo(request, body, env) {
  const session = await requireCustomer(request, env);
  if (!session) return fail("انتهت جلسة الزبون. يرجى تسجيل الدخول مجدداً.", 401);
  const code = String(body.code || "").trim().toUpperCase();
  if (!code || code.length > 80) return fail("كود الخصم غير صالح.", 400);
  const customers = await dbRequest(
    env,
    "customers?select=id,phone,isBlocked&id=eq." + encodeURIComponent(session.sub) + "&limit=1"
  );
  const customer = customers?.[0];
  if (!customer || customer.isBlocked === true || !customer.phone) return fail("الحساب غير متاح.", 403);
  const promo = await dbRequest(env, "rpc/td_check_promo", {
    method: "POST",
    body: JSON.stringify({ p_code: code, p_phone: customer.phone })
  });
  return json({ success: true, promo: promo || { valid: false, reason: "not_found" } });
}

/* ---------------- PUBLIC STOREFRONT SETTINGS + EDGE CATALOG ---------------- */
// Workers Cache (enabled in wrangler.toml) caches only these anonymous GET
// responses at Cloudflare's edge. Private/admin/customer routes stay no-store.
// Keep product stock/prices reasonably fresh while avoiding a Supabase read
// for every visitor. Store settings change less often, so they can be cached longer.
const PUBLIC_CATALOG_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300";
const PUBLIC_CATALOG_CDN_CACHE_CONTROL = "public, max-age=120, stale-while-revalidate=300";
const PUBLIC_SETTINGS_CACHE_CONTROL = "public, max-age=120, stale-while-revalidate=300";
const PUBLIC_SETTINGS_CDN_CACHE_CONTROL = "public, max-age=300, stale-while-revalidate=600";

function publicCacheJson(payload, cacheControl, cdnCacheControl) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
      "Cloudflare-CDN-Cache-Control": cdnCacheControl
    }
  });
}

function privateCatalogJson(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store"
    }
  });
}

// Public settings must expose only values used by the storefront. In particular,
// do not pass arbitrary future admin-only keys nested inside customPrices through
// either the cached GET endpoint or the legacy POST action.
function sanitizePublicCustomPrices(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const result = {};
  const categoryOrder = Array.isArray(source.__categoryOrder)
    ? source.__categoryOrder.filter(item => typeof item === "string").map(item => item.slice(0, 100)).slice(0, 100)
    : [];
  const featuredIds = Array.isArray(source.__featuredProductIds)
    ? [...new Set(source.__featuredProductIds.map(String).filter(item => /^\d{1,18}$/.test(item)))].slice(0, 100)
    : [];
  if (categoryOrder.length) result.__categoryOrder = categoryOrder;
  if (featuredIds.length) result.__featuredProductIds = featuredIds;

  for (const [wilaya, config] of Object.entries(source)) {
    if (!/^\d{1,2}$/.test(wilaya) || !config || typeof config !== "object" || Array.isArray(config)) continue;
    const publicRates = {};
    for (const courier of ["yalidine", "noest"]) {
      const rates = config[courier];
      if (!rates || typeof rates !== "object" || Array.isArray(rates)) continue;
      const cleanRates = {};
      for (const kind of ["home", "desk"]) {
        if (rates[kind] === null || rates[kind] === undefined || rates[kind] === "") continue;
        const amount = Number(rates[kind]);
        if (Number.isFinite(amount) && amount >= 0 && amount <= 1000000) cleanRates[kind] = amount;
      }
      if (Object.keys(cleanRates).length) publicRates[courier] = cleanRates;
    }
    if (Object.keys(publicRates).length) result[wilaya] = publicRates;
  }
  return result;
}

function sanitizePublicSettings(settings) {
  const source = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  const allowedFields = [
    "id", "shopName", "shopPhone", "shopAddress", "logoUrl",
    "promoText", "promoActive", "adActive", "adImages", "adText",
    "adEndTime", "customPrices"
  ];
  const clean = {};
  for (const field of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(source, field)) clean[field] = source[field];
  }
  clean.customPrices = sanitizePublicCustomPrices(clean.customPrices);
  return clean;
}

// Keep the existing POST action for older clients; it remains no-store.
async function publicSettings(env) {
  const rows = await dbRequest(env, "settings?select=id,shopName,shopPhone,shopAddress,logoUrl,promoText,promoActive,adActive,adImages,adText,adEndTime,customPrices&limit=1");
  return json({ success: true, settings: sanitizePublicSettings(rows?.[0] || {}) });
}

async function cachedPublicSettings(request, env) {
  const requestUrl = new URL(request.url);
  // Do not let arbitrary query strings create unbounded cache-key variants for
  // a response whose content is independent of query parameters.
  if (requestUrl.searchParams.size) return fail("Invalid public settings query.", 400);
  const rows = await dbRequest(env, "settings?select=id,shopName,shopPhone,shopAddress,logoUrl,promoText,promoActive,adActive,adImages,adText,adEndTime,customPrices&limit=1");
  return publicCacheJson(
    { success: true, settings: sanitizePublicSettings(rows?.[0] || {}) },
    PUBLIC_SETTINGS_CACHE_CONTROL,
    PUBLIC_SETTINGS_CDN_CACHE_CONTROL
  );
}

// Guest landing pages need both settings and featured products. Fetch the
// settings row once and return both datasets in one cacheable response.
async function cachedPublicStorefront(request, env) {
  const requestUrl = new URL(request.url);
  if (requestUrl.searchParams.size) return fail("Invalid public storefront query.", 400);

  const rows = await dbRequest(env, "settings?select=id,shopName,shopPhone,shopAddress,logoUrl,promoText,promoActive,adActive,adImages,adText,adEndTime,customPrices&limit=1");
  const settings = rows?.[0] || {};
  const configuredIds = settings.customPrices?.__featuredProductIds;
  const ids = Array.isArray(configuredIds)
    ? [...new Set(configuredIds.map(value => String(value)).filter(value => /^\d{1,18}$/.test(value)))].slice(0, 100)
    : [];
  const columns = "id,name,price,qty,category,desc,image_urls,isPack,isSpecial,reviews,packItems,promoPrice,promoStart,promoEnd,createdAt";
  const products = ids.length
    ? await dbRequest(env, "products?select=" + columns + "&id=in.(" + ids.join(",") + ")")
    : [];

  return publicCacheJson(
    {
      success: true,
      settings: sanitizePublicSettings(settings),
      products: Array.isArray(products) ? products : []
    },
    PUBLIC_CATALOG_CACHE_CONTROL,
    PUBLIC_CATALOG_CDN_CACHE_CONTROL
  );
}

async function cachedPublicCatalog(request, env) {
  const requestUrl = new URL(request.url);
  const allowedParams = [...requestUrl.searchParams.keys()];
  if (new Set(allowedParams).size !== allowedParams.length ||
      allowedParams.some(key => !["all", "limit", "offset"].includes(key)) ||
      (requestUrl.searchParams.has("all") && requestUrl.searchParams.get("all") !== "1")) {
    return fail("Invalid public catalog query.", 400);
  }
  const allProducts = requestUrl.searchParams.get("all") === "1";
  const paginated = requestUrl.searchParams.has("limit") || requestUrl.searchParams.has("offset");
  if ((!allProducts && paginated) || (!allProducts && requestUrl.searchParams.size > 0)) {
    return fail("Invalid public catalog query.", 400);
  }
  let pageLimit = 40;
  let pageOffset = 0;
  if (paginated) {
    const rawLimit = requestUrl.searchParams.get("limit");
    const rawOffset = requestUrl.searchParams.get("offset");
    if ((rawLimit !== null && !/^\d+$/.test(rawLimit)) ||
        (rawOffset !== null && !/^\d+$/.test(rawOffset))) {
      return fail("Invalid public catalog pagination.", 400);
    }
    pageLimit = rawLimit === null ? 40 : Number(rawLimit);
    pageOffset = rawOffset === null ? 0 : Number(rawOffset);
    if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 100 ||
        !Number.isSafeInteger(pageOffset) || pageOffset < 0 || pageOffset > 50000) {
      return fail("Invalid public catalog pagination.", 400);
    }
  }
  // Featured IDs are read server-side, never from browser-controlled query parameters.

  // Only fields required by the public storefront; never send cost or legacy
  // Base64 image data to visitors. Product images come from the R2 image_urls.
  const columns = "id,name,price,qty,category,desc,image_urls,isPack,isSpecial,reviews,packItems,promoPrice,promoStart,promoEnd,createdAt";
  if (allProducts) {
    // Full catalog is for signed-in customers only. Authorization also makes
    // Workers Cache bypass this request; never share one customer's response.
    const session = await requireCustomer(request, env);
    if (!session) return fail("يرجى تسجيل الدخول لعرض كامل المنتجات.", 401);
    if (paginated) {
      const query = "products?select=" + columns + "&order=id.asc&limit=" + (pageLimit + 1) + "&offset=" + pageOffset;
      const products = await dbRequest(env, query);
      const fetchedRows = Array.isArray(products) ? products : [];
      const rows = fetchedRows.slice(0, pageLimit);
      return privateCatalogJson({
        success: true,
        products: rows,
        pagination: {
          limit: pageLimit,
          offset: pageOffset,
          hasMore: fetchedRows.length > pageLimit,
          nextOffset: pageOffset + rows.length
        }
      });
    }
    const products = await dbRequestPaged(env, "products?select=" + columns + "&order=id.asc", 500, 50000);
    return privateCatalogJson({ success: true, products: Array.isArray(products) ? products : [] });
  }

  const settings = await dbRequest(env, "settings?select=customPrices&limit=1");
  const configuredIds = settings?.[0]?.customPrices?.__featuredProductIds;
  const ids = Array.isArray(configuredIds)
    ? [...new Set(configuredIds.map(value => String(value)).filter(value => /^\d{1,18}$/.test(value)))].slice(0, 100)
    : [];
  if (!ids.length) return publicCacheJson(
    { success: true, products: [] },
    PUBLIC_CATALOG_CACHE_CONTROL,
    PUBLIC_CATALOG_CDN_CACHE_CONTROL
  );
  const query = "products?select=" + columns + "&id=in.(" + ids.join(",") + ")";
  const products = await dbRequest(env, query);
  return publicCacheJson(
    { success: true, products: Array.isArray(products) ? products : [] },
    PUBLIC_CATALOG_CACHE_CONTROL,
    PUBLIC_CATALOG_CDN_CACHE_CONTROL
  );
}

/* ---------------- ADMIN ORDERS ---------------- */

async function listOrders(env) {
  const orders = await dbRequestPaged(env, "orders?select=*&order=createdAt.desc,id.desc");

  return json({
    success: true,
    orders: orders || []
  });
}

/* ---------------- ADMIN PRODUCT CATALOG ---------------- */
async function listAdminProducts(env) {
  // Admin-only read via the service-role Worker. The browser no longer needs
  // direct SELECT privileges on products, so private cost cannot leak publicly.
  const columns = "id,name,price,cost,qty,category,desc,image_urls,isPack,isSpecial,reviews,packItems,promoPrice,promoStart,promoEnd,createdAt";
  const products = await dbRequestPaged(env, "products?select=" + columns + "&order=id.asc", 500, 50000);
  return json({ success: true, products: products || [] });
}

/* ---------------- ADMIN DATA ---------------- */

async function listAdminData(env) {
  // Products are loaded directly by the public catalog query in app.js.
  // Do not fetch them again here: legacy rows contain large Base64 images,
  // which needlessly inflate this private admin response and can prevent
  // customers/messages/requests/expenses from reaching the dashboard.
  const [customers, messages, requests, expenses, settings] = await Promise.all([
    dbRequestPaged(env, "customers?select=*&order=createdAt.desc,id.desc"),
    dbRequestPaged(env, "messages?select=*&order=date.desc,id.desc"),
    dbRequestPaged(env, "requests?select=*&order=date.desc,id.desc"),
    dbRequestPaged(env, "expenses?select=*&order=date.desc,id.desc"),
    dbRequest(env, "settings?select=*&limit=1")
  ]);

  return json({
    success: true,
    data: {
      customers: (customers || []).map(safeCustomer),
      messages: messages || [],
      requests: requests || [],
      expenses: expenses || [],
      settings: settings?.[0] || {}
    }
  });
}
/* ---------------- UPDATE ORDER STATUS ---------------- */
async function updateOrderStatus(body, env) {
  const id = Number(body.id);
  const status = String(body.status || "");
  if (!Number.isSafeInteger(id) || id <= 0) return fail("رقم الطلبية غير صحيح.");
  const result = await dbRequest(env, "rpc/td_admin_update_order_status", {
    method: "POST",
    body: JSON.stringify({ p_order_id: id, p_status: status })
  });
  if (!result?.ok) return fail("لم يتم تأكيد تحديث الطلبية.", 409);
  const rows = await dbRequest(env, "orders?select=*&id=eq." + encodeURIComponent(id) + "&limit=1");
  if (!rows?.length) return fail("تعذر قراءة الطلبية بعد التحديث.", 404);
  return json({ success: true, order: rows[0], pointsAwarded: Number(result.points_awarded || 0) });
}



/* ---------------- AUTHENTICATED CUSTOMER MUTATIONS ---------------- */
async function customerUpdateWishlist(request, body, env) {
  const session = await requireCustomer(request, env);
  if (!session) return fail("انتهت جلسة الزبون. سجّل الدخول مجدداً.", 401);
  if (!Array.isArray(body.wishlist) || body.wishlist.length > 500) return fail("قائمة المفضلة غير صالحة.");
  const wishlist = [...new Set(body.wishlist.map(x => Number(x)).filter(x => Number.isSafeInteger(x) && x > 0))];
  const rows = await patchRow(env, "customers", session.sub, { wishlist }, "id,wishlist");
  return json({ success: true, wishlist: rows.wishlist || [] });
}
async function customerAddReview(request, body, env) {
  const session = await requireCustomer(request, env);
  if (!session) return fail("انتهت جلسة الزبون. سجّل الدخول مجدداً.", 401);
  const productId = positiveId(body.productId, "معرّف المنتج");
  const stars = Number(body.stars);
  const reviewText = cleanText(body.text, 1200, "التقييم");
  if (!Number.isInteger(stars) || stars < 1 || stars > 5 || !reviewText) return fail("التقييم غير صالح.");
  const customers = await dbRequest(env, "customers?select=id,name,isBlocked&id=eq." + encodeURIComponent(session.sub) + "&limit=1");
  const customer = customers?.[0];
  if (!customer || customer.isBlocked) return fail("الحساب غير متاح.", 403);
  const orders = await dbRequestPaged(env, "orders?select=id,items,status&customerId=eq." + encodeURIComponent(session.sub) + "&status=eq.delivered&order=createdAt.desc,id.desc");
  const hasPurchased = (orders || []).some(o => Array.isArray(o.items) && o.items.some(i => Number(i.id) === productId || (Array.isArray(i.packItems) && i.packItems.some(p => Number(p.id) === productId))));
  if (!hasPurchased) return fail("يمكنك تقييم المنتجات بعد استلام طلبية تحتوي عليها.", 403);
  const products = await dbRequest(env, "products?select=id,reviews&id=eq." + encodeURIComponent(productId) + "&limit=1");
  const product = products?.[0];
  if (!product) return fail("المنتج غير موجود.", 404);
  const reviews = Array.isArray(product.reviews) ? product.reviews.slice(0, 499) : [];
  reviews.push({ name: cleanText(customer.name, 120, "الاسم"), stars, text: reviewText, date: new Date().toISOString() });
  await patchRow(env, "products", productId, { reviews }, "id,reviews");
  return json({ success: true, reviews });
}
async function customerCreateRequest(request, body, env) {
  const session = await requireCustomer(request, env);
  if (!session) return fail("انتهت جلسة الزبون. سجّل الدخول مجدداً.", 401);
  const productName = cleanText(body.productName, 180, "اسم المنتج");
  const details = cleanText(body.details, 2000, "التفاصيل");
  const qty = Number(body.qty);
  if (!productName || !Number.isSafeInteger(qty) || qty < 1 || qty > 1000) return fail("بيانات الطلب الخاص غير صالحة.");
  const rows = await dbRequest(env, "customers?select=id,name,phone,isTop,isBlocked&id=eq." + encodeURIComponent(session.sub) + "&limit=1");
  const customer = rows?.[0];
  if (!customer || customer.isBlocked) return fail("الحساب غير متاح.", 403);
  if (!(await recordAuthAttempt("request", customer.phone, request, env))) return fail("أرسلت طلبات كثيرة خلال وقت قصير. حاول لاحقاً.", 429);
  const record = { id: Date.now(), customerId: customer.id, customerName: customer.name, customerPhone: customer.phone, productName, qty, details, date: new Date().toISOString(), status: "pending", isTopCustomer: customer.isTop === true };
  const inserted = await dbRequest(env, "requests?select=id", { method: "POST", headers: { "Prefer": "return=representation" }, body: JSON.stringify(record) });
  if (!Array.isArray(inserted) || !inserted.length) return fail("لم يؤكد الخادم إرسال الطلب.", 409);
  return json({ success: true, request: record });
}
async function customerSendMessage(request, body, env) {
  const token = await getBearerToken(request);
  const session = token ? await verifyCustomerToken(token, env) : null;
  const messageText = cleanText(body.text, 5000, "نص الرسالة");
  if (!messageText) return fail("اكتب رسالتك أولاً.");
  let customerId = null, name = "زائر", phone = "غير متوفر";
  if (session) {
    const rows = await dbRequest(env, "customers?select=id,name,phone,isBlocked&id=eq." + encodeURIComponent(session.sub) + "&limit=1");
    const customer = rows?.[0];
    if (!customer || customer.isBlocked) return fail("الحساب غير متاح.", 403);
    customerId = customer.id; name = customer.name; phone = customer.phone;
  }
  const rateKey = session ? phone : String(body.sessionKey || "guest");
  if (!(await recordAuthAttempt("message", rateKey, request, env))) return fail("أرسلت رسائل كثيرة خلال وقت قصير. حاول لاحقاً.", 429);
  const record = { id: Date.now(), customerId, name, phone, text: messageText, date: new Date().toISOString(), reply: null };
  const inserted = await dbRequest(env, "messages?select=id", { method: "POST", headers: { "Prefer": "return=representation" }, body: JSON.stringify(record) });
  if (!Array.isArray(inserted) || !inserted.length) return fail("لم يؤكد الخادم إرسال الرسالة.", 409);
  return json({ success: true, message: record });
}
async function customerConfirmReceipt(request, body, env) {
  const session = await requireCustomer(request, env);
  if (!session) return fail("انتهت جلسة الزبون. سجّل الدخول مجدداً.", 401);
  const id = positiveId(body.id, "معرّف الطلبية");
  const rows = await dbRequest(env, "orders?select=id,customerId,status&id=eq." + encodeURIComponent(id) + "&limit=1");
  const order = rows?.[0];
  if (!order || String(order.customerId) !== String(session.sub)) return fail("الطلبية غير موجودة في حسابك.", 404);
  // A customer may confirm receipt only after the order has actually left for delivery.
  if (!["on_the_way","out_for_delivery"].includes(order.status)) return fail("لا يمكن تأكيد استلام هذه الطلبية قبل خروجها للتوصيل.", 409);  return await updateOrderStatus({ id, status: "delivered" }, env);
}

/* ---------------- ALLOW-LISTED ADMIN MUTATIONS ---------------- */
function positiveId(value, label = "المعرّف") {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(label + " غير صحيح.");
  return id;
}
function cleanText(value, max, label) {
  const text = String(value ?? "").trim();
  if (text.length > max) throw new Error(label + " طويل جداً.");
  return text;
}
async function patchRow(env, table, id, patch, select = "id") {
  const rows = await dbRequest(env, table + "?id=eq." + encodeURIComponent(id) + "&select=" + select, {
    method: "PATCH",
    headers: { "Prefer": "return=representation" },
    body: JSON.stringify(patch)
  });
  if (!Array.isArray(rows) || !rows.length) throw new Error("لم يتم العثور على السجل أو لم يؤكد الخادم التعديل.");
  return rows[0];
}
async function deleteRow(env, table, id) {
  const rows = await dbRequest(env, table + "?id=eq." + encodeURIComponent(id) + "&select=id", {
    method: "DELETE",
    headers: { "Prefer": "return=representation" }
  });
  if (!Array.isArray(rows) || !rows.length) throw new Error("لم يؤكد الخادم حذف السجل.");
  return rows[0];
}
async function productHasOrderHistory(env, productId) {
  const orders = await dbRequestPaged(env, "orders?select=id,items&order=id.desc");
  return (orders || []).some(order => Array.isArray(order.items) && order.items.some(item =>
    Number(item?.id) === Number(productId) ||
    (Array.isArray(item?.packItems) && item.packItems.some(component => Number(component?.id) === Number(productId)))
  ));
}

function canonicalPackDefinition(value) {
  const items = Array.isArray(value) ? value.map(item => ({
    id: Number(item?.id), qty: Number(item?.qty)
  })).sort((a, b) => a.id - b.id) : [];
  return JSON.stringify(items);
}

async function adminMutation(action, body, env) {
  switch (action) {
    case "adminUpsertProduct": {
      const source = body.product;
      const id = body.id == null ? positiveId(source?.id || Date.now(), "معرّف المنتج") : positiveId(body.id, "معرّف المنتج");
      if (!source || typeof source !== "object" || Array.isArray(source)) return fail("بيانات المنتج غير صالحة.");
      const allowed = ["name","price","cost","qty","category","desc","images","image_urls","isPack","packItems","isSpecial","promoPrice","promoStart","promoEnd","reviews","createdAt"];
      const product = {};
      for (const key of allowed) if (Object.prototype.hasOwnProperty.call(source, key)) product[key] = source[key];
      product.name = cleanText(product.name, 180, "اسم المنتج");
      product.price = Number(product.price);
      product.cost = Number(product.cost || 0);
      product.qty = Number(product.qty);
      if (!product.name || !Number.isFinite(product.price) || product.price <= 0 || !Number.isFinite(product.cost) || product.cost < 0 || !Number.isFinite(product.qty) || product.qty < 0) return fail("تحقق من اسم المنتج والسعر والتكلفة والكمية.");
      if (product.images !== undefined && (!Array.isArray(product.images) || product.images.length > 12 || product.images.some(x => typeof x !== "string" || x.length > 900000))) return fail("صور المنتج غير صالحة.");
      if (product.image_urls !== undefined && (!Array.isArray(product.image_urls) || product.image_urls.length > 12 || product.image_urls.some(x => typeof x !== "string" || !/^https:\/\/images\.thierdecor\.com\/(?:products\/images\/)?[a-f0-9]{64}\.jpg$/i.test(x)))) return fail("روابط صور المنتج غير صالحة.");
      if (product.packItems !== undefined && (!Array.isArray(product.packItems) || product.packItems.length > 60)) return fail("مكونات الباقة غير صالحة.");
      if (product.isPack === true) {
        if (!Array.isArray(product.packItems) || !product.packItems.length) return fail("يجب تحديد مكونات الباقة.");
        const componentIds = [];
        for (const component of product.packItems) {
          const componentId = Number(component?.id), componentQty = Number(component?.qty);
          if (!Number.isSafeInteger(componentId) || componentId <= 0 || componentId === id || !Number.isSafeInteger(componentQty) || componentQty <= 0 || componentQty > 1000) return fail("أحد مكونات الباقة غير صالح.");
          componentIds.push(componentId);
        }
        if (new Set(componentIds).size !== componentIds.length) return fail("لا تكرر المنتج نفسه داخل مكونات الباقة.");
        const existingComponents = await dbRequest(env, "products?select=id,isPack&id=in.(" + componentIds.join(",") + ")");
        if (!Array.isArray(existingComponents) || existingComponents.length !== componentIds.length) return fail("بعض مكونات الباقة غير موجودة.");
        if (existingComponents.some(component => component.isPack === true)) return fail("لا يمكن وضع باقة داخل باقة؛ اختر منتجات عادية كمكونات.");
      }
      if (product.promoPrice != null && (!(Number(product.promoPrice) > 0) || Number(product.promoPrice) >= product.price)) return fail("سعر العرض غير صالح.");
      const existingRows = body.id == null ? [] : await dbRequest(env, "products?select=id,isPack,packItems,images&id=eq." + id + "&limit=1");
      const existingProduct = existingRows?.[0];
      // Preserve legacy Base64 images in Supabase when an edited product only
      // supplies new R2 URLs. This is deliberately non-destructive.
      if (existingProduct && product.images === undefined) {
        product.images = Array.isArray(existingProduct.images) ? existingProduct.images : [];
      }
      if (existingProduct && (
        Boolean(existingProduct.isPack) !== Boolean(product.isPack) ||
        canonicalPackDefinition(existingProduct.packItems) !== canonicalPackDefinition(product.packItems)
      ) && await productHasOrderHistory(env, id)) {
        return fail("لا يمكن تغيير مكونات باقة استُخدمت في طلبيات سابقة حفاظاً على سجل المخزون. أنشئ منتجاً/باقة جديدة بدلاً منها.", 409);
      }
      product.id = id;
      if (body.id == null) product.createdAt = new Date().toISOString();
      const rows = await dbRequest(env, "products?on_conflict=id&select=id", {
        method: "POST",
        headers: { "Prefer": "resolution=merge-duplicates,return=representation" },
        body: JSON.stringify(product)
      });
      if (!Array.isArray(rows) || !rows.length) return fail("لم يؤكد الخادم حفظ المنتج.", 409);
      return json({ success: true, productId: rows[0].id });
    }
    case "adminDeleteProduct": {
      const id = positiveId(body.id, "معرّف المنتج");
      const packs = await dbRequest(env, "products?select=id,name,packItems&isPack=eq.true");
      const dependentPack = (packs || []).find(pack => Number(pack.id) !== id && Array.isArray(pack.packItems) && pack.packItems.some(item => Number(item.id) === id));
      if (dependentPack) return fail("لا يمكن حذف هذا المنتج لأنه مكوّن داخل باقة: " + cleanText(dependentPack.name, 120, "اسم الباقة"), 409);
      if (await productHasOrderHistory(env, id)) return fail("لا يمكن حذف منتج مرتبط بطلبات سابقة حفاظاً على سجل الطلبات والمخزون. عطّله أو أخفه بدلاً من حذفه.", 409);
      await deleteRow(env, "products", id);
      return json({ success: true });
    }
    case "adminSetCustomerFlags": {
      const id = positiveId(body.id, "معرّف الزبون");
      const flags = body.flags;
      if (!flags || typeof flags !== "object" || Array.isArray(flags)) return fail("بيانات حالة الزبون غير صالحة.");
      const patch = {};
      for (const key of ["isVip","isTop","isBlocked"]) {
        if (Object.prototype.hasOwnProperty.call(flags, key)) {
          if (typeof flags[key] !== "boolean") return fail("قيمة حالة الزبون غير صالحة.");
          patch[key] = flags[key];
        }
      }
      if (!Object.keys(patch).length) return fail("لا توجد تغييرات.");
      await patchRow(env, "customers", id, patch);
      return json({ success: true });
    }
    case "adminResetCustomerPassword": {
      const id = positiveId(body.id, "customer id");
      const password = String(body.password || "");
      if (password.length < 10 || password.length > 128) return fail("Temporary password must be 10-128 characters.");
      const rows = await dbRequest(env, "customers?select=id&id=eq." + encodeURIComponent(id) + "&limit=1");
      if (!Array.isArray(rows) || !rows.length) return fail("Customer account not found.", 404);
      const passwordHash = await pbkdf2Hash(password, null, 100000, env);
      await dbRequest(env, "customers?id=eq." + encodeURIComponent(id), {
        method: "PATCH",
        headers: { "Prefer": "return=minimal" },
        body: JSON.stringify({ password: passwordHash, passwordSessionVersion: crypto.randomUUID() })
      });
      console.info("Administrator reset customer password", { customerId: id });
      return json({ success: true });
    }
    case "adminDeleteCustomer": {
      const id = positiveId(body.id, "معرّف الزبون");
      const linkedOrders = await dbRequest(env, "orders?select=id&customerId=eq." + encodeURIComponent(id) + "&limit=1");
      if (Array.isArray(linkedOrders) && linkedOrders.length) {
        return fail("لا يمكن حذف حساب زبون لديه طلبيات سابقة؛ احظر الحساب بدلاً من حذف سجلّه حفاظاً على تاريخ الطلبات.", 409);
      }
      await deleteRow(env, "customers", id);
      return json({ success: true });
    }
    case "adminReplyMessage": {
      const id = positiveId(body.id, "معرّف الرسالة");
      const reply = cleanText(body.reply, 10000, "الرد");
      if (!reply) return fail("اكتب الرد أولاً.");
      await patchRow(env, "messages", id, { reply, repliedAt: new Date().toISOString() });
      return json({ success: true });
    }
    case "adminDeleteMessage": {
      await deleteRow(env, "messages", positiveId(body.id, "معرّف الرسالة"));
      return json({ success: true });
    }
    case "adminCreateExpense": {
      const expense = body.expense;
      if (!expense || typeof expense !== "object" || Array.isArray(expense)) return fail("بيانات المصروف غير صالحة.");
      const title = cleanText(expense.title, 180, "عنوان المصروف");
      const amount = Number(expense.amount);
      if (!title || !Number.isFinite(amount) || amount < 0) return fail("تحقق من عنوان المصروف ومبلغه.");
      const row = { id: positiveId(expense.id || Date.now(), "معرّف المصروف"), title, amount, date: cleanText(expense.date || new Date().toISOString(), 80, "التاريخ") };
      const rows = await dbRequest(env, "expenses?select=id", { method: "POST", headers: { "Prefer": "return=representation" }, body: JSON.stringify(row) });
      if (!Array.isArray(rows) || !rows.length) return fail("لم يؤكد الخادم إضافة المصروف.", 409);
      return json({ success: true, expenseId: rows[0].id });
    }
    case "adminDeleteExpense": {
      await deleteRow(env, "expenses", positiveId(body.id, "معرّف المصروف"));
      return json({ success: true });
    }
    case "adminUpdateSettings": {
      const source = body.settings;
      if (!source || typeof source !== "object" || Array.isArray(source)) return fail("إعدادات المتجر غير صالحة.");
      const allowed = ["shopName","shopPhone","shopAddress","promoText","promoActive","adActive","adText","adEndTime","adImages","customPrices","manualSalesAdjustment","coupons"];
      const patch = {};
      for (const key of allowed) if (Object.prototype.hasOwnProperty.call(source, key)) patch[key] = source[key];
      if (!Object.keys(patch).length) return fail("لا توجد إعدادات للتحديث.");
      if (patch.shopName !== undefined) patch.shopName = cleanText(patch.shopName, 120, "اسم المتجر");
      if (patch.shopPhone !== undefined) patch.shopPhone = cleanText(patch.shopPhone, 40, "هاتف المتجر");
      if (patch.shopAddress !== undefined) patch.shopAddress = cleanText(patch.shopAddress, 300, "عنوان المتجر");
      if (patch.promoText !== undefined) patch.promoText = cleanText(patch.promoText, 1000, "نص العرض");
      if (patch.adText !== undefined) patch.adText = cleanText(patch.adText, 1000, "نص الإشهار");
      for (const key of ["promoActive","adActive"]) if (patch[key] !== undefined && typeof patch[key] !== "boolean") return fail("قيمة تفعيل العرض أو الإشهار غير صالحة.");
      if (patch.adImages !== undefined && (!Array.isArray(patch.adImages) || patch.adImages.length > 12 || patch.adImages.some(x => typeof x !== "string" || x.length > 900000))) return fail("صور الإشهار غير صالحة.");
      if (patch.customPrices !== undefined && (!patch.customPrices || typeof patch.customPrices !== "object" || Array.isArray(patch.customPrices) || JSON.stringify(patch.customPrices).length > 150000)) return fail("أسعار التوصيل غير صالحة.");
      if (patch.manualSalesAdjustment !== undefined && !Number.isFinite(Number(patch.manualSalesAdjustment))) return fail("تعديل المبيعات غير صالح.");
      if (patch.coupons !== undefined) {
        if (!Array.isArray(patch.coupons) || patch.coupons.length > 500) return fail("قائمة الكوبونات غير صالحة.");
        const seenCodes = new Set();
        for (const coupon of patch.coupons) {
          const code = cleanText(coupon?.code, 80, "كود الخصم").toUpperCase();
          const phone = cleanText(coupon?.phone, 40, "هاتف الكوبون");
          const discount = Number(coupon?.discount), maxUses = Number(coupon?.maxUses);
          if (!code || !phone || !Number.isFinite(discount) || discount <= 0 || discount > 100 || !Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 100000 || (coupon.active !== undefined && typeof coupon.active !== "boolean")) return fail("بيانات أحد الكوبونات غير صالحة.");
          if (seenCodes.has(code)) return fail("أكواد الخصم يجب أن تكون فريدة.");
          seenCodes.add(code);
        }
      }
      const rows = await dbRequest(env, "settings?id=eq.1&select=id", { method: "PATCH", headers: { "Prefer": "return=representation" }, body: JSON.stringify(patch) });
      if (!Array.isArray(rows) || !rows.length) return fail("لم يؤكد الخادم حفظ الإعدادات.", 409);
      return json({ success: true });
    }
    case "adminUpdateOrderTracking": {
      const id = positiveId(body.id, "معرّف الطلبية");
      const trackingNumber = cleanText(body.trackingNumber, 120, "كود التتبع");
      await patchRow(env, "orders", id, { trackingNumber });
      return json({ success: true });
    }
    case "adminRecordOrderPayment": {
      const id = positiveId(body.id, "معرّف الطلبية");
      const amount = Number(body.amount);
      if (!Number.isFinite(amount) || amount <= 0) return fail("مبلغ الدفعة غير صالح.");
      const result = await dbRequest(env, "rpc/td_record_order_payment", {
        method: "POST",
        body: JSON.stringify({ p_order_id: id, p_amount: amount })
      });
      const payment = Array.isArray(result) ? result[0] : result;
      if (!payment || payment.success !== true) return fail("تعذر تسجيل الدفعة.", 409);
      return json({ success: true, paidAmount: Number(payment.paidAmount), remainingDebt: Number(payment.remainingDebt), paymentId: payment.paymentId });
    }
    case "adminListOrderPayments": {
      const id = positiveId(body.id, "معرّف الطلبية");
      const rows = await dbRequest(env, "td_order_payments?select=id,amount,created_at,source&order_id=eq." + encodeURIComponent(id) + "&order=created_at.desc&limit=100");
      return json({ success: true, payments: Array.isArray(rows) ? rows : [] });
    }
    case "adminSetOrderPaid": {
      // Backward compatibility for cached v78 clients: translate their cumulative
      // target into an incremental ledger payment. Never overwrite the ledger total.
      const id = positiveId(body.id, "معرّف الطلبية");
      const rows = await dbRequest(env, "orders?select=id,total,paidAmount,status&id=eq." + encodeURIComponent(id) + "&limit=1");
      const order = rows?.[0];
      if (!order) return fail("الطلبية غير موجودة.", 404);
      if (order.status === "cancelled") return fail("لا يمكن تسجيل دفعة لطلبية ملغاة.", 409);
      const targetPaid = Number(body.paidAmount);
      const currentPaid = Math.max(0, Number(order.paidAmount) || 0);
      const total = Math.max(0, Number(order.total) || 0);
      if (!Number.isFinite(targetPaid) || targetPaid < 0 || targetPaid > total) return fail("مبلغ الدفع خارج النطاق.");
      if (targetPaid < currentPaid) return fail("لا يمكن تخفيض المدفوع بعد تسجيله؛ سجّل تسوية/استرجاع منفصل.", 409);
      const amount = Math.round((targetPaid - currentPaid) * 100) / 100;
      if (amount === 0) return json({ success: true, paidAmount: currentPaid, unchanged: true });
      const result = await dbRequest(env, "rpc/td_record_order_payment", {
        method: "POST",
        body: JSON.stringify({ p_order_id: id, p_amount: amount })
      });
      const payment = Array.isArray(result) ? result[0] : result;
      if (!payment || payment.success !== true) return fail("تعذر تسجيل الدفعة.", 409);
      return json({ success: true, paidAmount: Number(payment.paidAmount), remainingDebt: Number(payment.remainingDebt), paymentId: payment.paymentId });
    }
    case "adminSetOrderFreeDelivery": {
      const id = positiveId(body.id, "معرّف الطلبية");
      const rows = await dbRequest(env, "orders?select=id,itemsTotal,discount,status&id=eq." + encodeURIComponent(id) + "&limit=1");
      const order = rows?.[0];
      if (!order) return fail("الطلبية غير موجودة.", 404);
      if (order.status === "delivered" || order.status === "cancelled") return fail("لا يمكن تعديل توصيل طلبية مسلّمة أو ملغاة.", 409);
      const total = Math.max(0, Number(order.itemsTotal || 0) - Number(order.discount || 0));
      await patchRow(env, "orders", id, { deliveryPrice: 0, total });
      return json({ success: true });
    }
    case "adminSetRequestStatus": {
      const id = positiveId(body.id, "معرّف الطلب");
      const status = String(body.status || "");
      if (!["pending","fulfilled","rejected"].includes(status)) return fail("حالة الطلب غير صالحة.");
      await patchRow(env, "requests", id, { status });
      return json({ success: true });
    }
    case "adminDeleteRequest": {
      await deleteRow(env, "requests", positiveId(body.id, "معرّف الطلب"));
      return json({ success: true });
    }
    case "adminCouponUsage": {
      const usage = await dbRequest(env, "rpc/td_promo_usage_stats", { method: "POST", body: "{}" });
      return json({ success: true, usage: usage || {} });
    }
    default:
      return fail("Unknown admin mutation.", 404);
  }
}


async function adminNotifyCustomerProductAvailable(body, env) {
  const requestId = positiveId(body.requestId, "معرّف الطلب الخاص");
  const rows = await dbRequest(env, "requests?select=id,customerId,customerName,customerPhone,productName,status&id=eq." + encodeURIComponent(requestId) + "&limit=1");
  const request = rows?.[0];
  if (!request) return fail("الطلب الخاص غير موجود.", 404);
  if (request.status !== "fulfilled") return fail("يجب تلبية الطلب قبل إرسال الإشعار.", 409);
  const message = {
    id: Date.now(), customerId: request.customerId || null, name: request.customerName || "زبون",
    phone: request.customerPhone || "", text: "🎉 " + cleanText(request.productName, 180, "اسم المنتج"),
    date: new Date().toISOString(), reply: null
  };
  const inserted = await dbRequest(env, "messages?select=id", {
    method: "POST", headers: { "Prefer": "return=representation" }, body: JSON.stringify(message)
  });
  if (!Array.isArray(inserted) || !inserted.length) return fail("لم يؤكد الخادم إرسال الإشعار.", 409);
  return json({ success: true, message });
}
async function adminCreateStoreSale(body, env, request) {
  const items = body.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 100) {
    return fail("أضف منتجاً واحداً على الأقل إلى سلة البيع.");
  }

  const cleanItems = [];
  for (const item of items) {
    const id = Number(item?.id);
    const qty = Number(item?.qty);
    if (!Number.isSafeInteger(id) || id <= 0 ||
        !Number.isSafeInteger(qty) || qty <= 0 || qty > 1000) {
      return fail("أحد المنتجات أو الكميات غير صالح.");
    }
    cleanItems.push({ id, qty });
  }

  const discount = Number(body.discount || 0);
  if (!Number.isFinite(discount) || discount < 0 || discount > 100000000) {
    return fail("قيمة التخفيض غير صالحة.");
  }

  const paymentMethod = String(body.paymentMethod || "cash").trim().toLowerCase();
  if (!["cash", "transfer", "card", "other"].includes(paymentMethod)) {
    return fail("طريقة الدفع غير صالحة.");
  }

  const requestKey = String(body.requestKey || "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestKey)) {
    return fail("مفتاح عملية البيع غير صالح.");
  }

  const cleanText = (value, max) => String(value || "").trim().slice(0, max);
  const saleInput = {
    request_key: requestKey.toLowerCase(),
    items: cleanItems,
    discount,
    payment_method: paymentMethod,
    customer_name: cleanText(body.customerName, 120),
    customer_phone: cleanText(body.customerPhone, 40),
    customer_address: cleanText(body.customerAddress, 300),
    store_name: cleanText(body.storeName, 120) || "Thier Décor",
    store_phone: cleanText(body.storePhone, 40),
    store_address: cleanText(body.storeAddress, 300)
  };

  if (!env.POS_SUPABASE_URL || !env.POS_SUPABASE_SERVICE_ROLE_KEY) {
    return fail("قاعدة POS غير مهيأة. لم يتم خصم المخزون.", 503);
  }

  // Step 1: commit inventory only in the store database. This RPC must be
  // idempotent by request_key and must persist its operation in the same
  // transaction as the stock decrement.
  let stockResult;
  let stockError;
  // A deadlock or network timeout may happen after the database committed.
  // Retrying the identical request_key/payload is safe because the store ledger
  // returns the original operation instead of deducting stock a second time.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      stockResult = await dbRequest(env, "rpc/td_pos_commit_stock", {
        method: "POST",
        body: JSON.stringify({ p_sale: saleInput })
      });
      stockError = null;
      break;
    } catch (error) {
      stockError = error;
      console.error("POS stock commit attempt failed:", attempt + 1, error);
      const retryable = error instanceof TypeError ||
        /deadlock|timeout|temporar|connection|network|could not serialize|configuration changed during sale/i.test(String(error?.message || ""));
      if (!retryable || attempt >= 2) break;
      await new Promise(resolve => setTimeout(resolve, 180 * (attempt + 1)));
    }
  }
  if (stockError) {
    return fail("تعذر تأكيد خصم المخزون بعد محاولات آمنة. أعد المحاولة بنفس عملية البيع.", 409);
  }

  if (!stockResult?.ok || !stockResult.operation_id ||
      !Array.isArray(stockResult.items) || !stockResult.items.length) {
    return fail("لم يؤكد نظام المخزون عملية البيع.", 409);
  }

  // Step 2: persist the immutable invoice snapshot in the independent POS DB.
  // Retrying the same request_key must return the same invoice without
  // touching inventory again. Never fall back to the store database.
  const posPayload = {
    request_key: requestKey.toLowerCase(),
    stock_operation_id: stockResult.operation_id,
    invoice_no: null,
    items: stockResult.items,
    subtotal: stockResult.subtotal,
    discount: stockResult.discount,
    total: stockResult.total,
    payment_method: paymentMethod,
    paid_amount: stockResult.total,
    customer_name: saleInput.customer_name,
    customer_phone: saleInput.customer_phone,
    customer_address: saleInput.customer_address,
    store_name: saleInput.store_name,
    store_phone: saleInput.store_phone,
    store_address: saleInput.store_address,
    created_at: stockResult.created_at || new Date().toISOString()
  };

  try {
    const saleResult = await posDbRequest(env, "rpc/td_pos_record_sale", {
      method: "POST",
      body: JSON.stringify({ p_sale: posPayload })
    });
    if (!saleResult?.ok || !saleResult.invoice_no) {
      return json({
        success: false,
        pending: true,
        requestKey,
        error: "تم حجز/خصم المخزون، لكن لم يكتمل حفظ الفاتورة. أعد المحاولة بنفس العملية."
      }, 202);
    }
    return json({ success: true, sale: saleResult });
  } catch (error) {
    console.error("POS invoice persistence pending:", error);
    return json({
      success: false,
      pending: true,
      requestKey,
      error: "تم تأكيد المخزون، لكن قاعدة POS غير متاحة مؤقتاً. أعد المحاولة دون إنشاء عملية بيع جديدة."
    }, 202);
  }
}

async function adminListPOSSales(body, env) {
  if (!env.POS_SUPABASE_URL || !env.POS_SUPABASE_SERVICE_ROLE_KEY) {
    return fail("قاعدة POS غير مهيأة.", 503);
  }
  const requestedLimit = Number(body?.limit || 50);
  const limit = Number.isInteger(requestedLimit) ? Math.min(100, Math.max(1, requestedLimit)) : 50;
  const requestedOffset = Number(body?.offset || 0);
  const offset = Number.isSafeInteger(requestedOffset) ? Math.min(1000000, Math.max(0, requestedOffset)) : 0;
  const search = String(body?.search || "").trim().slice(0, 100)
    .replace(/[^\\p{L}\\p{N}\\s._#-]/gu, "").trim();

  // Reports use Algeria local calendar days/months, not the Worker UTC date.
  const dateParts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Algiers", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date()).filter(part => part.type !== "literal").map(part => [part.type, part.value]));
  const dayStart = new Date(dateParts.year + "-" + dateParts.month + "-" + dateParts.day + "T00:00:00+01:00");
  const monthStart = new Date(dateParts.year + "-" + dateParts.month + "-01T00:00:00+01:00");
  const weekStart = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const queryStart = new Date(Math.min(monthStart.getTime(), weekStart.getTime()));

  const select = "id,invoice_no,customer_name,customer_phone,customer_address,subtotal,discount,total,payment_method,paid_amount,created_at,store_name,store_phone,store_address,pos_sale_items(id,product_id,product_name,quantity,unit_price,unit_cost,line_total,is_pack,pack_snapshot)";
  const pageParams = new URLSearchParams({
    select,
    order: "created_at.desc",
    limit: String(limit + 1),
    offset: String(offset)
  });
  if (search) {
    const term = search.replace(/[\\s]+/g, " ");
    const pattern = "*" + term + "*";
    pageParams.set("or", "(invoice_no.ilike." + pattern + ",customer_name.ilike." + pattern + ",customer_phone.ilike." + pattern + ")");
  }
  const pageRows = await posDbRequest(env, "pos_sales?" + pageParams.toString());
  const page = Array.isArray(pageRows) ? pageRows : [];
  const hasMore = page.length > limit;
  const sales = hasMore ? page.slice(0, limit) : page;

  // Keep the dashboard totals independent from the current search/page.
  // The reporting window is bounded to the current month / rolling week.
  const summaryParams = new URLSearchParams({
    select,
    created_at: "gte." + queryStart.toISOString(),
    order: "created_at.desc",
    limit: "1000"
  });
  const summaryRows = await posDbRequest(env, "pos_sales?" + summaryParams.toString());
  const allSales = Array.isArray(summaryRows) ? summaryRows : [];
  const now = Date.now();
  const dayMs = dayStart.getTime();
  const weekMs = now - 7 * 24 * 60 * 60 * 1000;
  const monthMs = monthStart.getTime();
  const summary = {
    today: { count: 0, sales: 0, profit: 0 },
    week: { count: 0, sales: 0, profit: 0 },
    month: { count: 0, sales: 0, profit: 0 }
  };
  for (const sale of allSales) {
    const stamp = Date.parse(sale.created_at || "");
    if (!Number.isFinite(stamp)) continue;
    const saleTotal = Number(sale.total) || 0;
    const discount = Number(sale.discount) || 0;
    const itemMargin = (Array.isArray(sale.pos_sale_items) ? sale.pos_sale_items : []).reduce((sum, item) =>
      sum + ((Number(item.unit_price) || 0) - (Number(item.unit_cost) || 0)) * (Number(item.quantity) || 0), 0);
    const profit = itemMargin - discount;
    for (const [key, since] of [["today", dayMs], ["week", weekMs], ["month", monthMs]]) {
      if (stamp >= since) {
        summary[key].count++;
        summary[key].sales += saleTotal;
        summary[key].profit += profit;
      }
    }
  }
  return json({ success: true, sales, summary, limit, offset, hasMore });
}

async function adminGetPOSSaleInvoice(body, env) {
  if (!env.POS_SUPABASE_URL || !env.POS_SUPABASE_SERVICE_ROLE_KEY) {
    return fail("قاعدة POS غير مهيأة.", 503);
  }
  const id = String(body?.id || "").trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return fail("معرّف الفاتورة غير صالح.", 400);
  }
  const params = new URLSearchParams({
    select: "id,invoice_no,customer_name,customer_phone,customer_address,subtotal,discount,total,payment_method,paid_amount,created_at,store_name,store_phone,store_address,pos_sale_items(id,product_id,product_name,quantity,unit_price,unit_cost,line_total,is_pack,pack_snapshot)",
    id: "eq." + id,
    limit: "1"
  });
  const rows = await posDbRequest(env, "pos_sales?" + params.toString());
  if (!Array.isArray(rows) || !rows.length) return fail("الفاتورة غير موجودة.", 404);
  return json({ success: true, sale: rows[0] });
}

async function adminRecoverPendingStoreSales(body, env) {
  if (!env.POS_SUPABASE_URL || !env.POS_SUPABASE_SERVICE_ROLE_KEY) {
    return fail("قاعدة POS غير مهيأة.", 503);
  }

  // Keyset pagination prevents older orphaned invoices from being hidden by
  // a fixed latest-500 window. The caller persists this cursor between runs.
  const cursor = body?.cursor || null;
  if (cursor && (
    typeof cursor !== "object" ||
    !Number.isFinite(Date.parse(cursor.created_at || "")) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(cursor.operation_id || ""))
  )) return fail("مؤشر استعادة الفواتير غير صالح.", 400);

  let cursorFilter = "";
  if (cursor) {
    const stamp = encodeURIComponent(cursor.created_at);
    cursorFilter = "&or=(created_at.gt." + stamp +
      ",and(created_at.eq." + stamp + ",operation_id.gt." + cursor.operation_id + "))";
  }
  const operations = await dbRequest(
    env,
    "td_pos_stock_operations?select=operation_id,request_key,request_payload,canonical_items,subtotal,discount,total,created_at&order=created_at.asc,operation_id.asc&limit=500" + cursorFilter
  );
  const rows = Array.isArray(operations) ? operations : [];
  if (!rows.length) return json({ success: true, recovered: [], pending: 0, done: true, nextCursor: null, scanned: 0 });

  const operationIds = rows.map(row => row.operation_id).filter(Boolean);
  const recorded = new Set();
  for (let offset = 0; offset < operationIds.length; offset += 100) {
    const batch = operationIds.slice(offset, offset + 100);
    const existing = await posDbRequest(
      env,
      "pos_sales?select=stock_operation_id&stock_operation_id=in.(" + batch.join(",") + ")"
    );
    for (const row of (Array.isArray(existing) ? existing : [])) {
      recorded.add(String(row.stock_operation_id));
    }
  }

  const recovered = [];
  let lastScanned = cursor;
  let blocked = false;
  let processedOrphans = 0;

  for (const operation of rows) {
    if (!operation.operation_id || !operation.request_key) {
      blocked = true;
      break;
    }

    if (!recorded.has(String(operation.operation_id))) {
      const original = operation.request_payload || {};
      const payload = {
        request_key: operation.request_key,
        stock_operation_id: operation.operation_id,
        invoice_no: null,
        items: operation.canonical_items,
        subtotal: operation.subtotal,
        discount: operation.discount,
        total: operation.total,
        payment_method: original.payment_method || "cash",
        paid_amount: operation.total,
        customer_name: original.customer_name || "",
        customer_phone: original.customer_phone || "",
        customer_address: original.customer_address || "",
        store_name: original.store_name || "Thier Décor",
        store_phone: original.store_phone || "",
        store_address: original.store_address || "",
        created_at: operation.created_at
      };
      try {
        const result = await posDbRequest(env, "rpc/td_pos_record_sale", {
          method: "POST",
          body: JSON.stringify({ p_sale: payload })
        });
        if (!result?.ok || !result.invoice_no) {
          blocked = true;
          break;
        }
        recovered.push({ invoice_no: result.invoice_no, operation_id: operation.operation_id });
        processedOrphans++;
      } catch (error) {
        console.error("POS pending invoice recovery failed:", operation.operation_id, error);
        blocked = true;
        break;
      }
    }

    lastScanned = { created_at: operation.created_at, operation_id: operation.operation_id };
    if (processedOrphans >= 50) break;
  }

  const done = !blocked && processedOrphans < 50 && rows.length < 500;
  return json({
    success: true,
    recovered,
    pending: blocked ? 1 : 0,
    blocked,
    done,
    nextCursor: done ? null : lastScanned,
    scanned: rows.length
  });
}
async function adminDeleteOrder(body, env) {
  const id = positiveId(body.id, "معرّف الطلبية");
  const result = await dbRequest(env, "rpc/td_admin_delete_order", { method: "POST", body: JSON.stringify({ p_order_id: id }) });
  if (!result?.ok) return fail("تعذر حذف الطلبية أو استعادة المخزون بأمان.", 409);
  return json({ success: true, orderId: id });
}
async function adminEditOrder(body, env) {
  const id = positiveId(body.id, "معرّف الطلبية");
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100) return fail("قائمة منتجات الطلبية غير صالحة.");
  const result = await dbRequest(env, "rpc/td_admin_edit_order", {
    method: "POST", body: JSON.stringify({ p_order_id: id, p_items: body.items })
  });
  if (!result?.ok) return fail("تعذر تعديل الطلبية والمخزون ضمن معاملة واحدة.", 409);
  const rows = await dbRequest(env, "orders?select=*&id=eq." + encodeURIComponent(id) + "&limit=1");
  if (!rows?.length) return fail("تعذر قراءة الطلبية بعد التعديل.", 404);
  return json({ success: true, order: rows[0] });
}
async function adminVisitStats(env) {
  const stats = await dbRequest(env, "rpc/td_get_visit_stats", { method: "POST", body: "{}" });
  return json({ success: true, visits: stats || {} });
}
async function hmacSha256Hex(secret, value) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value));
  return [...new Uint8Array(signature)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function recordVisit(request, body, env) {
  const path = cleanText(body.path || '/', 240, 'مسار الصفحة').replace(/[^a-zA-Z0-9\/_?=&.-]/g, '').slice(0, 240) || '/';
  const sessionKey = cleanText(body.sessionKey, 80, 'معرّف الجلسة');
  if (!/^[a-f0-9-]{24,80}$/i.test(sessionKey)) return fail('معرّف جلسة الزيارة غير صالح.');
  if (!env.VISIT_RATE_SECRET) return fail('Visit tracking is not configured.', 503);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const ipHash = await hmacSha256Hex(env.VISIT_RATE_SECRET, ip);
  const result = await dbRequest(env, 'rpc/td_record_visit_safe', {
    method: 'POST', body: JSON.stringify({ p_path: path, p_session_key: sessionKey, p_ip_hash: ipHash })
  });
  return json({ success: true, recorded: result?.recorded === true });
}

/* ---------------- PRODUCT IMAGE STORAGE (R2) ---------------- */
async function handleProductImageUpload(request, env) {
  try {
    if (request.method !== "POST") return fail("Method not allowed.", 405);
    if (!env.IMAGES_BUCKET) return fail("R2 image storage is not configured.", 503);

    const isAdmin = await verifyFirebaseAdmin(request, env);
    if (!isAdmin) return fail("غير مصرح لك بتنفيذ هذا الإجراء.", 401);

    const contentType = String(request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    if (contentType !== "image/jpeg") return fail("صيغة الصورة غير مدعومة؛ أرسل صورة JPG فقط.", 415);

    const maxBytes = 512 * 1024;
    const declaredLength = Number(request.headers.get("Content-Length") || 0);
    if (declaredLength > maxBytes) return fail("حجم الصورة يتجاوز 512 كيلوبايت.", 413);

    const bytes = await request.arrayBuffer();
    if (!bytes.byteLength || bytes.byteLength > maxBytes) {
      return fail("حجم الصورة غير صالح أو يتجاوز 512 كيلوبايت.", 413);
    }

    // Validate the actual JPEG signature; Content-Type alone can be spoofed.
    const header = new Uint8Array(bytes, 0, Math.min(3, bytes.byteLength));
    if (header.length !== 3 || header[0] !== 0xff || header[1] !== 0xd8 || header[2] !== 0xff) {
      return fail("محتوى الملف ليس صورة JPEG صالحة.", 415);
    }

    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const key = bytesToHex(new Uint8Array(digest)) + ".jpg";
    await env.IMAGES_BUCKET.put(key, bytes, {
      httpMetadata: {
        contentType: "image/jpeg",
        cacheControl: "public, max-age=31536000, immutable"
      }
    });

    return json({
      success: true,
      url: "https://images.thierdecor.com/" + key
    });
  } catch (error) {
    console.error("R2 product image upload failed:", error);
    return fail("تعذر رفع الصورة إلى التخزين حالياً. حاول مجدداً.", 500);
  }
}


/* ---------------- LEGACY PRODUCT IMAGE MIGRATION (NON-DESTRUCTIVE) ---------------- */
async function adminMigrateLegacyImages(body, env) {
  if (!env.IMAGES_BUCKET) return fail("R2 image storage is not configured.", 503);

  const requestedLimit = Number(body.limit ?? 1);
  const limit = Number.isInteger(requestedLimit) ? Math.max(1, Math.min(2, requestedLimit)) : 0;
  if (!limit) return fail("حجم الدفعة غير صالح؛ الحد الأقصى صورتان لمنتجين في كل تشغيل.");

  const cursor = body.cursor == null || body.cursor === "" ? null : String(body.cursor);
  if (cursor !== null && !/^\d{1,20}$/.test(cursor)) return fail("مؤشر المتابعة غير صالح.");

  const path = "products?select=id,images,image_urls&order=id.asc&limit=" + limit +
    (cursor === null ? "" : "&id=gt." + encodeURIComponent(cursor));
  const rows = await dbRequest(env, path);
  const products = Array.isArray(rows) ? rows : [];
  const result = {
    success: true, scanned: products.length, migrated: 0, skipped: 0, failed: 0,
    nextCursor: products.length ? String(products[products.length - 1].id) : cursor,
    hasMore: products.length === limit, errors: []
  };

  for (const product of products) {
    const id = String(product.id);
    const existingUrls = Array.isArray(product.image_urls) ? product.image_urls : [];
    if (existingUrls.length) { result.skipped++; continue; }
    const legacyImages = Array.isArray(product.images) ? product.images : [];
    if (!legacyImages.length) { result.skipped++; continue; }

    try {
      if (legacyImages.length > 12) throw new Error("عدد الصور يتجاوز الحد المسموح.");
      const migratedUrls = [];
      for (const source of legacyImages) {
        if (typeof source !== "string") throw new Error("بيانات صورة قديمة غير صالحة.");
        const match = source.match(/^data:image\/jpeg;base64,([a-z0-9+/]+={0,2})$/i);
        if (!match) throw new Error("الصورة ليست JPEG بصيغة Base64 مدعومة.");
        let binary;
        try { binary = atob(match[1]); }
        catch (_) { throw new Error("ترميز Base64 للصورة غير صالح."); }
        if (!binary.length || binary.length > 1024 * 1024) throw new Error("حجم الصورة يتجاوز 1 ميغابايت أو فارغ.");

        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
          throw new Error("محتوى الصورة لا يطابق توقيع JPEG.");
        }

        const digest = await crypto.subtle.digest("SHA-256", bytes);
        const key = bytesToHex(new Uint8Array(digest)) + ".jpg";
        await env.IMAGES_BUCKET.put(key, bytes, {
          httpMetadata: { contentType: "image/jpeg", cacheControl: "public, max-age=31536000, immutable" }
        });
        migratedUrls.push("https://images.thierdecor.com/" + key);
      }

      // Use a database-side conditional update because PostgreSQL json has no
      // equality operator. The RPC casts the current value to jsonb and updates
      // only when image_urls is SQL NULL or an empty JSON array.
      const updated = await dbRequest(env, "rpc/td_set_product_image_urls_if_empty", {
        method: "POST",
        body: JSON.stringify({ p_product_id: id, p_image_urls: migratedUrls })
      });
      if (!Array.isArray(updated) || !updated.length) {
        result.skipped++;
        continue;
      }
      result.migrated++;
    } catch (error) {
      result.failed++;
      if (result.errors.length < 10) result.errors.push({
        productId: id, reason: String(error?.message || "تعذر نقل الصور.")
      });
    }
  }
  return json(result);
}

/* ---------------- MAIN ROUTER ---------------- */

async function handleRequest(request, env) {
    if (!isAllowedOrigin(request, env)) return fail("Origin not allowed.", 403);
    if (request.method === "OPTIONS") return new Response(null, { status: 204 });

    const requestUrl = new URL(request.url);
    if (requestUrl.pathname === "/images/upload") {
      return await handleProductImageUpload(request, env);
    }

    if (request.method === "GET" && requestUrl.pathname === "/public/settings") {
      try { return await cachedPublicSettings(request, env); }
      catch (error) {
        console.error("Public settings read failed:", error);
        return fail("تعذر جلب إعدادات المتجر حالياً.", 503);
      }
    }

    if (request.method === "GET" && requestUrl.pathname === "/public/storefront") {
      try { return await cachedPublicStorefront(request, env); }
      catch (error) {
        console.error("Public storefront read failed:", error);
        return fail("تعذر جلب واجهة المتجر حالياً.", 503);
      }
    }

    if (request.method === "GET" && requestUrl.pathname === "/public/catalog") {
      try { return await cachedPublicCatalog(request, env); }
      catch (error) {
        console.error("Public catalog read failed:", error);
        return fail("تعذر جلب المنتجات المميزة حالياً.", 503);
      }
    }

    if (request.method !== "POST") {
      return fail("Method not allowed.", 405);
    }

    let body;

    try {
      body = await request.json();
    } catch (_) {
      return fail("Invalid JSON body.");
    }

    const action = String(body.action || "");

    try {
      switch (action) {
        case "health":
          return json({ success: true, service: "thier-decor-api-v2", version: 2 });

        case "publicSettings":
          return await publicSettings(env);

        case "customerLogin":
          return await customerLogin(request, body, env);

        case "customerRefreshSession":
          return await customerRefreshSession(request, env);

        case "customerRegister":
          return await customerRegister(request, body, env);

        case "customerData":
          return await customerData(request, env);

        case "customerCheckPromo":
          return await customerCheckPromo(request, body, env);

        case "createOrder":
          return await createCustomerOrder(request, body, env);

        case "customerResetPassword":
          return await customerResetPassword(request, body, env);

        case "updateCustomerProfile":
          return await updateCustomerProfile(request, body, env);

        case "customerUpdateWishlist":
          return await customerUpdateWishlist(request, body, env);

        case "customerAddReview":
          return await customerAddReview(request, body, env);

        case "customerCreateRequest":
          return await customerCreateRequest(request, body, env);

        case "customerSendMessage":
          return await customerSendMessage(request, body, env);

        case "customerConfirmReceipt":
          return await customerConfirmReceipt(request, body, env);

        case "recordVisit":
          return await recordVisit(request, body, env);

        case "listOrders":
        case "adminListProducts":
        case "listAdminData":
        case "updateOrderStatus":
        case "adminUpsertProduct":
        case "adminDeleteProduct":
        case "adminSetCustomerFlags":
        case "adminResetCustomerPassword":
        case "adminDeleteCustomer":
        case "adminReplyMessage":
        case "adminDeleteMessage":
        case "adminCreateExpense":
        case "adminDeleteExpense":
        case "adminUpdateSettings":
        case "adminUpdateOrderTracking":
        case "adminSetOrderPaid":
        case "adminRecordOrderPayment":
        case "adminListOrderPayments":
        case "adminSetOrderFreeDelivery":
        case "adminSetRequestStatus":
        case "adminDeleteRequest":
        case "adminCouponUsage":
        case "adminMigrateLegacyImages":
        case "adminNotifyCustomerProductAvailable":
        case "adminCreateStoreSale":
        case "adminListPOSSales":
        case "adminGetPOSSaleInvoice":
        case "adminRecoverPendingStoreSales":
        case "adminDeleteOrder":
        case "adminEditOrder":
        case "adminVisitStats": {
          const isAdmin = await verifyFirebaseAdmin(request, env);
          if (!isAdmin) return fail("غير مصرح لك بتنفيذ هذا الإجراء.", 401);
          if (action === "listOrders") return await listOrders(env);
          if (action === "adminListProducts") return await listAdminProducts(env);
          if (action === "listAdminData") return await listAdminData(env);
          if (action === "updateOrderStatus") return await updateOrderStatus(body, env);
          if (action === "adminNotifyCustomerProductAvailable") return await adminNotifyCustomerProductAvailable(body, env);
          if (action === "adminCreateStoreSale") return await adminCreateStoreSale(body, env, request);
          if (action === "adminListPOSSales") return await adminListPOSSales(body, env);
          if (action === "adminGetPOSSaleInvoice") return await adminGetPOSSaleInvoice(body, env);
          if (action === "adminRecoverPendingStoreSales") return await adminRecoverPendingStoreSales(body, env);
          if (action === "adminDeleteOrder") return await adminDeleteOrder(body, env);
          if (action === "adminEditOrder") return await adminEditOrder(body, env);
          if (action === "adminVisitStats") return await adminVisitStats(env);
          if (action === "adminMigrateLegacyImages") return await adminMigrateLegacyImages(body, env);
          return await adminMutation(action, body, env);
        }

        default:
          return fail("Unknown action.", 404);
      }
    } catch (error) {
      console.error("Worker error:", error);

      return fail(
        "حدث خطأ داخلي في الخادم. يرجى المحاولة لاحقاً.",
        500
      );
    }
}

export default {
  async fetch(request, env) {
    const response = await handleRequest(request, env);
    return withCors(response, request, env);
  }
};