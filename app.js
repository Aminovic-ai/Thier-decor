const K = { products: 'td_prod', orders: 'td_ord', expenses: 'td_exp', settings: 'td_set', customers: 'td_cust', session: 'td_sess', cart: 'td_cart', lang: 'td_lang', messages: 'td_msg', requests: 'td_req', wishlist: 'td_wish' };

// Admin-only orders are fetched through the authenticated Cloudflare Worker.
// New unified API Worker. The legacy thier-decor-admin-api Worker remains untouched.
// Public service endpoints and identifiers are centralized in td-config.js.
const TD_RUNTIME_CONFIG = window.TD_CONFIG || {};
const TD_ADMIN_API_URL = String(TD_RUNTIME_CONFIG.apiUrl || '').trim();
const TD_CUSTOMER_API_URL = TD_ADMIN_API_URL;
window.TD_API_URL = TD_ADMIN_API_URL;
const TD_ADMIN_UID = String(TD_RUNTIME_CONFIG.adminUid || '');

function ensureApiConfigured() {
    if (TD_ADMIN_API_URL) return;
    throw new Error(state?.currentLang === 'fr'
        ? 'Les services du magasin ne sont pas encore configurés.'
        : 'لم يتم ربط خدمات المتجر الجديدة بعد.');
}

// Customer login is verified server-side so the public browser does not need SELECT access to customers.
async function callCustomerLoginWorker(phone, password) {
    ensureApiConfigured();
    const response = await fetch(TD_CUSTOMER_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'customerLogin', phone: String(phone || '').trim(), password: String(password || '') }),
        cache: 'no-store'
    });
    let result;
    try { result = await response.json(); }
    catch (_) { throw new Error(state.currentLang === 'fr' ? 'Réponse invalide du serveur.' : 'ردّ الخادم غير صالح.'); }
    if (!response.ok || result?.success !== true || !result.customer || !result.token) {
        const message = result?.error || (state.currentLang === 'fr' ? 'Connexion impossible.' : 'تعذر تسجيل الدخول.');
        throw new Error(message);
    }
    return { customer: result.customer, token: result.token };
}

// Decode only the expiry claim; token authenticity is always checked by the Worker.
function getCustomerTokenExpiry(token) {
    try {
        const body = String(token || '').split('.')[0];
        if (!body) return 0;
        let encoded = body.replace(/-/g, '+').replace(/_/g, '/');
        while (encoded.length % 4) encoded += '=';
        const payload = JSON.parse(atob(encoded));
        return Number(payload.exp) || 0;
    } catch (_) {
        return 0;
    }
}

function customerSessionExpiredError() {
    const error = new Error(state.currentLang === 'fr'
        ? 'Votre session a expiré. Reconnectez-vous pour continuer.'
        : 'انتهت جلسة الدخول. سجّل الدخول مجدداً للمتابعة.');
    error.code = 'CUSTOMER_SESSION_EXPIRED';
    return error;
}

// Rolling renewal: 90-day signed sessions are renewed once 30 days or less remain.
async function ensureFreshCustomerSession() {
    const session = state.session;
    if (!session || session.role !== 'customer') return null;
    const token = session.customerToken;
    const expiry = getCustomerTokenExpiry(token);
    const now = Math.floor(Date.now() / 1000);
    if (!token || !expiry || expiry <= now) throw customerSessionExpiredError();
    if (expiry - now > 30 * 24 * 60 * 60) return token;

    ensureApiConfigured();
    const response = await fetch(TD_CUSTOMER_API_URL, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'customerRefreshSession' }),
        cache: 'no-store'
    });
    const result = await response.json().catch(() => null);
    if (response.status === 401 || response.status === 403) throw customerSessionExpiredError();
    if (!response.ok || result?.success !== true || !result.token) {
        throw new Error(result?.error || (state.currentLang === 'fr'
            ? 'Impossible de renouveler la session. Réessayez.'
            : 'تعذر تجديد الجلسة. حاول مجدداً.'));
    }
    // Persist the renewed token immediately so page reloads and in-app browsers
    // continue with the same valid session.
    state.session.customerToken = result.token;
    save(K.session, state.session);
    return result.token;
}

function reopenCustomerLoginAfterExpiry(resumeCheckout = false) {
    state.session = null;
    save(K.session, null);
    updateUIBasedOnSession();
    if (resumeCheckout) pendingCheckout = true;
    openCustomerAuthModal();
    toast(state.currentLang === 'fr'
        ? 'Votre session a expiré. Connectez-vous à nouveau ; votre panier est conservé.'
        : 'انتهت الجلسة. سجّل الدخول مجدداً؛ سلتك محفوظة.', 'error');
}

async function fetchCustomerDataViaWorker(token) {
    ensureApiConfigured();
    if (!token) throw customerSessionExpiredError();
    const activeToken = state.session?.role === 'customer' ? await ensureFreshCustomerSession() : token;
    const response = await fetch(TD_CUSTOMER_API_URL, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${activeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'customerData' }),
        cache: 'no-store'
    });
    let result;
    try { result = await response.json(); }
    catch (_) { throw new Error(state.currentLang === 'fr' ? 'Réponse client invalide.' : 'ردّ خادم الزبون غير صالح.'); }
    if (response.status === 401 || response.status === 403) throw customerSessionExpiredError();
    if (!response.ok || result?.success !== true) throw new Error(result?.error || (state.currentLang === 'fr' ? 'Impossible de charger vos données.' : 'تعذر جلب بياناتك.'));
    return result;
}


async function callCustomerWorker(action, payload = {}) {
    ensureApiConfigured();
    const token = state.session?.role === 'customer' ? await ensureFreshCustomerSession() : null;
    if (state.session?.role === 'customer' && !token) throw customerSessionExpiredError();
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await fetch(TD_CUSTOMER_API_URL, { method: 'POST', headers, body: JSON.stringify({ action, ...payload }), cache: 'no-store' });
    let result;
    try { result = await response.json(); } catch (_) { throw new Error(state.currentLang === 'fr' ? 'Réponse serveur invalide.' : 'ردّ الخادم غير صالح.'); }
    if (response.status === 401 || response.status === 403) throw customerSessionExpiredError();
    if (!response.ok || result?.success !== true) throw new Error(result?.error || (state.currentLang === 'fr' ? 'Opération impossible.' : 'تعذر تنفيذ العملية.'));
    return result;
}

async function callAdminWorker(action, payload = {}) {
    ensureApiConfigured();
    if (!window.firebaseReady || typeof firebase === 'undefined' || !firebase.auth) {
        throw new Error(state.currentLang === 'fr' ? 'La session Firebase administrateur est indisponible.' : 'جلسة Firebase الخاصة بالمسؤول غير متاحة.');
    }
    const user = firebase.auth().currentUser;
    if (!user || user.uid !== TD_ADMIN_UID) {
        throw new Error(state.currentLang === 'fr' ? 'Accès administrateur refusé.' : 'تم رفض صلاحية المسؤول.');
    }
    const idToken = await user.getIdToken();
    const response = await fetch(TD_ADMIN_API_URL, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${idToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...payload }),
        cache: 'no-store'
    });
    let result;
    try { result = await response.json(); }
    catch (_) { throw new Error(state.currentLang === 'fr' ? 'Réponse invalide du serveur administrateur.' : 'ردّ خادم الإدارة غير صالح.'); }
    const pendingAccepted = response.status === 202 && result?.pending === true;
    if ((!response.ok && !pendingAccepted) || (result?.success !== true && !pendingAccepted)) {
        const message = result?.error || (state.currentLang === 'fr' ? 'La requête administrateur a échoué.' : 'فشل طلب الإدارة.');
        throw new Error(message);
    }
    return result;
}

window.callAdminWorker = callAdminWorker;

async function fetchAdminOrdersViaWorker() {
    const result = await callAdminWorker('listOrders');
    if (!Array.isArray(result.orders)) throw new Error(state.currentLang === 'fr' ? 'Réponse des commandes invalide.' : 'بيانات الطلبيات المستلمة غير صالحة.');
    return result.orders;
}

async function fetchAdminDataViaWorker() {
    const result = await callAdminWorker('listAdminData');
    if (!result.data || typeof result.data !== 'object') throw new Error(state.currentLang === 'fr' ? 'Réponse des données administrateur invalide.' : 'بيانات الإدارة المستلمة غير صالحة.');
    return result.data;
}

let pendingFeaturedCatalogFromStorefront = null;

async function fetchPublicSettingsViaWorker({ includeFeaturedCatalog = false } = {}) {
    ensureApiConfigured();
    pendingFeaturedCatalogFromStorefront = null;
    const route = includeFeaturedCatalog ? '/public/storefront' : '/public/settings';
    const endpoint = TD_ADMIN_API_URL.replace(/\/+$/, '') + route;
    const response = await fetch(endpoint, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        cache: 'default'
    });
    let result;
    try { result = await response.json(); }
    catch (_) { throw new Error(state.currentLang === 'fr' ? 'Réponse des paramètres invalide.' : 'ردّ إعدادات المتجر غير صالح.'); }
    if (!response.ok || result?.success !== true || !result.settings || typeof result.settings !== 'object') {
        throw new Error(result?.error || (state.currentLang === 'fr' ? 'Impossible de charger les paramètres.' : 'تعذر جلب إعدادات المتجر.'));
    }
    if (includeFeaturedCatalog) {
        if (!Array.isArray(result.products)) throw new Error(state.currentLang === 'fr' ? 'Catalogue vedette invalide.' : 'قائمة المنتجات المميزة غير صالحة.');
        pendingFeaturedCatalogFromStorefront = result.products;
    }
    return result.settings;
}

async function fetchPublicCatalogViaWorker({ all = false, limit = null, offset = null, page = false } = {}) {
    ensureApiConfigured();
    const endpoint = new URL(TD_ADMIN_API_URL.replace(/\/+$/, '') + '/public/catalog');
    if (all) endpoint.searchParams.set('all', '1');
    if (page) {
        endpoint.searchParams.set('limit', String(limit ?? 40));
        endpoint.searchParams.set('offset', String(offset ?? 0));
    }
    const headers = { 'Accept': 'application/json' };
    if (all) {
        const token = state.session?.role === 'customer' ? await ensureFreshCustomerSession() : null;
        if (!token) throw customerSessionExpiredError();
        headers.Authorization = 'Bearer ' + token;
    }
    const response = await fetch(endpoint.toString(), {
        method: 'GET',
        headers,
        cache: all ? 'no-store' : 'default'
    });
    let result;
    try { result = await response.json(); }
    catch (_) { throw new Error(state.currentLang === 'fr' ? 'Réponse du catalogue invalide.' : 'ردّ قائمة المنتجات غير صالح.'); }
    if (!response.ok || result?.success !== true || !Array.isArray(result.products)) {
        throw new Error(result?.error || (state.currentLang === 'fr' ? 'Impossible de charger le catalogue.' : 'تعذر جلب قائمة المنتجات.'));
    }
    if (page) {
        if (!result.pagination || !Number.isSafeInteger(Number(result.pagination.nextOffset)) ||
            typeof result.pagination.hasMore !== 'boolean') {
            throw new Error(state.currentLang === 'fr' ? 'Pagination du catalogue invalide.' : 'بيانات تقسيم المنتجات غير صالحة.');
        }
        return { products: result.products, pagination: result.pagination };
    }
    return result.products;
}

function fetchPublicFeaturedProductsViaWorker() {
    if (Array.isArray(pendingFeaturedCatalogFromStorefront)) {
        const products = pendingFeaturedCatalogFromStorefront;
        pendingFeaturedCatalogFromStorefront = null;
        return Promise.resolve(products);
    }
    return fetchPublicCatalogViaWorker();
}

async function fetchAdminProductsViaWorker() {
    const result = await callAdminWorker('adminListProducts');
    if (!Array.isArray(result.products)) throw new Error(state.currentLang === 'fr' ? 'Réponse des produits administrateur invalide.' : 'بيانات منتجات الإدارة غير صالحة.');
    return result.products;
}

function fetchPublicCustomerCatalogPageViaWorker(offset = 0) {
    return fetchPublicCatalogViaWorker({ all: true, limit: 40, offset, page: true });
}
function fetchPublicCustomerCatalogViaWorker() {
    return fetchPublicCatalogViaWorker({ all: true });
}

function sanitizePublicCatalogFallback(products) {
    return (Array.isArray(products) ? products : []).map(product => {
        const { cost, images, ...publicProduct } = product || {};
        return publicProduct;
    });
}

let state = { products: [], orders: [], expenses: [], customers: [], messages: [], requests: [], session: null, cart: [], wishlist: [], currentLang: 'ar', settings: { shopName: 'Thier Décor', shopPhone: '', promoText: '', promoActive: false, customPrices: {}, manualSalesAdjustment: 0, adActive: false, adImages: [], adText: '', adEndTime: '', coupons: [] } };
window.state = state;
let currentCategory = 'all'; let currentOrderFilter = 'all'; let tempUploadedImages = []; let currentAuthMode = 'login'; let pendingCheckout = false;
let tempAdImages = []; let adSliderInterval = null; let currentAdIndex = 0; let appliedCoupon = null; let lastKnownOrderId = null; let lastKnownMessageId = null; let orderSubmitting = false;
// Stock changes made while editing an order are drafts until Save is pressed.
window.pendingStockDelta = new Map();
let editingOrderOriginal = null;

function playNotificationSound() {
    try {
        const audio = new Audio('https://actions.google.com/sounds/v1/alarms/beep_short.ogg');
        audio.volume = 0.5; audio.play().catch(e => console.log('المتصفح منع الصوت:', e));
        if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
    } catch (e) {}
}
// Ask for notification permission only after the customer explicitly enables notifications.
// Never trigger a browser permission prompt automatically on page load.

const save = (key, val) => {
    try {
        // Never persist customer password hashes or recovery PINs in browser storage.
        // Product images are fetched live from Supabase/R2; do not duplicate large
        // legacy Base64 payloads in localStorage (the browser quota is very small).
        let safeVal = val;
        if (key === K.customers && Array.isArray(val)) {
            safeVal = val.map(customer => {
                const copy = { ...customer };
                delete copy.password;
                delete copy.recoveryPin;
                return copy;
            });
        } else if (key === K.products && Array.isArray(val)) {
            safeVal = val.map(product => {
                const copy = { ...product };
                if (Array.isArray(copy.images)) {
                    copy.images = copy.images.filter(image =>
                        typeof image === 'string' && !/^data:image\//i.test(image)
                    );
                }
                return copy;
            });
        }
        localStorage.setItem(key, JSON.stringify(safeVal));
    } catch (e) {
        // Cache failures must never affect live data already loaded into application state.
        console.warn('Local cache save failed:', e);
    }
};
const load = (key, def) => { try { const d = localStorage.getItem(key); return d ? JSON.parse(d) : def; } catch (e) { return def; } };
const esc = (s) => s ? String(s).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[m]) : '';
const fmtMoney = (amt) => (Number(amt) || 0).toLocaleString('fr-FR') + (state.currentLang === 'ar' ? ' دج' : ' DA');

function toast(msg, type = 'success') {
    const t = document.getElementById('toast');
    if (!t) return;
    t.textContent = msg; t.className = 'toast show ' + (type === 'error' ? 'error' : '');
    setTimeout(() => t.className = 'toast', 3000);
}
window.toast = toast;

const i18n = {
    ar: {
        customer_intro: "مساحتك الخاصة لمتابعة مشترياتك وإدارة حسابك بسهولة", customer_welcome_desc: "كل ما تحتاجه لتجربة تسوق أسهل، في مكان واحد", welcome_back: "أهلاً بعودتك", rewards_label: "مكافآت ثير ديكور", account_settings: "إعدادات الحساب", customer_space: "مساحتي · THIER DÉCOR", customer_profile_hint: "تأكد من صحة معلوماتك حتى تصلك طلباتك بسهولة", customer_help_text: "تحتاج إلى مساعدة؟ يمكنك مراسلة فريق المتجر من قسم رسائلي",

        delivery_method: "طريقة التوصيل", courier_company: "شركة التوصيل", delivery_type: "نوع التوصيل", home_delivery: "التوصيل للمنزل", office_delivery: "التوصيل للمكتب", no_offices: "لا توجد نقاط استلام مسجلة لهذه الولاية", yalidine_network: "Yalidine / Guepex", yalidine_prices_title: "أسعار التوصيل Yalidine / Guepex (58 ولاية)", yalidine_prices_note: "اترك الحقل فارغًا لاستخدام السعر الافتراضي، أو أدخل السعر الذي تريده بالدينار.", save_yalidine_prices: "حفظ أسعار Yalidine / Guepex", tagline: "تسوق أونلاين", my_account: "حسابي", cart: "السلة", home: "الرئيسية", my_orders: "طلباتي", my_messages: "رسائلي", my_requests: "طلباتي الخاصة", settings: "إعداداتي",
        hero_title: "عروض الموسم", hero_desc: "أفضل المنتجات وتوصيل لكل الولايات", available_products: "المنتجات", categories: "الأصناف",
        cart_title: "🛒 السلة", checkout_btn: "إتمام الطلب", orders_title: "📋 طلباتي", profile_title: "👤 الملف الشخصي",
        full_name: "الاسم", phone: "الهاتف", address: "العنوان", save_changes: "حفظ", logout: "خروج",
        admin_title: "لوحة التحكم", login_btn: "دخول آمن", register_btn: "إنشاء حساب", back_to_shop: "العودة", return_to_visitor: "العودة لصفحة الزائر",
        admin_home: "الملخص", admin_orders: "الطلبيات", admin_products: "المنتجات", admin_out_of_stock: "المنتجات النافدة من المخزون", out_of_stock_description: "تظهر هنا المنتجات التي أصبحت كميتها صفراً أو أقل، وتتحدث القائمة مع تحديث بيانات المخزون.", out_of_stock_empty: "لا توجد منتجات نافدة من المخزون حالياً.", stock_label: "المخزون", admin_expenses: "المصروفات", admin_customers: "الزبائن",
        admin_messages: "الرسائل", admin_reports: "التقارير", admin_settings: "الإعدادات", admin_requests: "طلبات خاصة", show_store: "المتجر",
        capital: "رأس المال", sales: "المبيعات", expenses: "المصروفات", profit: "الربح", all: "الكل", new: "جديدة", confirmed: "مؤكدة",
        on_the_way: "في الطريق", out_for_delivery: "لحظة الاستلام", delivered: "مسلمة", cancelled: "ملغاة", confirm_receipt: "📦 تأكيد الاستلام",
        add_product: "إضافة منتج", add_expense: "إضافة مصروف", general_settings: "عام", delivery_settings: "التوصيل", shop_name: "اسم المتجر", shop_phone: "رقم هاتف المتجر", shop_address: "عنوان المتجر",
        logo_url: "رابط صورة الشعار (Logo)", admin_pass: "كلمة سر المسؤول", recovery_pin: "الرقم السري للاسترجاع", forgot_pass: "نسيت كلمة السر؟",
        address_placeholder_admin: "الجزائر العاصمة...", recovery_placeholder: "مثال: 123456", promo_text: "نص الإشهار", activate_promo: "تفعيل الإشهار",
        save_settings: "حفظ الإعدادات", wilaya: "الولاية", company: "الشركة", home_price: "سعر المنزل", desk_price: "سعر المكتب",
        save_prices: "حفظ الأسعار", delivery_note: "* ملاحظة: أي سعر تقوم بحفظه هنا سيلغي السعر الافتراضي.", add_to_cart: "أضف للسلة",
        confirm_order: "تأكيد", delivery_cost: "التوصيل:", product_name: "اسم المنتج", price: "السعر", cost: "التكلفة", quantity: "الكمية",
        category: "الصنف", images_upload: "إضافة صور من الهاتف", description: "الوصف", save: "حفظ", title: "العنوان", amount: "المبلغ",
        date: "التاريخ", password: "كلمة المرور", contact_us: "اتصل بنا / شكاوى", message_text: "نص الرسالة", send_message: "إرسال",
        tracking_code: "كود التتبع", save_and_send: "حفظ وإرسال", your_tracking_code: "كود التتبع الخاص بك", admin_replies: "ردود الإدارة ورسائلي",
        your_message: "رسالتك", admin_reply: "رد الإدارة", under_review: "قيد المراجعة...", reply_placeholder: "اكتب ردك للزبون هنا...",
        send_reply: "إرسال الرد", previous_reply: "ردك السابق", no_messages: "لا توجد رسائل حالياً", no_previous_messages: "لا توجد رسائل سابقة",
        login_to_see_messages: "سجل الدخول لرؤية رسائلك", write_message_first: "اكتب رسالتك أولاً", write_reply_first: "اكتب رداً أولاً",
        msg_sent_success: "تم إرسال رسالتك بنجاح", reply_sent_success: "تم إرسال الرد بنجاح", delete_message_confirm: "حذف هذه الرسالة؟",
        tracking_saved_success: "تم حفظ كود التتبع", message_placeholder: "اكتب رسالتك هنا...", delete: "حذف", cancel: "إلغاء",
        order_details: "تفاصيل الطلب", delivery_address: "عنوان التوصيل", delivery_options: "خيارات التوصيل", products_price: "سعر المنتجات:",
        total_price: "المجموع الكلي:", commune_placeholder: "اكتب اسم البلدية...", select_office: "اختر المكتب المتوفر...",
        no_office: "لا يوجد مكتب في هذه الولاية", address_placeholder: "العنوان التفصيلي...", search_placeholder: "ابحث...",
        search_customers_placeholder: "ابحث بالاسم أو رقم الهاتف...", welcome_back: "مرحباً بك مجدداً", welcome_new: "تم إنشاء حسابك بنجاح",
        logged_out: "تم تسجيل الخروج", debt_alert: "تنبيه: لديك دين متبقٍ", paid_amount: "المبلغ المدفوع", remaining_debt: "الدين المتبقي",
        save_debt: "حفظ الدين", free_delivery: "توصيل مجاني", is_pack_label: "هل هذا المنتج باك (Pack)؟",
        is_special_label: "⭐ هل هذا منتج خاص (يُصنع حسب الطلب)؟", special_badge: "خاص", pack_badge: "باك",
        rep_day: "📅 تقرير اليوم", rep_week: "🗓️ تقرير الأسبوع", rep_month: "📆 تقرير الشهر", request_product: "اطلب منتجك الخاص (سنوفره لك)",
        submit_request: "إرسال الطلب", edit_order: "تعديل الطلب", save_changes_order: "حفظ التعديلات", add_product_to_order: "إضافة منتج للطلب",
        no_requests: "لا توجد طلبات حالياً", request_sent_success: "تم إرسال طلبك للمسؤول بنجاح", request_details: "تفاصيل المنتج المطلوب",
        cart_empty: "السلة فارغة", login_first: "يرجى تسجيل الدخول أولاً", complete_address: "أكمل معلومات العنوان", updated: "تم التحديث",
        deleted: "تم الحذف", max_stock: "الكمية القصوى", wrong_pass: "كلمة السر خاطئة", saved: "تم الحفظ", save_failed: "حدث خطأ",
        top_only_feature: "👑 هذه الخدمة متاحة لأصحاب التاج فقط", admin_debts: "الديون", wishlist_title: "مفضلتي", points_title: "نقاط الولاء", use_points_delivery: "استبدال 200 نقطة بتوصيل مجاني", points_balance: "رصيدك", points_not_enough: "تحتاج إلى 200 نقطة على الأقل", points_redeemed: "تم استعمال 200 نقطة للحصول على توصيل مجاني", 
        coupons_tab: "كوبونات الخصم", image_ads_title: "إشهار الصور", activate_ad: "تفعيل إشهار الصور", ad_text: "نص الإشهار", ad_endtime: "وقت الانتهاء", 
        ad_images: "الصور", print_labels: "طباعة بوالص الشحن", export_orders: "تصدير الطلبات", export_customers: "تصدير الزبائن", 
        sort_default: "الترتيب الافتراضي", sort_price_asc: "السعر: من الأقل للأعلى", sort_price_desc: "السعر: من الأعلى للأقل", sort_newest: "الأحدث أولاً", 
        calc_delivery: "احسب التوصيل:", reviews_title: "تقييمات الزبائن ⭐", review_placeholder: "اكتب تقييمك...", coupon_placeholder: "كود الخصم...", 
        apply: "تطبيق", discount: "الخصم", call_us: "اتصل بنا للطلب", home_del: "🏠 المنزل", desk_del: "🏢 المكتب", add_coupon: "إضافة", 
        new_products_title: "✨ منتجات جديدة وصلت!", new_products_desc: "تصفح أحدث المنتجات المضافة حديثاً", print_invoice: "طباعة الفاتورة",
        no_products: "لا توجد منتجات", no_orders: "لا توجد طلبيات", no_customers: "لا يوجد زبائن", no_results: "لا يوجد نتائج",
        no_debts: "لا توجد ديون", status_pending: "قيد المعالجة", status_fulfilled: "تم التوفير", status_rejected: "مرفوض",
        grant_crown: "منح تاج", grant_star: "منح نجمة", block: "حظر", unblock: "فك الحظر", crown: "تاج", star: "نجمة", blocked_badge: "محظور",
        export_noest: "تصدير طلبيات Noest (CSV)", download_excel: "تحميل ملف CSV", noest_prices: "🚚 أسعار Noest",
        confirm_receipt_q: "هل أنت متأكد من أنك استلمت هذا الطلب؟", receipt_confirmed: "✅ تم تأكيد الاستلام، شكراً لك!",
        order_num: "طلب", total_with_delivery: "المجموع + التوصيل:", date_label: "التاريخ",
        ends_soon: "ينتهي قريباً", review_export: "راجع قبل التصدير:", review_export_desc: "عدّل الأسعار أو احذف الصفوف، ثم اضغط تحميل الملف.",
        rows_count: "عدد الصفوف:", update: "تحديث", select_wilaya_first: "اختر الولاية أولاً...", empty_wishlist: "مفضلتك فارغة",
        delete_order_confirm: "حذف الطلب نهائياً؟", delete_product_confirm: "حذف المنتج؟", delete_customer_confirm: "حذف الزبون نهائياً؟ (طلباته ستبقى)",
        delete_expense_confirm: "حذف المصروف؟", delete_request_confirm: "حذف الطلب الخاص؟", reject_request_confirm: "رفض الطلب الخاص؟",
        no_reviews: "لا توجد تقييمات.", no_products_cart: "لا توجد منتجات في السلة.", error_connection: "حدث خطأ في الاتصال",
        save_error: "خطأ في الحفظ: ", insert_error: "خطأ في الإضافة: ", order_failed: "❌ فشل حفظ الطلب", error_fetch: "حدث خطأ في تحميل البيانات"
    },
    fr: {
        customer_intro: "Votre espace personnel pour suivre vos achats et gérer votre compte", customer_welcome_desc: "Tout ce qu’il vous faut pour une expérience shopping plus simple, au même endroit", welcome_back: "Heureux de vous revoir", rewards_label: "Récompenses Thier Décor", account_settings: "Paramètres du compte", customer_space: "Mon espace · THIER DÉCOR", customer_profile_hint: "Vérifiez vos informations pour recevoir vos commandes sans difficulté", customer_help_text: "Besoin d’aide ? Contactez notre équipe depuis la rubrique Messages",

        delivery_method: "Mode de livraison", courier_company: "Transporteur", delivery_type: "Type de livraison", home_delivery: "Livraison à domicile", office_delivery: "Livraison au bureau", no_offices: "Aucun point de retrait enregistré pour cette wilaya", yalidine_network: "Yalidine / Guepex", yalidine_prices_title: "Tarifs Yalidine / Guepex (58 wilayas)", yalidine_prices_note: "Laissez le champ vide pour utiliser le tarif par défaut, ou saisissez un tarif en dinars.", save_yalidine_prices: "Enregistrer les tarifs Yalidine / Guepex",
        tagline: "Achetez en ligne", my_account: "Mon Compte", cart: "Panier", home: "Accueil", my_orders: "Mes Commandes", my_messages: "Mes Messages",
        my_requests: "Mes Demandes", settings: "Paramètres", hero_title: "Offres de la saison", hero_desc: "Meilleurs produits et livraison partout",
        available_products: "Produits", categories: "Catégories", cart_title: "🛒 Panier", checkout_btn: "Commander", orders_title: "📋 Mes Commandes",
        profile_title: "👤 Profil", full_name: "Nom", phone: "Téléphone", address: "Adresse", save_changes: "Sauver", logout: "Déconnexion",
        admin_title: "Tableau de Bord", login_btn: "Connexion", register_btn: "S'inscrire", back_to_shop: "Retour", return_to_visitor: "Retour", admin_home: "Résumé",
        admin_orders: "Commandes", admin_products: "Produits", admin_out_of_stock: "Produits en rupture de stock", out_of_stock_description: "Les produits dont le stock est nul ou négatif apparaissent ici. La liste se met à jour avec les données du stock.", out_of_stock_empty: "Aucun produit en rupture de stock pour le moment.", stock_label: "Stock", admin_expenses: "Dépenses", admin_customers: "Clients", admin_messages: "Messages",
        admin_reports: "Rapports", admin_settings: "Paramètres", admin_requests: "Demandes spéciales", show_store: "Boutique", capital: "Capital",
        sales: "Ventes", expenses: "Dépenses", profit: "Bénéfice", all: "Tous", new: "Nouveau", confirmed: "Confirmée", 
        on_the_way: "En route", out_for_delivery: "En cours de livraison", delivered: "Livré", cancelled: "Annulé", confirm_receipt: "📦 Confirmer la réception",
        add_product: "Ajouter Produit", add_expense: "Ajouter Dépense", general_settings: "Général",
        delivery_settings: "Livraison", shop_name: "Nom de la boutique", shop_phone: "Téléphone", shop_address: "Adresse",
        logo_url: "URL du logo", admin_pass: "Mot de passe Admin", recovery_pin: "Code de récupération", forgot_pass: "Mot de passe oublié ?",
        address_placeholder_admin: "Alger...", recovery_placeholder: "Ex: 123456", promo_text: "Texte d'annonce", activate_promo: "Activer l'annonce",
        save_settings: "Sauver Paramètres", wilaya: "Wilaya", company: "Société", home_price: "Prix Domicile", desk_price: "Prix Bureau",
        save_prices: "Sauver Prix", delivery_note: "* Remarque : Tout prix enregistré ici annulera le prix par défaut.", add_to_cart: "Ajouter au panier",
        confirm_order: "Confirmer", delivery_cost: "Livraison:", product_name: "Nom du produit", price: "Prix", cost: "Coût", quantity: "Quantité",
        category: "Catégorie", images_upload: "Ajouter des photos", description: "Description", save: "Sauver", title: "Titre",
        amount: "Montant", date: "Date", password: "Mot de passe", contact_us: "Contactez-nous", message_text: "Texte du message",
        send_message: "Envoyer", tracking_code: "Code de suivi", save_and_send: "Sauvegarder et envoyer", your_tracking_code: "Votre code",
        admin_replies: "Réponses", your_message: "Votre message", admin_reply: "Réponse", under_review: "En cours...",
        reply_placeholder: "Écrivez votre réponse...", send_reply: "Envoyer", previous_reply: "Votre réponse", no_messages: "Aucun message",
        no_previous_messages: "Aucun message précédent", login_to_see_messages: "Connectez-vous", write_message_first: "Écrivez d'abord",
        write_reply_first: "Écrivez une réponse", msg_sent_success: "Message envoyé", reply_sent_success: "Réponse envoyée", 
        delete_message_confirm: "Supprimer ?", tracking_saved_success: "Code enregistré", message_placeholder: "Écrivez ici...", 
        delete: "Supprimer", cancel: "Annuler", order_details: "Détails", delivery_address: "Adresse", 
        delivery_options: "Options", products_price: "Produits:", total_price: "Total:", commune_placeholder: "Commune...", 
        select_office: "Choisir...", no_office: "Aucun bureau", address_placeholder: "Adresse...", search_placeholder: "Rechercher...",
        search_customers_placeholder: "Chercher client...", welcome_back: "Bon retour", welcome_new: "Compte créé", 
        logged_out: "Déconnecté", debt_alert: "Dette restante", paid_amount: "Montant payé", remaining_debt: "Reste à payer",
        save_debt: "Sauver", free_delivery: "Gratuit", is_pack_label: "Pack ?", is_special_label: "Spécial ?", special_badge: "SPÉCIAL", 
        pack_badge: "PACK", rep_day: "📅 Jour", rep_week: "🗓️ Semaine", rep_month: "📆 Mois", request_product: "Demander un produit",
        submit_request: "Envoyer", edit_order: "Modifier", save_changes_order: "Enregistrer", add_product_to_order: "Ajouter", 
        no_requests: "Aucune demande", request_sent_success: "Demande envoyée", request_details: "Détails", cart_empty: "Panier vide", 
        login_first: "Connectez-vous", complete_address: "Complétez", updated: "Mis à jour", deleted: "Supprimé", max_stock: "Stock max", 
        wrong_pass: "Mot de passe incorrect", saved: "Sauvegardé", save_failed: "Erreur", top_only_feature: "👑 Réservé VIP", admin_debts: "Dettes", 
        wishlist_title: "Ma Liste", points_title: "Points", use_points_delivery: "Échanger 200 points contre la livraison gratuite", points_balance: "Votre solde", points_not_enough: "Il faut au moins 200 points", points_redeemed: "200 points utilisés pour la livraison gratuite", coupons_tab: "Coupons", image_ads_title: "Publicité", activate_ad: "Activer", 
        ad_text: "Texte", ad_endtime: "Date fin", ad_images: "Images", print_labels: "Imprimer Bons", export_orders: "Exporter Commandes", 
        export_customers: "Exporter Clients", sort_default: "Défaut", sort_price_asc: "Prix +", sort_price_desc: "Prix -", sort_newest: "Nouveaux", 
        calc_delivery: "Livraison:", reviews_title: "Avis ⭐", review_placeholder: "Votre avis...", coupon_placeholder: "Code promo...", 
        apply: "Appliquer", discount: "Remise", call_us: "Appelez-nous", home_del: "🏠 Domicile", desk_del: "🏢 Bureau", add_coupon: "Ajouter",
        new_products_title: "✨ Nouveaux produits !", new_products_desc: "Découvrez les derniers produits", print_invoice: "Imprimer Facture",
        no_products: "Aucun produit", no_orders: "Aucune commande", no_customers: "Aucun client", no_results: "Aucun résultat",
        no_debts: "Aucune dette", status_pending: "En cours", status_fulfilled: "Fourni", status_rejected: "Rejeté",
        grant_crown: "Couronne", grant_star: "Étoile", block: "Bloquer", unblock: "Débloquer", crown: "Couronne", star: "Étoile", blocked_badge: "Bloqué",
        export_noest: "Exporter Commandes Noest (CSV)", download_excel: "Télécharger CSV", noest_prices: "🚚 Prix Noest",
        confirm_receipt_q: "Êtes-vous sûr d'avoir reçu cette commande ?", receipt_confirmed: "✅ Réception confirmée, merci !",
        order_num: "Commande", total_with_delivery: "Total + Livraison:", date_label: "Date",
        ends_soon: "Bientôt terminé", review_export: "Vérifier avant export :", review_export_desc: "Modifiez les prix ou supprimez des lignes, puis cliquez sur Télécharger.",
        rows_count: "Nombre de lignes :", update: "Actualiser", select_wilaya_first: "Choisir la wilaya...", empty_wishlist: "Votre liste est vide",
        delete_order_confirm: "Supprimer la commande ?", delete_product_confirm: "Supprimer le produit ?", delete_customer_confirm: "Supprimer le client ? (commandes conservées)",
        delete_expense_confirm: "Supprimer la dépense ?", delete_request_confirm: "Supprimer la demande ?", reject_request_confirm: "Rejeter la demande ?",
        no_reviews: "Aucun avis.", no_products_cart: "Panier vide.", error_connection: "Erreur de connexion",
        save_error: "Erreur de sauvegarde : ", insert_error: "Erreur d'ajout : ", order_failed: "❌ Échec de la commande", error_fetch: "Erreur de chargement"
    }
};
Object.assign(i18n.ar, { notifications: "الإشعارات", mark_all_read: "تحديد الكل كمقروء", store_analytics: "إحصائيات المتجر", registered_customers: "الزبائن المسجلون", all_orders: "كل الطلبيات", new_orders: "الطلبيات الجديدة", all_messages: "الرسائل", visits_today: "زيارات اليوم", visits_total: "إجمالي الزيارات", refresh: "تحديث" });
Object.assign(i18n.fr, { notifications: "Notifications", mark_all_read: "Tout marquer comme lu", store_analytics: "Statistiques de la boutique", registered_customers: "Clients inscrits", all_orders: "Toutes les commandes", new_orders: "Nouvelles commandes", all_messages: "Messages", visits_today: "Visites aujourd'hui", visits_total: "Total des visites", refresh: "Actualiser" });

Object.assign(i18n.ar, { view_categories:"عرض الأصناف", view_all_products:"عرض كل المنتجات", create_pack:"إنشاء Pack", create_promo:"برومو", pack_name:"اسم المجموعة", pack_category:"صنف المجموعة", choose_pack_products:"اختر المنتجات والكميات", pack_price:"السعر الكامل للـ Pack (دج)", choose_product:"اختر المنتج", original_price:"السعر الأصلي", promo_price:"سعر البرومو (دج)", promo_start:"بداية العرض (اختياري)", promo_end:"نهاية العرض (اختياري)", remove_promo:"إلغاء البرومو", promo_badge:"عرض خاص", pack_items:"محتويات Pack", select_one_product:"اختر منتجًا واحدًا على الأقل", invalid_promo_price:"سعر البرومو يجب أن يكون أقل من السعر الأصلي", category_products_count:"منتج", no_categories:"لا توجد أصناف بعد", promo_saved:"تم حفظ البرومو", pack_saved:"تم إنشاء Pack بنجاح", promo_active:"برومو", pack_total_regular:"السعر قبل التخفيض" });
Object.assign(i18n.fr, { view_categories:"Voir les catégories", view_all_products:"Voir tous les produits", create_pack:"Créer un Pack", create_promo:"Promotion", pack_name:"Nom du Pack", pack_category:"Catégorie du Pack", choose_pack_products:"Choisir les produits et quantités", pack_price:"Prix total du Pack (DA)", choose_product:"Choisir un produit", original_price:"Prix original", promo_price:"Prix promotionnel (DA)", promo_start:"Début de l’offre (facultatif)", promo_end:"Fin de l’offre (facultatif)", remove_promo:"Retirer la promotion", promo_badge:"PROMO", pack_items:"Contenu du Pack", select_one_product:"Choisissez au moins un produit", invalid_promo_price:"Le prix promotionnel doit être inférieur au prix original", category_products_count:"produit(s)", no_categories:"Aucune catégorie pour le moment", promo_saved:"Promotion enregistrée", pack_saved:"Pack créé avec succès", promo_active:"PROMO", pack_total_regular:"Prix avant réduction" });

const NOEST_STATIONS = {
    "1": [{ name: "Adrar", code: "1A" }], "2": [{ name: "Chlef", code: "2A" }, { name: "Tenes", code: "2B" }],
    "3": [{ name: "Laghouat", code: "3A" }, { name: "Aflou", code: "3B" }], "4": [{ name: "Ain Mlila", code: "4A" }, { name: "Oum El Bouaghi", code: "4B" }, { name: "Ain Beida", code: "4C" }],
    "5": [{ name: "Batna", code: "5A" }, { name: "Barika", code: "5B" }, { name: "Batna Centre", code: "5C" }], "6": [{ name: "Bejaia", code: "6A" }, { name: "Akbou", code: "6B" }, { name: "El Kseur", code: "6C" }],
    "7": [{ name: "Biskra", code: "7A" }], "8": [{ name: "Bechar", code: "8A" }], "9": [{ name: "Blida", code: "9A" }, { name: "Boufarik", code: "9B" }, { name: "Mouzaia", code: "9C" }],
    "10": [{ name: "Bouira", code: "10A" }, { name: "Lakhdaria", code: "10B" }], "11": [{ name: "Tamanrasset", code: "11A" }], "12": [{ name: "Tebessa", code: "12A" }, { name: "El Ouenza", code: "12B" }, { name: "Bir El Ater", code: "12C" }],
    "13": [{ name: "Tlemcen", code: "13A" }, { name: "Maghnia", code: "13B" }, { name: "Mansourah", code: "13C" }], "14": [{ name: "Tiaret", code: "14A" }, { name: "Frenda", code: "14B" }, { name: "Ksar Chellala", code: "14C" }],
    "15": [{ name: "Tizi Ouzou", code: "15A" }, { name: "Azazga", code: "15B" }, { name: "Draa Ben Khedda", code: "15C" }], "16": [{ name: "Bir Mourad Rais", code: "16A" }, { name: "Bab Ezzouar", code: "16B" }, { name: "Cheraga", code: "16C" }, { name: "Reghaia", code: "16D" }, { name: "Alger Centre", code: "16E" }, { name: "Baba Hassen", code: "16F" }, { name: "Baraki", code: "16G" }, { name: "Bordj El Bahri", code: "16H" }, { name: "Zeralda", code: "16I" }, { name: "Birkhadem", code: "16J" }, { name: "Hussein Dey", code: "16K" }, { name: "Draria", code: "16L" }],
    "17": [{ name: "Djelfa", code: "17A" }, { name: "Ain Ouassara", code: "17B" }], "18": [{ name: "Jijel", code: "18A" }, { name: "El Milia", code: "18B" }], "19": [{ name: "Setif", code: "19A" }, { name: "El Eulma", code: "19B" }, { name: "Ain Oulmene", code: "19C" }, { name: "Setif Zone Activite", code: "19D" }],
    "20": [{ name: "Saida", code: "20A" }], "21": [{ name: "Skikda", code: "21A" }, { name: "Azzaba", code: "21B" }, { name: "Collo", code: "21C" }], "22": [{ name: "Sidi Bel Abbes", code: "22A" }, { name: "Telagh", code: "22B" }],
    "23": [{ name: "Annaba", code: "23A" }, { name: "El Bouni", code: "23B" }], "24": [{ name: "Guelma", code: "24A" }], "25": [{ name: "Zouaghi", code: "25A" }, { name: "Ali Mendjli", code: "25B" }, { name: "Constantine", code: "25C" }],
    "26": [{ name: "Medea", code: "26A" }, { name: "Ksar El Boukhari", code: "26B" }], "27": [{ name: "Mostaganem", code: "27A" }, { name: "Sidi Lakhdar", code: "27B" }], "28": [{ name: "Msila", code: "28A" }, { name: "Bousaada", code: "28B" }],
    "29": [{ name: "Mascara - Mohamadia", code: "29A" }, { name: "Mascara", code: "29B" }], "30": [{ name: "Ouargla", code: "30A" }, { name: "Hassi Messaoud", code: "30B" }], "31": [{ name: "Maraval", code: "31A" }, { name: "Bir El Djir", code: "31B" }, { name: "Oran", code: "31C" }, { name: "Arzew", code: "31D" }, { name: "Essabah", code: "31E" }],
    "32": [{ name: "El Bayadh", code: "32A" }], "33": [{ name: "Illizi", code: "33A" }], "34": [{ name: "Bordj Bou Arreridj", code: "34A" }, { name: "Ras El Oued", code: "34B" }], "35": [{ name: "Boumerdes", code: "35A" }, { name: "Ouled Moussa", code: "35B" }, { name: "Bordj Menaiel", code: "35C" }, { name: "Dellys", code: "35D" }],
    "36": [{ name: "El Tarf", code: "36A" }], "37": [{ name: "Tindouf", code: "37A" }], "38": [{ name: "Tissemsilt", code: "38A" }], "39": [{ name: "El Oued", code: "39A" }], "40": [{ name: "Khenchela", code: "40A" }],
    "41": [{ name: "Souk Ahras", code: "41A" }], "42": [{ name: "Tipaza", code: "42A" }, { name: "Kolea", code: "42B" }], "43": [{ name: "Mila", code: "43A" }, { name: "Chelghoum Laid", code: "43B" }, { name: "Tadjenanet", code: "43C" }, { name: "Ferdjioua", code: "43D" }],
    "44": [{ name: "Ain Defla", code: "44A" }, { name: "Khemis Miliana", code: "44B" }], "45": [{ name: "Mechria", code: "45A" }], "46": [{ name: "Ain Temouchent", code: "46A" }], "47": [{ name: "Ghardaia", code: "47A" }], "48": [{ name: "Relizane", code: "48A" }],
    "49": [{ name: "Timimoun", code: "49A" }], "51": [{ name: "Ouled Djellal", code: "51A" }], "52": [{ name: "Beni Abbes", code: "52A" }], "53": [{ name: "In Salah", code: "53A" }], "55": [{ name: "Touggourt", code: "55A" }], "56": [{ name: "Djanet", code: "56A" }], "57": [{ name: "El M'Ghair", code: "57A" }], "58": [{ name: "El Meniaa", code: "58A" }]
};

const YALIDINE_STATIONS = {
  "1": [
    {
      "name": "Adrar",
      "code": "10101",
      "address": "Rue Benhachem Maamar"
    },
    {
      "name": "Reggane",
      "code": "10401",
      "address": "حي 20 مسكن للتوفير والاحتياط"
    }
  ],
  "2": [
    {
      "name": "Chlef",
      "code": "21101",
      "address": "Route nationale N4"
    }
  ],
  "3": [
    {
      "name": "Aflou",
      "code": "31901",
      "address": "Hai Zahi Ben Aissa, Route El Bayadh"
    }
  ],
  "4": [
    {
      "name": "Aïn Beïda",
      "code": "40201",
      "address": "Cité Villigence lot 5 N°48"
    },
    {
      "name": "Aïn M’lila",
      "code": "40301",
      "address": "Route Messas"
    },
    {
      "name": "Oum El Bouaghi",
      "code": "40101",
      "address": "Cité El Moustakbel"
    },
    {
      "name": "Agence de Barika [Guepex]",
      "code": "54201",
      "address": "Boulevard Azil Abdul Rahman, Rue Les Freres Debache, Route De Batna"
    }
  ],
  "5": [
    {
      "name": "Batna - 500 Logements",
      "code": "50101",
      "address": "Lotissement Meddour"
    },
    {
      "name": "Agence du CHU Route de Tazoult [Guepex]",
      "code": "50103",
      "address": "Cité frères Lombarkia, ex parc à fourrage"
    },
    {
      "name": "Agence Merouana [Guepex]",
      "code": "50401",
      "address": "75 Logements, ancienne station de taxis, Merouana"
    }
  ],
  "6": [
    {
      "name": "Akbou",
      "code": "62501",
      "address": "Cité 16 Logements EPLF"
    },
    {
      "name": "Béjaïa - Edimco",
      "code": "60102",
      "address": "Zone industrielle, Rue Mahfoudi Fateh"
    },
    {
      "name": "Agence de Béjaïa Cité Tobal [Guepex]",
      "code": "60101",
      "address": "Cité Tobal en face de Syken collège"
    },
    {
      "name": "Agence de El Kseur [Guepex]",
      "code": "64001",
      "address": "Rue Zema Abdelkader, commune d’El Kseur"
    }
  ],
  "7": [
    {
      "name": "El Kantara",
      "code": "71601",
      "address": "Coopérative El Amel, cité 5 juillet"
    },
    {
      "name": "Agence de Tolga [Guepex]",
      "code": "73201",
      "address": "طولقة، بسكرة"
    }
  ],
  "8": [
    {
      "name": "Béchar - Centre Ville",
      "code": "80101",
      "address": "Cité Hai El Badr, Lot 50"
    }
  ],
  "9": [
    {
      "name": "Blida",
      "code": "90101",
      "address": "Zone industrielle Ben Boulaid"
    },
    {
      "name": "Bouinan",
      "code": "90301",
      "address": "Bouinan"
    },
    {
      "name": "Larbaa",
      "code": "92102",
      "address": "Stade communal"
    },
    {
      "name": "Ouled Yaïch",
      "code": "90701",
      "address": "Rue de la Mosquée"
    }
  ],
  "10": [
    {
      "name": "Bouira",
      "code": "101601",
      "address": "Lotissement Amar Khoudja B0"
    },
    {
      "name": "Lakhdaria",
      "code": "103101",
      "address": "Cité Si Lakhdar"
    }
  ],
  "11": [
    {
      "name": "Tamanrasset - Tahaggart",
      "code": "110102",
      "address": "Tahaggart Charkia, face mosquée F. Zahraa"
    }
  ],
  "12": [
    {
      "name": "Tébessa",
      "code": "120101",
      "address": "Boulevard Houari Boumediene"
    },
    {
      "name": "Tébessa - Skanska",
      "code": "120103",
      "address": "Cité El Amel, Skanska"
    }
  ],
  "13": [
    {
      "name": "Chetouane",
      "code": "135001",
      "address": "Zone industrielle"
    },
    {
      "name": "Maghnia",
      "code": "132701",
      "address": "Tafna N°4, Cité Perri"
    },
    {
      "name": "Remchi",
      "code": "130401",
      "address": "Rue Takia Ben Abdallah"
    },
    {
      "name": "Tlemcen - Mansourah",
      "code": "130103",
      "address": "Boulevard Imama"
    }
  ],
  "14": [
    {
      "name": "Tiaret",
      "code": "143901",
      "address": "Rue Police Amer N°161"
    }
  ],
  "15": [
    {
      "name": "Azazga",
      "code": "151801",
      "address": "Rue Djurdjura"
    },
    {
      "name": "Beni Douala",
      "code": "153201",
      "address": "Beni Douala"
    },
    {
      "name": "Draa El Mizan",
      "code": "151001",
      "address": "Rue Abane Ramdane"
    },
    {
      "name": "Tizi Ouzou - Nouvelle Ville",
      "code": "150102",
      "address": "Nouvelle Ville"
    },
    {
      "name": "Agence de Draâ Ben Khedda [Guepex]",
      "code": "154701",
      "address": "Touares 01, Draâ Ben Khedda"
    },
    {
      "name": "Agence de Tizi Gheniff [Guepex]",
      "code": "151101",
      "address": "Rue Fatoum Amar, Tizi Gheniff"
    },
    {
      "name": "Agence de Bekkar [Guepex]",
      "code": "150101",
      "address": "Cité Bekkar, Tizi Ouzou"
    }
  ],
  "16": [
    {
      "name": "Bab Ezzouar",
      "code": "162102",
      "address": "EPLF"
    },
    {
      "name": "Birkhadem",
      "code": "161201",
      "address": "Cité Les Vergers Villa N°1"
    },
    {
      "name": "Bordj El Bahri",
      "code": "163901",
      "address": "Groupe de propriété 3065"
    },
    {
      "name": "Bordj El Kiffan",
      "code": "163001",
      "address": "Rue 1er Novembre, Cité Mimouni"
    },
    {
      "name": "Cheraga - Dar Diaf",
      "code": "165001",
      "address": "Dar Diaf"
    },
    {
      "name": "Cheraga - HUB Plateau",
      "code": "165002",
      "address": "Rue Aïn Benian"
    },
    {
      "name": "Hussein Dey",
      "code": "161701",
      "address": "Route Tripoli N°152"
    },
    {
      "name": "Kouba",
      "code": "161801",
      "address": "Lotissement 26 Tranche 56"
    },
    {
      "name": "Reghaïa - DNC",
      "code": "164301",
      "address": "Cité El Ouancharis, DNC"
    },
    {
      "name": "Agence de Aïn Benian [Guepex]",
      "code": "164401",
      "address": "19 Route Al-Jamilah, Aïn Benian"
    },
    {
      "name": "Agence Sacré-Cœur [Guepex]",
      "code": "160101",
      "address": "116 Didouche Mourad, Sacré Cœur"
    },
    {
      "name": "Agence de Bab El Oued [Guepex]",
      "code": "160501",
      "address": "107 Rue Colonel Lotfi, Bab El Oued"
    },
    {
      "name": "Agence de Baraki [Guepex]",
      "code": "161401",
      "address": "Route de Larbâa, Baraki"
    },
    {
      "name": "Agence de Birtouta [Guepex]",
      "code": "163401",
      "address": "06 Rue El Moudjahid Hamida Mouhamed, Birtouta"
    },
    {
      "name": "Agence De Amara [Guepex]",
      "code": "165003",
      "address": "Zone d’Activités El Amara, Cheraga"
    },
    {
      "name": "Agence de Draria [Guepex]",
      "code": "165301",
      "address": "Cité Darbush 145, Draria"
    },
    {
      "name": "Agence de Ouled Fayet [Guepex]",
      "code": "165101",
      "address": "19 Route du Stade Communal, Ouled Fayet"
    },
    {
      "name": "Agence de Zeralda [Guepex]",
      "code": "164601",
      "address": "Cité Yesswel Kouider N°01, Zeralda"
    }
  ],
  "17": [
    {
      "name": "Aïn Oussara",
      "code": "170501",
      "address": "Cité Mohamed Boudiaf"
    },
    {
      "name": "Djelfa",
      "code": "171401",
      "address": "Cité Boutrifis, route de Boussaâda"
    }
  ],
  "18": [
    {
      "name": "Jijel",
      "code": "180101",
      "address": "Village Mustapha, route Soummam N°24"
    },
    {
      "name": "Kaous",
      "code": "181401",
      "address": "Cité Amoura Messouad N°02"
    },
    {
      "name": "Agence de El Milia [Guepex]",
      "code": "180901",
      "address": "Rue Boulakirba Zidane"
    },
    {
      "name": "Agence de Taher [Guepex]",
      "code": "180501",
      "address": "Quartier Zemouch, Taher"
    }
  ],
  "19": [
    {
      "name": "El Eulma",
      "code": "193202",
      "address": "Rue Abdelaziz Khaled N°119"
    },
    {
      "name": "Sétif - Tinar",
      "code": "195506",
      "address": "Cité 600 logements Tinar"
    },
    {
      "name": "Sétif - Maabouda",
      "code": "195501",
      "address": "Cité Maabouda"
    },
    {
      "name": "Sétif - Centre Ville",
      "code": "195505",
      "address": "Rue Merkache Abdelhamid"
    }
  ],
  "20": [
    {
      "name": "Saïda",
      "code": "201101",
      "address": "Cité Riadh"
    }
  ],
  "21": [
    {
      "name": "Skikda - Filfila",
      "code": "212201",
      "address": "Cité Khazouz Tahar"
    },
    {
      "name": "Skikda - Messiouen",
      "code": "213501",
      "address": "30 logements, rue de Chaussée"
    },
    {
      "name": "Skikda - L’Espérance",
      "code": "213502",
      "address": "Rue El Reboua El Djamila"
    },
    {
      "name": "Tamalous",
      "code": "213601",
      "address": "Raf Souk Villa 03 N°04"
    },
    {
      "name": "Agence de Collo [Guepex]",
      "code": "211401",
      "address": "Boulevard Ruwaibah Taher, Collo"
    },
    {
      "name": "Agence de El Harrouch [Guepex]",
      "code": "211801",
      "address": "Cité 24 Logements Sociaux, El Harrouch"
    },
    {
      "name": "Agence de Faubourg [Guepex]",
      "code": "213503",
      "address": "Rue Bachir Boukadoum, Skikda"
    }
  ],
  "22": [
    {
      "name": "Sidi Bel Abbès",
      "code": "223601",
      "address": "Rue Mascara"
    },
    {
      "name": "Agence Benhamouda [Guepex]",
      "code": "223602",
      "address": "Monté Sogral avant la mosquée El Safaa"
    }
  ],
  "23": [
    {
      "name": "Annaba - Valmascort",
      "code": "230101",
      "address": "Avenue Seddik Benyahia"
    },
    {
      "name": "Annaba - El Hadjar",
      "code": "230301",
      "address": "Rue Larbi Ben M’hidi"
    },
    {
      "name": "Agence de Sidi Brahim [Guepex]",
      "code": "230102",
      "address": "Champs de Mars numéro 3"
    },
    {
      "name": "Agence de El Bouni [Guepex]",
      "code": "230501",
      "address": "El Bouni Centre"
    }
  ],
  "24": [
    {
      "name": "Guelma",
      "code": "241901",
      "address": "Route Ain Larbi, local N°01"
    },
    {
      "name": "Agence de Oued Zenati [Guepex]",
      "code": "243001",
      "address": "Magasin Num 02, Oued Zenati"
    }
  ],
  "25": [
    {
      "name": "Constantine - Belle Vue",
      "code": "250401",
      "address": "70 Rue Belle Vue"
    },
    {
      "name": "Didouche Mourad",
      "code": "250501",
      "address": "El Riadh N°10"
    },
    {
      "name": "Ali Mendjeli - Nouvelle Ville",
      "code": "250602",
      "address": "Zone d’Activité N°47"
    },
    {
      "name": "Agence Sidi Mabrouk [Guepex]",
      "code": "250402",
      "address": "نهج لعراقب احمد رقم 09"
    },
    {
      "name": "Agence d’El Khroub [Guepex]",
      "code": "250601",
      "address": "Cité Bouhali Mohamed Said, El Khroub"
    }
  ],
  "26": [
    {
      "name": "Beni Slimane",
      "code": "260701",
      "address": "Subdivision Beni Slimane"
    },
    {
      "name": "Ksar Boukhari",
      "code": "263101",
      "address": "Rue Zibouche Zebra"
    },
    {
      "name": "Médéa - M’sallah",
      "code": "263301",
      "address": "Rue M’sallah"
    },
    {
      "name": "Tablat",
      "code": "265901",
      "address": "Rue Nationale N°08"
    },
    {
      "name": "Agence Berrouaghia [Guepex]",
      "code": "260801",
      "address": "Lotissement Ali Ben Haoua, Médéa"
    },
    {
      "name": "Agence de Médéa Pole Urbain [Guepex]",
      "code": "263302",
      "address": "Cité 80 Logs LSP Pole Urbain"
    }
  ],
  "27": [
    {
      "name": "Mostaganem - Salamandre",
      "code": "271801",
      "address": "Rond-point de la Douane"
    },
    {
      "name": "Agence de Kharouba [Guepex]",
      "code": "271802",
      "address": "Cité 600 Logement Kharouba, Mostaganem"
    }
  ],
  "28": [
    {
      "name": "Bou Saâda",
      "code": "281201",
      "address": "Cité 20 Août"
    },
    {
      "name": "M’Sila - Salem Mall",
      "code": "282802",
      "address": "Salem Shopping Mall"
    },
    {
      "name": "Agence de Berhoum [Guepex]",
      "code": "281001",
      "address": "حي زيغود يوسف، برهوم"
    },
    {
      "name": "Agence Sidi Aïssa [Guepex]",
      "code": "283901",
      "address": "حي الوئام المدني، سيدي عيسى"
    }
  ],
  "29": [
    {
      "name": "Mascara",
      "code": "292801",
      "address": "Zone 08 près de la poste Emir Abdelkader"
    },
    {
      "name": "Sig",
      "code": "294301",
      "address": "Rue Zirout Youcef"
    },
    {
      "name": "Tighennif",
      "code": "294401",
      "address": "Rue Bahloul Brahim"
    }
  ],
  "30": [
    {
      "name": "Hassi Messaoud",
      "code": "300801",
      "address": "Derrière la CNAS"
    },
    {
      "name": "Ouargla - Chetti el Wekal",
      "code": "301302",
      "address": "Avenue 1er novembre 1954"
    },
    {
      "name": "Agence de Ouargla Centre Ville [Guepex]",
      "code": "301301",
      "address": "حي حركات، ورقلة"
    }
  ],
  "31": [
    {
      "name": "Oran - El Morchid",
      "code": "310301",
      "address": "Coopérative Dar El Amel N°68"
    },
    {
      "name": "Oran - Fernand Ville",
      "code": "310302",
      "address": "65 Rue 1er Novembre, Hai Khemisti"
    },
    {
      "name": "Agence de Arzew [Guepex]",
      "code": "310601",
      "address": "17 Lotissement N 66 Plan Lot 167, Arzew"
    }
  ],
  "32": [
    {
      "name": "El Bayadh",
      "code": "320101",
      "address": "Rue Mohamed Touil"
    }
  ],
  "34": [
    {
      "name": "Bordj Bou Arreridj",
      "code": "340601",
      "address": "Cité 17 octobre, rue Ameur Tahar N°5"
    }
  ],
  "35": [
    {
      "name": "Boumerdès",
      "code": "350101",
      "address": "Cité Foés bâtiment B local N°04"
    },
    {
      "name": "Ouled Moussa",
      "code": "352001",
      "address": "Quartier Baroudi"
    },
    {
      "name": "Agence de Bordj Menaiel [Guepex]",
      "code": "350501",
      "address": "Rue Bouira Boualem, Bordj Menaiel"
    },
    {
      "name": "Agence Boudouaou [Guepex]",
      "code": "350201",
      "address": "36 logements, Boudouaou"
    }
  ],
  "36": [
    {
      "name": "Dréan",
      "code": "361301",
      "address": "Rue Imzaouda Al-Arbi"
    },
    {
      "name": "El Tarf",
      "code": "361701",
      "address": "Cité Les Vergers"
    }
  ],
  "37": [
    {
      "name": "Tindouf",
      "code": "370201",
      "address": "Cités Moussani"
    }
  ],
  "38": [
    {
      "name": "Ammari",
      "code": "380101",
      "address": "Ammari"
    },
    {
      "name": "Tissemsilt",
      "code": "382101",
      "address": "Rue Bouis Ali N°33 B"
    }
  ],
  "39": [
    {
      "name": "El Oued",
      "code": "390101",
      "address": "Cité El Moudjahidine"
    }
  ],
  "40": [
    {
      "name": "Khenchela",
      "code": "401302",
      "address": "Route de Meskiana N°30"
    }
  ],
  "41": [
    {
      "name": "Sedrata",
      "code": "410201",
      "address": "Rue 20 Août 1956"
    },
    {
      "name": "Souk Ahras",
      "code": "410101",
      "address": "Cité El Louz Lot 64"
    }
  ],
  "42": [
    {
      "name": "Bou Ismaïl",
      "code": "422601",
      "address": "Lotissement Polyclinique"
    },
    {
      "name": "Tipaza",
      "code": "420101",
      "address": "Cité M’hamed Bougara"
    }
  ],
  "43": [
    {
      "name": "Chelghoum Laid",
      "code": "430801",
      "address": "Rue 1er Novembre"
    },
    {
      "name": "Mila - Centre de tri",
      "code": "431601",
      "address": "Rue De Zerghia"
    },
    {
      "name": "Mila",
      "code": "431602",
      "address": "Rue Ben Garaa Ennawar"
    }
  ],
  "44": [
    {
      "name": "Aïn Defla - Centre Ville",
      "code": "440103",
      "address": "Rue Tberbi Tayeb"
    },
    {
      "name": "El Attaf",
      "code": "442101",
      "address": "Rue Mohamed Khemisti"
    }
  ],
  "46": [
    {
      "name": "Aïn Témouchent",
      "code": "460401",
      "address": "Hai Zitoun"
    },
    {
      "name": "Agence de Beni Saf [Guepex]",
      "code": "460701",
      "address": "Cité Sohbi, Beni Saf"
    }
  ],
  "47": [
    {
      "name": "Ghardaïa - Hadj Messaoud",
      "code": "470704",
      "address": "Cité Hadj Messaoud"
    },
    {
      "name": "Ghardaïa - Bouhraoua",
      "code": "470702",
      "address": "Bouhraoua"
    },
    {
      "name": "Agence de Ghardaia Thenia [Guepex]",
      "code": "470701",
      "address": "Thenia, à côté du Lycée Moufdi Zakaria"
    }
  ],
  "48": [
    {
      "name": "Relizane",
      "code": "483001",
      "address": "Boulevard 69, Zaghloul"
    }
  ],
  "49": [
    {
      "name": "Timimoun",
      "code": "490901",
      "address": "Rue Mohamed El Hashemi"
    }
  ],
  "51": [
    {
      "name": "Ouled Djellal",
      "code": "512601",
      "address": "Rue Gasmi Ibrahim"
    }
  ],
  "53": [
    {
      "name": "In Salah",
      "code": "530801",
      "address": "Centre-ville, près de la poste"
    }
  ],
  "55": [
    {
      "name": "Touggourt",
      "code": "552001",
      "address": "Cité Rimal 01"
    }
  ],
  "57": [
    {
      "name": "El M’Ghair",
      "code": "572701",
      "address": "Lotissement 360 logements"
    },
    {
      "name": "Agence de Djamaa [Guepex]",
      "code": "572801",
      "address": "Cité Essalam, Djamaa, El M’Ghair"
    }
  ],
  "58": [
    {
      "name": "El Menia",
      "code": "580601",
      "address": "Route Unite Africaine"
    }
  ],
  "45": [
    {"name": "Agence de Mecheria [Guepex]", "code": "450201", "address": "Rue Abdellaoui Mohammed, Mecheria"}
  ],
  "56": [
    {"name": "Agence de Djanet [Guepex]", "code": "560201", "address": "Tin Khatma, Djanet"}
  ],
};

const ALGERIA_WILAYAS = [
    { code: 1, name: '01 - أدرار', yalidineHome: 1000, yalidineDesk: 600, noestHome: 1500, noestDesk: 1000 }, { code: 2, name: '02 - الشلف', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 3, name: '03 - الأغواط', yalidineHome: 800, yalidineDesk: 400, noestHome: 1000, noestDesk: 600 },
    { code: 4, name: '04 - أم البواقي', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 5, name: '05 - باتنة', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 6, name: '06 - بجاية', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 },
    { code: 7, name: '07 - بسكرة', yalidineHome: 800, yalidineDesk: 400, noestHome: 1000, noestDesk: 600 }, { code: 8, name: '08 - بشار', yalidineHome: 1000, yalidineDesk: 600, noestHome: 1200, noestDesk: 800 }, { code: 9, name: '09 - البليدة', yalidineHome: 600, yalidineDesk: 300, noestHome: 600, noestDesk: 400 },
    { code: 10, name: '10 - البويرة', yalidineHome: 700, yalidineDesk: 350, noestHome: 500, noestDesk: 300 }, { code: 11, name: '11 - تمنراست', yalidineHome: 1200, yalidineDesk: 700, noestHome: 2000, noestDesk: 1500 }, { code: 12, name: '12 - تبسة', yalidineHome: 800, yalidineDesk: 400, noestHome: 900, noestDesk: 600 },
    { code: 13, name: '13 - تلمسان', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 14, name: '14 - تيارت', yalidineHome: 800, yalidineDesk: 400, noestHome: 900, noestDesk: 600 }, { code: 15, name: '15 - تيزي وزو', yalidineHome: 750, yalidineDesk: 350, noestHome: 700, noestDesk: 450 },
    { code: 16, name: '16 - الجزائر', yalidineHome: 600, yalidineDesk: 300, noestHome: 650, noestDesk: 400 }, { code: 17, name: '17 - الجلفة', yalidineHome: 800, yalidineDesk: 400, noestHome: 1000, noestDesk: 600 }, { code: 18, name: '18 - جيجل', yalidineHome: 800, yalidineDesk: 400, noestHome: 850, noestDesk: 500 },
    { code: 19, name: '19 - سطيف', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 20, name: '20 - سعيدة', yalidineHome: 800, yalidineDesk: 400, noestHome: 900, noestDesk: 600 }, { code: 21, name: '21 - سكيكدة', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 },
    { code: 22, name: '22 - سيدي بلعباس', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 23, name: '23 - عنابة', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 24, name: '24 - قالمة', yalidineHome: 800, yalidineDesk: 400, noestHome: 900, noestDesk: 600 },
    { code: 25, name: '25 - قسنطينة', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 26, name: '26 - المدية', yalidineHome: 800, yalidineDesk: 400, noestHome: 700, noestDesk: 450 }, { code: 27, name: '27 - مستغانم', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 },
    { code: 28, name: '28 - المسيلة', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 29, name: '29 - معسكر', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 30, name: '30 - ورقلة', yalidineHome: 1000, yalidineDesk: 600, noestHome: 1100, noestDesk: 700 },
    { code: 31, name: '31 - وهران', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 32, name: '32 - البيض', yalidineHome: 900, yalidineDesk: 500, noestHome: 1200, noestDesk: 800 }, { code: 33, name: '33 - إليزي', yalidineHome: 1200, yalidineDesk: 700, noestHome: 1900, noestDesk: 1500 },
    { code: 34, name: '34 - برج بوعريريج', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 35, name: '35 - بومرداس', yalidineHome: 700, yalidineDesk: 350, noestHome: 600, noestDesk: 400 }, { code: 36, name: '36 - الطارف', yalidineHome: 800, yalidineDesk: 400, noestHome: 900, noestDesk: 600 },
    { code: 37, name: '37 - تندوف', yalidineHome: 1300, yalidineDesk: 800, noestHome: 1700, noestDesk: 1000 }, { code: 38, name: '38 - تسمسيلت', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 39, name: '39 - الوادي', yalidineHome: 900, yalidineDesk: 500, noestHome: 1100, noestDesk: 700 },
    { code: 40, name: '40 - خنشلة', yalidineHome: 800, yalidineDesk: 400, noestHome: 900, noestDesk: 600 }, { code: 41, name: '41 - سوق أهراس', yalidineHome: 800, yalidineDesk: 400, noestHome: 900, noestDesk: 600 }, { code: 42, name: '42 - تيبازة', yalidineHome: 750, yalidineDesk: 350, noestHome: 600, noestDesk: 400 },
    { code: 43, name: '43 - ميلة', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 44, name: '44 - عين الدفلى', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 45, name: '45 - النعامة', yalidineHome: 900, yalidineDesk: 500, noestHome: 1200, noestDesk: 800 },
    { code: 46, name: '46 - عين تموشنت', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 }, { code: 47, name: '47 - غرداية', yalidineHome: 900, yalidineDesk: 500, noestHome: 1100, noestDesk: 700 }, { code: 48, name: '48 - غليزان', yalidineHome: 800, yalidineDesk: 400, noestHome: 800, noestDesk: 500 },
    { code: 49, name: '49 - تيميمون', yalidineHome: 1200, yalidineDesk: 700, noestHome: 1500, noestDesk: 1000 }, { code: 50, name: '50 - برج باجي مختار', yalidineHome: 1300, yalidineDesk: 800, noestHome: 1700, noestDesk: 1100 }, { code: 51, name: '51 - أولاد جلال', yalidineHome: 900, yalidineDesk: 500, noestHome: 1000, noestDesk: 600 },
    { code: 52, name: '52 - بني عباس', yalidineHome: 1200, yalidineDesk: 700, noestHome: 1200, noestDesk: 800 }, { code: 53, name: '53 - عين صالح', yalidineHome: 1300, yalidineDesk: 800, noestHome: 1800, noestDesk: 1200 }, { code: 54, name: '54 - عين قزام', yalidineHome: 1400, yalidineDesk: 900, noestHome: 2200, noestDesk: 1600 },
    { code: 55, name: '55 - تقرت', yalidineHome: 1000, yalidineDesk: 600, noestHome: 1100, noestDesk: 700 }, { code: 56, name: '56 - جانت', yalidineHome: 1400, yalidineDesk: 900, noestHome: 2200, noestDesk: 1600 }, { code: 57, name: '57 - المغير', yalidineHome: 900, yalidineDesk: 500, noestHome: 1100, noestDesk: 700 }, { code: 58, name: '58 - المنيعة', yalidineHome: 1000, yalidineDesk: 600, noestHome: 1100, noestDesk: 700 }
];

function switchLanguage(lang) {
    if (document.getElementById('admin-area-hub')) updateAdminHubLanguage();
    state.currentLang = lang; save(K.lang, lang);
    document.getElementById('html-root').setAttribute('lang', lang);
    document.getElementById('html-root').setAttribute('dir', lang === 'ar' ? 'rtl' : 'ltr');
    const langLabel = lang === 'ar' ? 'FR' : 'AR';
    const langBtn = document.getElementById('lang-btn-text'); if (langBtn) langBtn.textContent = langLabel;
    const mobileLangBtn = document.getElementById('mobile-lang-btn-text'); if (mobileLangBtn) mobileLangBtn.textContent = langLabel;
    document.querySelectorAll('[data-i18n]').forEach(el => { const k = el.getAttribute('data-i18n'); if (i18n[lang][k]) el.textContent = i18n[lang][k]; });
    document.querySelectorAll('[data-i18n-placeholder]').forEach(el => { const k = el.getAttribute('data-i18n-placeholder'); if (i18n[lang][k]) el.setAttribute('placeholder', i18n[lang][k]); });
    
    renderShop(); renderCategories(); renderCart(); renderMyOrders(); renderCustomerMessages(); renderMyRequests(); renderProfile(); renderNewProducts(); renderWishlist(); if (window.renderCustomerNotifications) window.renderCustomerNotifications();
    applyPOSTranslations();
    if (document.getElementById('sec-pos')?.style.display !== 'none') { renderPOSProducts(); renderPOSCart(); refreshPOSSales(); }
    const adminTitle = document.getElementById('admin-page-title'); if (adminTitle) { const activeAdmin = document.querySelector('.admin-nav a.active'); const sec = activeAdmin?.getAttribute('onclick')?.match(/adminGo\(['"]([^'"]+)/)?.[1]; const titleKey = sec === 'orders' ? 'admin_orders' : sec === 'products' ? 'admin_products' : sec === 'out-of-stock' ? 'admin_out_of_stock' : sec === 'customers' ? 'admin_customers' : sec === 'messages' ? 'admin_messages' : sec === 'expenses' ? 'admin_expenses' : sec === 'reports' ? 'admin_reports' : sec === 'settings' ? 'admin_settings' : sec === 'requests' ? 'admin_requests' : sec === 'analytics' ? null : 'admin_home'; if (titleKey && i18n[lang][titleKey]) adminTitle.textContent = i18n[lang][titleKey]; else if (sec === 'analytics') adminTitle.textContent = lang === 'ar' ? 'إحصائيات المتجر' : 'Statistiques du magasin'; }
    const stationLabel = document.querySelector('#group-station label'); if (stationLabel) stationLabel.textContent = lang === 'ar' ? '📍 اختر مكتب NOEST' : '📍 Choisissez un bureau NOEST';
    if (document.getElementById('sec-dashboard') && document.getElementById('sec-dashboard').style.display !== 'none') renderAdminHome();
    if (document.getElementById('sec-orders') && document.getElementById('sec-orders').style.display !== 'none') renderAdminOrdersList();
    if (document.getElementById('sec-products') && document.getElementById('sec-products').style.display !== 'none') renderAdminProducts();
    if (document.getElementById('sec-out-of-stock') && document.getElementById('sec-out-of-stock').style.display !== 'none') renderOutOfStockProducts();
    if (document.getElementById('sec-customers') && document.getElementById('sec-customers').style.display !== 'none') renderAdminCustomers();
    if (document.getElementById('sec-messages') && document.getElementById('sec-messages').style.display !== 'none') renderAdminMessages();
    if (document.getElementById('sec-expenses') && document.getElementById('sec-expenses').style.display !== 'none') renderAdminExpenses();
    if (document.getElementById('sec-reports') && document.getElementById('sec-reports').style.display !== 'none') renderAdminReports();
    if (document.getElementById('sec-requests') && document.getElementById('sec-requests').style.display !== 'none') renderAdminRequests();
    if (document.getElementById('sec-debts') && document.getElementById('sec-debts').style.display !== 'none') renderAdminDebts();
    if (document.getElementById('sec-settings') && document.getElementById('sec-settings').style.display !== 'none') { renderAdminSettings(); }
    toast(lang === 'ar' ? 'تم التحويل للعربية' : 'Langue changée');
}
window.switchLanguage = switchLanguage;

function updateUIBasedOnSession() {
    const topNav = document.getElementById('store-nav-container');
    const contactBtn = document.getElementById('btn-contact-us');
    const mobileContactBtn = document.getElementById('mobile-contact-btn');
    const logoutBtn = document.getElementById('btn-logout-header');
    const categoriesTab = document.querySelector('#mobile-bottom-nav [data-mobile-page="categories"]');
    const shopScreen = document.getElementById('screen-shop');
    const isCustomer = Boolean(state.session && state.session.role === 'customer');
    if (categoriesTab) categoriesTab.style.display = isCustomer ? 'flex' : 'none';
    if (shopScreen) shopScreen.classList.toggle('customer-session-active', isCustomer);
    if (topNav) topNav.style.display = 'none'; if (contactBtn) contactBtn.style.display = 'none'; if (mobileContactBtn) mobileContactBtn.style.display = 'none'; if (logoutBtn) logoutBtn.style.display = 'none';
    if (isCustomer) {
        if (topNav) topNav.style.display = 'block';
        if (contactBtn) contactBtn.style.display = 'flex';
        if (mobileContactBtn) mobileContactBtn.style.display = 'inline-flex';
        if (logoutBtn) logoutBtn.style.display = 'flex';
    }
    updateProductRequestButton();
}
window.updateUIBasedOnSession = updateUIBasedOnSession;

function goScreen(id) {
    // The package has a standalone admin.html as well as the combined index.html.
    // Fall back safely when a screen is not present in the current document.
    let target = document.getElementById(id);
    if (!target) target = document.getElementById('screen-admin-login') || document.getElementById('screen-shop') || document.querySelector('.screen');
    if (!target) return;
    document.querySelectorAll('.screen').forEach(screen => screen.classList.remove('active'));
    target.classList.add('active');
    updateUIBasedOnSession();
    window.scrollTo(0, 0);
}
window.goScreen = goScreen;

// Open the admin panel directly when the existing Firebase admin session is still active.
// Visiting the storefront must not force the administrator to authenticate again.
function openAdminEntry() {
    const user = Boolean(window.firebaseReady && typeof firebase !== 'undefined' && firebase.auth && firebase.auth().currentUser)
        ? firebase.auth().currentUser
        : null;
    if (user && user.uid === TD_ADMIN_UID) {
        goScreen('screen-admin');
        showAdminHub();
        return;
    }
    goScreen('screen-admin-login');
}
window.openAdminEntry = openAdminEntry;

function shopGo(id) {
    const allowedPages = new Set(['shop', 'wishlist', 'cart', 'orders', 'myrequests', 'messages', 'notifications', 'profile']);
    if (!allowedPages.has(id)) return;
    const targetPage = document.getElementById('s-' + id);
    const shopScreen = document.getElementById('screen-shop');
    if (!targetPage || !shopScreen) {
        console.error('Store page is missing:', 's-' + id);
        return;
    }
    if (!['profile', 'orders', 'messages', 'notifications', 'myrequests'].includes(id)) shopScreen.classList.remove('customer-menu-open');
    const customerPages = new Set(['orders', 'profile', 'messages', 'myrequests', 'wishlist', 'notifications']);
    if (customerPages.has(id) && (!state.session || state.session.role !== 'customer')) {
        toast(i18n[state.currentLang].login_first, 'error');
        openCustomerAuthModal();
        return;
    }
    document.querySelectorAll('#screen-shop .page').forEach(page => page.classList.remove('active'));
    targetPage.classList.add('active');
    const navMap = { shop: 0, orders: 1, messages: 2, notifications: 3, myrequests: 4, profile: 5 };
    document.querySelectorAll('.store-nav .nav-links li').forEach((item, index) => item.classList.toggle('active', navMap[id] === index));
    document.querySelectorAll('#mobile-bottom-nav .mobile-nav-item').forEach(item => {
        const page = item.dataset.mobilePage;
        const active = page === id || (page === 'categories' && id === 'shop');
        item.classList.toggle('active', active);
        item.setAttribute('aria-current', active ? 'page' : 'false');
    });
    try {
        if (id === 'shop') renderShop();
        else if (id === 'cart') renderCart();
        else if (id === 'orders') renderMyOrders();
        else if (id === 'profile') renderProfile();
        else if (id === 'messages') renderCustomerMessages();
        else if (id === 'notifications' && typeof window.renderCustomerNotifications === 'function') window.renderCustomerNotifications();
        else if (id === 'myrequests') renderMyRequests();
        else if (id === 'wishlist') renderWishlist();
    } catch (error) {
        console.error('Unable to render store page:', id, error);
    }
    window.scrollTo(0, 0);
}
window.shopGo = shopGo;

function openModal(id) { document.getElementById(id).classList.add('active'); }
window.openModal = openModal;
function closeModal(id) { document.getElementById(id).classList.remove('active'); if (id === 'm-product-form') window.pendingRequestId = null; }
window.closeModal = closeModal;

function adminLogout() { if (firebase.auth().currentUser) firebase.auth().signOut(); goScreen('screen-shop'); updateUIBasedOnSession(); toast('✅ ' + i18n[state.currentLang].logged_out); }
window.adminLogout = adminLogout;

function logoutCustomer() {
    state.session = null; save(K.session, null); closeModal('m-customer-auth'); state.wishlist = []; save(K.wishlist, []); updateWishlistBadge();
    updateUIBasedOnSession(); shopGo('shop'); toast('✅ ' + i18n[state.currentLang].logged_out);
}
window.logoutCustomer = logoutCustomer;

function updateProductRequestButton() {
    const btn = document.getElementById('btn-product-request'); if (!btn) return;
    if (state.session && state.session.role === 'customer') {
        const cust = state.customers.find(x => x.id === state.session.id);
        if (cust && cust.isTop === true) { btn.style.display = 'inline-flex'; return; }
    }
    btn.style.display = 'none';
}
window.updateProductRequestButton = updateProductRequestButton;

// Product stock is refreshed explicitly after POS sales and manual admin refreshes.
// Persist only public product projections so a page reload within the TTL does not
// repeat the same full catalog read from Supabase through the Worker.
const PRODUCT_CACHE_TTL_MS = 5 * 60 * 1000;
const PUBLIC_CATALOG_CACHE_KEYS = {
    featured: 'td_public_featured_catalog_v1',
    customer: 'td_customer_catalog_v1'
};

function readPublicCatalogCache(mode, now = Date.now()) {
    const key = PUBLIC_CATALOG_CACHE_KEYS[mode];
    if (!key) return null;
    try {
        const cached = JSON.parse(localStorage.getItem(key) || 'null');
        const savedAt = Number(cached?.savedAt);
        if (!Array.isArray(cached?.products) || !Number.isFinite(savedAt) ||
            savedAt <= 0 || now - savedAt < 0 || now - savedAt >= PRODUCT_CACHE_TTL_MS ||
            (mode === 'customer' && cached.complete !== true)) return null;
        return { products: sanitizePublicCatalogFallback(cached.products), savedAt };
    } catch (_) {
        return null;
    }
}

function writePublicCatalogCache(mode, products, complete = true) {
    const key = PUBLIC_CATALOG_CACHE_KEYS[mode];
    if (!key || !Array.isArray(products) || (mode === 'customer' && !complete)) return;
    try {
        localStorage.setItem(key, JSON.stringify({
            savedAt: Date.now(),
            complete: mode === 'customer' ? complete : true,
            products: sanitizePublicCatalogFallback(products)
        }));
    } catch (error) {
        // The persistent cache is an optimization only; quota failures never block the live catalog.
        console.warn('Public catalog cache save failed:', error);
    }
}
// Store branding and delivery settings change rarely; admins can force-refresh after edits.
const SETTINGS_CACHE_TTL_MS = 15 * 60 * 1000;
// Admin-only datasets are refreshed on demand and periodically, not on every poll.
const ADMIN_DATA_CACHE_TTL_MS = 10 * 60 * 1000;
// Private orders stay in this admin session's memory; never use a shared/CDN cache.
// Three minutes reduces duplicate list reads while keeping the dashboard reasonably fresh.
const ADMIN_ORDERS_CACHE_TTL_MS = 90 * 1000;
let lastAdminDataFetchAt = 0;
let lastAdminOrdersFetchAt = 0;
function invalidateAdminOrdersCache() { lastAdminOrdersFetchAt = 0; }
let lastProductsFetchAt = 0;
let lastCatalogMode = null;
let lastSettingsFetchAt = 0;
let catalogLoading = true;
let loadRefreshInProgress = false;
let customerCatalogHasMore = false;
let customerCatalogNextOffset = 0;
let customerCatalogFullyLoaded = false;
let customerCatalogLoadingMore = false;
let customerCatalogLoadPromise = null;

async function loadOrdersListener(options = {}) {
    // All storefront and private-data reads are routed through the authenticated Worker.
    // A manual refresh may wait for the current refresh instead of silently doing nothing.
    if (loadRefreshInProgress) {
        if (!options.forceWait) return;
        while (loadRefreshInProgress) await new Promise(resolve => setTimeout(resolve, 50));
    }
    loadRefreshInProgress = true;
    try {
        const now = Date.now();
        const currentFirebaseUser = Boolean(window.firebaseReady && typeof firebase !== 'undefined' && firebase.auth && firebase.auth().currentUser);
        const isFirebaseAdmin = currentFirebaseUser && firebase.auth().currentUser.uid === TD_ADMIN_UID;
        const isAdminCatalogUser = isFirebaseAdmin || (state.session && state.session.role === 'admin');
        const isCustomerCatalogUser = Boolean(state.session && state.session.role === 'customer' && !isFirebaseAdmin);
        const catalogMode = isAdminCatalogUser ? 'admin' : (isCustomerCatalogUser ? 'customer' : 'featured');
        if (!options.forceProducts && (lastCatalogMode !== catalogMode || !lastProductsFetchAt) &&
            (catalogMode === 'customer' || catalogMode === 'featured')) {
            const cachedCatalog = readPublicCatalogCache(catalogMode, now);
            if (cachedCatalog) {
                state.products = cachedCatalog.products;
                lastCatalogMode = catalogMode;
                lastProductsFetchAt = cachedCatalog.savedAt;
                catalogLoading = false;
            }
        }
        const shouldFetchProducts = options.forceProducts || lastCatalogMode !== catalogMode || !lastProductsFetchAt || (now - lastProductsFetchAt) >= PRODUCT_CACHE_TTL_MS;
        const shouldFetchSettings = options.forceSettings || !state.settings || (now - lastSettingsFetchAt) >= SETTINGS_CACHE_TTL_MS;

        const settingsTask = (async () => {
            if (!shouldFetchSettings) return true;
            try {
                const settings = await fetchPublicSettingsViaWorker({ includeFeaturedCatalog: catalogMode === 'featured' && shouldFetchProducts });
                state.settings = settings;
                save(K.settings, settings);
                lastSettingsFetchAt = Date.now();
                renderPromoBanner();
                updateStoreBranding();
                return true;
            } catch (settingsError) {
                console.error('Public settings Worker read failed:', settingsError.message || settingsError);
                return false;
            }
        })();

        const productsTask = (async () => {
            if (!shouldFetchProducts) return;
            try {
                let products;
                if (isAdminCatalogUser) {
                    // Product management and POS still need the private cost field.
                    products = await fetchAdminProductsViaWorker();
                } else if (isCustomerCatalogUser) {
                    const firstPage = await fetchPublicCustomerCatalogPageViaWorker(0);
                    products = firstPage.products;
                    customerCatalogHasMore = firstPage.pagination.hasMore;
                    customerCatalogNextOffset = firstPage.pagination.nextOffset;
                    customerCatalogFullyLoaded = !customerCatalogHasMore;
                } else {
                    // Guests receive only the server-selected featured catalog, not the full catalog.
                    await settingsTask;
                    products = await fetchPublicFeaturedProductsViaWorker();
                }
                if (Array.isArray(products)) {
                    state.products = products;
                    save(K.products, products);
                    // Keep the out-of-stock sidebar badge and list synchronized
                    // whenever the authenticated admin catalog is refreshed.
                    if (isAdminCatalogUser) renderOutOfStockProducts();
                    lastProductsFetchAt = Date.now();
                    lastCatalogMode = catalogMode;
                    if (catalogMode === 'featured') {
                        writePublicCatalogCache(catalogMode, products);
                    } else if (catalogMode === 'customer' && customerCatalogFullyLoaded) {
                        writePublicCatalogCache(catalogMode, products, true);
                    }
                    catalogLoading = false;
                } else {
                    throw new Error('Invalid catalog response');
                }
            } catch (productsFetchError) {
                console.error('Catalog request failed:', productsFetchError.message || productsFetchError);
                if (catalogLoading || lastCatalogMode !== catalogMode) {
                    const fallback = load(K.products, []);
                    const featuredIds = new Set(getFeaturedProductIds());
                    state.products = isAdminCatalogUser
                        ? fallback
                        : sanitizePublicCatalogFallback(isCustomerCatalogUser
                            ? fallback
                            : fallback.filter(product => featuredIds.has(String(product.id))));
                    catalogLoading = false;
                }
            }
        })();



        // Render the catalog immediately when products arrive. Do not make the
        // storefront wait for the independent public-settings Worker request.
        await productsTask;

        if (!catalogLoading) {
            renderCategories();
            renderShop();
            // The admin product screen may have rendered before the asynchronous
            // catalog request completed. Refresh both admin views after live data arrives.
            if (typeof renderAdminProducts === 'function') {
                renderAdminProducts(adminProductListView || 'all', adminProductCategoryFilter ?? null);
            }
            if (typeof renderAdminProductCategories === 'function') {
                renderAdminProductCategories();
            }
            // POS may have been opened before the asynchronous product catalog arrived.
            const posSection = document.getElementById('sec-pos');
            if (posSection && posSection.style.display !== 'none') {
                renderPOSProducts();
                renderPOSCart();
                refreshPOSSales();
            }
        }

        // Settings can finish afterwards; their own task updates the banner and branding.
        await settingsTask;
        
        if (state.session && state.session.role === 'customer' && !isFirebaseAdmin) {
            // Customer-private orders/messages are fetched only through the signed-session Worker.
            try {
                const customerData = await fetchCustomerDataViaWorker(state.session.customerToken);
                // Refresh the signed-in customer's canonical profile from the server on every private-data refresh.
                if (customerData.customer && String(customerData.customer.id) === String(state.session.id)) {
                    const profileIndex = state.customers.findIndex(x => String(x.id) === String(state.session.id));
                    if (profileIndex >= 0) state.customers[profileIndex] = { ...state.customers[profileIndex], ...customerData.customer };
                    else state.customers.push(customerData.customer);
                    save(K.customers, state.customers);
                    state.wishlist = Array.isArray(customerData.customer.wishlist) ? customerData.customer.wishlist : [];
                    save(K.wishlist, state.wishlist);
                    updateWishlistBadge();
                    // The customer profile is a page (s-profile), not a modal.
                    // Refresh visible fields after the server's canonical profile arrives.
                    const profilePage = document.getElementById('s-profile');
                    if (profilePage?.classList.contains('active')) renderProfile();
                }
                if (Array.isArray(customerData.orders)) { state.orders = customerData.orders; save(K.orders, customerData.orders); }
                if (Array.isArray(customerData.messages)) { state.messages = customerData.messages; save(K.messages, customerData.messages); }
                if (Array.isArray(customerData.requests)) { state.requests = customerData.requests; save(K.requests, customerData.requests); }
            } catch (customerDataError) {
                console.error('Customer Worker data read failed:', customerDataError.message || customerDataError);
                // Do not query private Supabase tables directly from the customer browser.
                state.orders = [];
                state.messages = [];
            }
        } else if (isFirebaseAdmin) {
            // Private admin orders use a short in-memory session cache only.
            // Manual refreshes and successful order mutations explicitly bypass it.
            const shouldRefreshOrders = options.forceOrders || !lastAdminOrdersFetchAt ||
                (now - lastAdminOrdersFetchAt) >= ADMIN_ORDERS_CACHE_TTL_MS;
            if (shouldRefreshOrders) {
                try {
                    const orders = await fetchAdminOrdersViaWorker();
                    state.orders = orders;
                    save(K.orders, orders);
                    lastAdminOrdersFetchAt = Date.now();
                } catch (ordersError) {
                    console.error('Admin Worker orders read failed:', ordersError.message || ordersError);
                    // Keep the last known orders visible; a failed request never refreshes the cache timestamp.
                }
            }
        } else {
            // Visitors must never fetch the private orders table.
            state.orders = [];
        }

       if (isFirebaseAdmin || (state.session && state.session.role === 'admin')) {
            // Keep admin-only datasets warm for a short period instead of downloading
            // every table again whenever an order/message event triggers a refresh.
            const shouldRefreshAdminData = options.forceAdminData || !lastAdminDataFetchAt || (now - lastAdminDataFetchAt) >= ADMIN_DATA_CACHE_TTL_MS;
            if (shouldRefreshAdminData) {
                try {
                    const adminData = await fetchAdminDataViaWorker();
                    if (adminData.settings && typeof adminData.settings === 'object') { state.settings = adminData.settings; save(K.settings, adminData.settings); }
                    if (Array.isArray(adminData.customers)) { state.customers = adminData.customers; save(K.customers, adminData.customers); renderAdminCustomers(document.getElementById('admin-customer-search')?.value || ''); }
                    if (Array.isArray(adminData.messages)) { state.messages = adminData.messages; save(K.messages, adminData.messages); }
                    if (typeof renderAdminMessages === 'function') renderAdminMessages();
                    if (Array.isArray(adminData.requests)) { state.requests = adminData.requests; save(K.requests, adminData.requests); }
                    if (Array.isArray(adminData.expenses)) { state.expenses = adminData.expenses; save(K.expenses, adminData.expenses); }
                    lastAdminDataFetchAt = now;
                } catch (adminDataError) {
                    console.error('Admin Worker data read failed:', adminDataError.message || adminDataError);
                    // Keep the last local cache visible if the API is temporarily unavailable.
                }
            }
        }

        renderShop(); renderCategories(); renderMyOrders();
        // Do not replace the order cards while the administrator is interacting
        // with a native status selector; mobile browsers close it if its DOM node is removed.
        const orderStatusSelectorActive = document.activeElement?.matches('#a-orders-list select');
        if (!orderStatusSelectorActive) renderAdminOrdersList();
        renderAdminHome(); updateAdminBadges();
        renderPromoBanner(); updateStoreBranding(); renderSliderAd();
    } catch (error) {
        console.error('Supabase refresh failed:', error);
        if (catalogLoading) {
            // If the live catalog request itself failed, fall back only after that failure is known.
            state.products = load(K.products, []);
            catalogLoading = false;
            renderCategories();
            renderShop();
        }
        return false;
    }
    finally { loadRefreshInProgress = false; }
    return true;
}
window.loadOrdersListener = loadOrdersListener;

async function ensureFullCustomerCatalog() {
    if (!(state.session && state.session.role === 'customer') || customerCatalogFullyLoaded) return true;
    if (customerCatalogLoadPromise) return customerCatalogLoadPromise;
    customerCatalogLoadPromise = (async () => {
        while (customerCatalogLoadingMore) await new Promise(resolve => setTimeout(resolve, 40));
        while (customerCatalogHasMore) {
            const requestedOffset = customerCatalogNextOffset;
            const page = await fetchPublicCustomerCatalogPageViaWorker(requestedOffset);
            if (page.pagination.nextOffset <= requestedOffset || page.pagination.nextOffset > 50000) {
                throw new Error(state.currentLang === 'fr' ? 'Pagination du catalogue invalide.' : 'تسلسل صفحات المنتجات غير صالح.');
            }
            lastProductsFetchAt = Date.now();
            const known = new Set(state.products.map(product => String(product.id)));
            for (const product of page.products) {
                if (!known.has(String(product.id))) state.products.push(product);
            }
            customerCatalogHasMore = page.pagination.hasMore;
            customerCatalogNextOffset = page.pagination.nextOffset;
            if (!page.products.length && customerCatalogHasMore) {
                throw new Error(state.currentLang === 'fr' ? 'Le catalogue n’a pas avancé. Réessayez.' : 'لم تتقدم صفحات المنتجات. حاول مجدداً.');
            }
        }
        customerCatalogFullyLoaded = true;
        lastProductsFetchAt = Date.now();
        writePublicCatalogCache('customer', state.products, true);
        save(K.products, state.products);
        return true;
    })().finally(() => { customerCatalogLoadPromise = null; });
    return customerCatalogLoadPromise;
}
async function loadMoreCustomerProducts() {
    if (!(state.session && state.session.role === 'customer') || !customerCatalogHasMore || customerCatalogLoadingMore || customerCatalogLoadPromise) return;
    customerCatalogLoadingMore = true;
    renderShop();
    try {
        const requestedOffset = customerCatalogNextOffset;
        const page = await fetchPublicCustomerCatalogPageViaWorker(requestedOffset);
        if (page.pagination.nextOffset <= requestedOffset || page.pagination.nextOffset > 50000) {
            throw new Error(state.currentLang === 'fr' ? 'Pagination du catalogue invalide.' : 'تسلسل صفحات المنتجات غير صالح.');
        }
        lastProductsFetchAt = Date.now();
        const known = new Set(state.products.map(product => String(product.id)));
        for (const product of page.products) {
            if (!known.has(String(product.id))) state.products.push(product);
        }
        customerCatalogHasMore = page.pagination.hasMore;
        customerCatalogNextOffset = page.pagination.nextOffset;
        customerCatalogFullyLoaded = !customerCatalogHasMore;
        if (customerCatalogFullyLoaded) {
            lastProductsFetchAt = Date.now();
            writePublicCatalogCache('customer', state.products, true);
        }
        save(K.products, state.products);
        renderCategories();
        renderShop();
    } catch (error) {
        console.error('Customer catalog page failed:', error);
        toast(error.message || (state.currentLang === 'fr' ? 'Chargement impossible.' : 'تعذر تحميل المزيد من المنتجات.'), 'error');
    } finally {
        customerCatalogLoadingMore = false;
        renderShop();
    }
}
window.loadMoreCustomerProducts = loadMoreCustomerProducts;

let adminLiveRefreshTimer = null;

function setupRealtimeListeners() {
    if (adminLiveRefreshTimer) {
        clearInterval(adminLiveRefreshTimer);
        adminLiveRefreshTimer = null;
    }
    
    // هذا السطر هو التعديل: يسمح للمدير بالاتصال حتى لو لم يكن Firebase نشطاً
    const firebaseUser = Boolean(window.firebaseReady && typeof firebase !== 'undefined' && firebase.auth && firebase.auth().currentUser);
    const isAdmin = (firebaseUser && firebase.auth().currentUser.uid === TD_ADMIN_UID) || (state.session && state.session.role === 'admin');
    
    if (!isAdmin) return; 
    
    // Orders and messages are private: refresh them through the Firebase-verified Worker.
    // Poll only while the admin app is visible; this avoids exposing private tables to browser realtime.
    adminLiveRefreshTimer = setInterval(() => {
        if (document.visibilityState !== 'visible' || loadRefreshInProgress) return;
        const stillAdmin = (window.firebaseReady && typeof firebase !== 'undefined' && firebase.auth &&
            firebase.auth().currentUser && firebase.auth().currentUser.uid === TD_ADMIN_UID) ||
            (state.session && state.session.role === 'admin');
        if (!stillAdmin) {
            clearInterval(adminLiveRefreshTimer);
            adminLiveRefreshTimer = null;
            return;
        }
        const now = Date.now();
        // Both refresh paths share this gate so orders are downloaded at most
        // once every two minutes unless the administrator refreshes manually.
        if (now - lastAdminPollAt < 120000) return;
        lastAdminPollAt = now;
        loadOrdersListener()
            .catch(error => console.warn('Live admin refresh failed:', error.message || error));
    }, 60000);

    // Product rows are no longer exposed through the browser's Supabase role.
    // The role-aware Worker loader refreshes the catalog on its normal TTL instead.
}
window.setupRealtimeListeners = setupRealtimeListeners;

// Manual admin refresh: fetch the current catalog/settings and admin data on demand.
let adminRefreshRunning = false;
async function adminRefreshAll() {
    if (adminRefreshRunning) return;
    if (!TD_ADMIN_API_URL) {
        toast(state.currentLang === 'fr' ? 'Les services du magasin ne sont pas configurés.' : 'خدمات المتجر غير مهيأة.', 'error');
        return;
    }
    adminRefreshRunning = true;
    const btn = document.querySelector('.admin-manual-refresh');
    const icon = document.getElementById('admin-refresh-icon');
    if (btn) btn.disabled = true;
    if (icon) icon.classList.add('fa-spin');
    try {
        lastProductsFetchAt = 0;
        lastSettingsFetchAt = 0;
        const refreshed = await loadOrdersListener({ forceProducts: true, forceSettings: true, forceAdminData: true, forceOrders: true, forceWait: true });
        if (refreshed !== true) throw new Error('Refresh did not complete');
        const msg = state.currentLang === 'fr' ? 'Mise à jour terminée.' : 'تم التحديث بنجاح.';
        toast('✓ ' + msg);
        const title = state.currentLang === 'fr' ? 'Dernière mise à jour' : 'آخر تحديث';
        if (btn) { btn.title = title + ': ' + new Date().toLocaleTimeString(); }
    } catch (err) {
        console.error('Manual refresh failed:', err);
        toast(state.currentLang === 'fr' ? 'Échec de la mise à jour.' : 'فشل التحديث.', 'error');
    } finally {
        adminRefreshRunning = false;
        if (btn) btn.disabled = false;
        if (icon) icon.classList.remove('fa-spin');
    }
}
window.adminRefreshAll = adminRefreshAll;

// Scheduled catalog refresh through the Worker. The browser does not use Supabase Realtime.
let catalogFallbackTimer = null;
let lastAdminPollAt = 0;
function startCatalogFallbackRefresh() {
    if (catalogFallbackTimer) clearInterval(catalogFallbackTimer);
    catalogFallbackTimer = setInterval(async () => {
        if (document.hidden || !TD_ADMIN_API_URL || loadRefreshInProgress) return;
        const now = Date.now();
        const firebaseAdmin = Boolean(window.firebaseReady && typeof firebase !== 'undefined' && firebase.auth && firebase.auth().currentUser && firebase.auth().currentUser.uid === TD_ADMIN_UID);
        const adminSession = firebaseAdmin || (state.session && state.session.role === 'admin');
        if (adminSession && now - lastAdminPollAt >= 120000) {
            lastAdminPollAt = now;
            loadOrdersListener().catch(error => console.warn('Admin Worker refresh failed:', error.message || error));
        }
        if (now - lastProductsFetchAt < PRODUCT_CACHE_TTL_MS) return;
        // Reuse the same role-aware loader: guests must never fall back to a full
        // products SELECT when a Worker refresh is unavailable.
        loadOrdersListener({ forceProducts: true })
            .catch(err => console.warn('Catalog fallback refresh failed:', err));
    }, 60000);
}


// Reduce image work on long product lists: defer off-screen images and decode asynchronously.
(function enableLazyImageHints() {
    const applyHints = root => {
        if (!root || !root.querySelectorAll) return;
        root.querySelectorAll('img').forEach(img => {
            if (!img.hasAttribute('loading')) img.setAttribute('loading', 'lazy');
            if (!img.hasAttribute('decoding')) img.setAttribute('decoding', 'async');
        });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => applyHints(document), { once: true });
    else applyHints(document);
    if (typeof MutationObserver !== 'undefined' && document.documentElement) {
        const observer = new MutationObserver(records => records.forEach(record => record.addedNodes.forEach(node => {
            if (node.nodeType === 1) { if (node.tagName === 'IMG') { if (!node.hasAttribute('loading')) node.loading = 'lazy'; if (!node.hasAttribute('decoding')) node.decoding = 'async'; } applyHints(node); }
        })));
        observer.observe(document.documentElement, { childList: true, subtree: true });
    }
})();

document.addEventListener('DOMContentLoaded', () => {
    // Do not paint an old product catalog on first load; wait for the current Supabase catalog.
    state.products = []; state.orders = load(K.orders, []); state.expenses = load(K.expenses, []); state.settings = load(K.settings, state.settings);
    state.customers = load(K.customers, []); save(K.customers, state.customers); state.messages = load(K.messages, []); state.requests = load(K.requests, []); state.session = load(K.session, null);
    state.cart = load(K.cart, []); state.currentLang = load(K.lang, 'ar'); state.wishlist = load(K.wishlist, []);

    // Silently renew active customer sessions on startup and when returning to the tab.
    if (state.session?.role === 'customer') ensureFreshCustomerSession().catch(error => {
        if (error.code !== 'CUSTOMER_SESSION_EXPIRED') console.warn('Customer session renewal deferred:', error);
    });
    const renewCustomerSessionOnReturn = () => {
        if (document.visibilityState === 'visible' && state.session?.role === 'customer') {
            ensureFreshCustomerSession().catch(error => {
                if (error.code !== 'CUSTOMER_SESSION_EXPIRED') console.warn('Customer session renewal deferred:', error);
            });
        }
    };
    document.addEventListener('visibilitychange', renewCustomerSessionOnReturn);
    window.addEventListener('focus', renewCustomerSessionOnReturn);

    if (state.currentLang !== 'ar') switchLanguage(state.currentLang);
    renderCategories(); renderShop(); renderPromoBanner(); updateStoreBranding(); updateUIBasedOnSession(); updateCartBadge(); updateWishlistBadge();

    (function initAdminLongPress() {
        const desktopButton = document.getElementById('lang-btn');
        const mobileButton = document.getElementById('mobile-lang-btn');

        // Keep the original simple pointer behavior on desktop.
        if (desktopButton) {
            let timer = null;
            let progressFrame = null;
            let startedAt = 0;
            let triggered = false;
            let progress = null;

            const clearPress = () => {
                clearTimeout(timer);
                if (progressFrame) cancelAnimationFrame(progressFrame);
                timer = null;
                progressFrame = null;
                if (progress) progress.remove();
                progress = null;
            };

            desktopButton.addEventListener('pointerdown', (event) => {
                if (event.pointerType === 'mouse' && event.button !== 0) return;
                clearPress();
                triggered = false;
                startedAt = Date.now();
                progress = document.createElement('span');
                progress.className = 'lang-press-progress';
                desktopButton.appendChild(progress);

                timer = setTimeout(() => {
                    triggered = true;
                    clearPress();
                    if (navigator.vibrate) navigator.vibrate(100);
                    openAdminEntry();
                }, 5000);

                const animate = () => {
                    const value = Math.min((Date.now() - startedAt) / 5000, 1);
                    if (progress) progress.style.setProperty('--p', value);
                    if (value < 1) progressFrame = requestAnimationFrame(animate);
                };
                progressFrame = requestAnimationFrame(animate);
            });
            const endDesktopPress = () => { if (!triggered) clearPress(); };
            desktopButton.addEventListener('pointerup', endDesktopPress);
            desktopButton.addEventListener('pointerleave', endDesktopPress);
            desktopButton.addEventListener('pointercancel', endDesktopPress);
            desktopButton.addEventListener('click', (event) => {
                if (triggered) {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    triggered = false;
                    return;
                }
                switchLanguage(state.currentLang === 'ar' ? 'fr' : 'ar');
            }, true);
        }

        // On phones use native touch events only. This avoids pointer-capture and
        // pointerleave differences between mobile browsers. A short tap is still
        // handled by the button's existing inline switchLanguage() action.
        if (mobileButton) {
            let timer = null;
            let progressFrame = null;
            let startedAt = 0;
            let triggered = false;
            let suppressClick = false;
            let progress = null;

            const clearMobilePress = () => {
                clearTimeout(timer);
                if (progressFrame) cancelAnimationFrame(progressFrame);
                timer = null;
                progressFrame = null;
                if (progress) progress.remove();
                progress = null;
            };

            mobileButton.addEventListener('touchstart', (event) => {
                if (event.touches.length !== 1) return;
                clearMobilePress();
                triggered = false;
                startedAt = Date.now();
                progress = document.createElement('span');
                progress.className = 'lang-press-progress';
                progress.style.cssText = 'position:absolute;inset:0;pointer-events:none;border-radius:inherit;background:rgba(37,99,235,.18);transform:scaleX(0);transform-origin:left;z-index:5;';
                mobileButton.appendChild(progress);

                timer = setTimeout(() => {
                    triggered = true;
                    suppressClick = true;
                    clearMobilePress();
                    if (navigator.vibrate) navigator.vibrate(100);
                    openAdminEntry();
                }, 5000);

                const animate = () => {
                    const value = Math.min((Date.now() - startedAt) / 5000, 1);
                    if (progress) progress.style.transform = 'scaleX(' + value + ')';
                    if (value < 1) progressFrame = requestAnimationFrame(animate);
                };
                progressFrame = requestAnimationFrame(animate);
            }, { passive: true });

            const endMobilePress = () => {
                clearMobilePress();
            };
            mobileButton.addEventListener('touchend', endMobilePress, { passive: true });
            mobileButton.addEventListener('touchcancel', endMobilePress, { passive: true });
            mobileButton.addEventListener('click', (event) => {
                if (suppressClick || triggered) {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    suppressClick = false;
                    triggered = false;
                }
            }, true);
            mobileButton.addEventListener('contextmenu', (event) => event.preventDefault());
        }
    })();

    if (TD_ADMIN_API_URL) {
        loadOrdersListener();
        startCatalogFallbackRefresh();
    } else {
        // If Supabase is unavailable, use the saved catalog only as a last-resort fallback.
        state.products = load(K.products, []);
        catalogLoading = false;
        renderCategories();
        renderShop();
    }

    const adminForm = document.getElementById('admin-login-form');
    if (adminForm) {
        adminForm.addEventListener('submit', (e) => {
            e.preventDefault();
            const email = document.getElementById('admin-login-email').value.trim(); const enteredPass = document.getElementById('admin-login-pass').value.trim();
            if (!window.firebaseReady || typeof firebase === 'undefined' || !firebase.auth) {
                toast(state.currentLang === 'fr' ? 'Le service de connexion est indisponible.' : 'خدمة تسجيل دخول المدير غير متاحة حالياً.', 'error');
                return;
            }
            firebase.auth().signInWithEmailAndPassword(email, enteredPass)
                .then(() => { document.getElementById('admin-login-email').value = ''; document.getElementById('admin-login-pass').value = ''; goScreen('screen-admin'); showAdminHub(); toast('✅ ' + i18n[state.currentLang].welcome_back); })
                .catch((error) => { console.error(error); toast('❌ ' + error.message, 'error'); if (navigator.vibrate) navigator.vibrate(200); });
        });
    }

    if (window.firebaseReady && typeof firebase !== 'undefined' && firebase.auth) {
        firebase.auth().onAuthStateChanged((user) => {
            if (!user && document.getElementById('screen-admin')?.classList.contains('active')) { goScreen('screen-shop'); }
            setupRealtimeListeners();
            Promise.resolve(loadOrdersListener()).catch((error) => console.error('loadOrdersListener failed after auth change:', error));
        });
    }

    // Support a direct admin entry URL (also used by the legacy admin.html redirect).
    if (new URLSearchParams(window.location.search).get('admin') === '1') openAdminEntry();
});

function renderPromoBanner() { 
    const container = document.getElementById('promo-banner-container'); const textEl = document.getElementById('promo-scrolling-text'); 
    if (!container || !textEl) return; 
    if (state.settings.promoActive && state.settings.promoText) { 
        const safePromoText = esc(state.settings.promoText);
        const repeatedText = `🌟 ${safePromoText} &nbsp;&nbsp;&nbsp;&nbsp; ✦ &nbsp;&nbsp;&nbsp;&nbsp; ${safePromoText} &nbsp;&nbsp;&nbsp;&nbsp; ✦ &nbsp;&nbsp;&nbsp;&nbsp; ${safePromoText} &nbsp;&nbsp;&nbsp;&nbsp; 🌟`;
        textEl.innerHTML = repeatedText; 
        const duration = Math.max(10, state.settings.promoText.length * 0.3); textEl.style.animation = `marquee ${duration}s linear infinite`;
        container.style.display = 'block'; 
    } else { container.style.display = 'none'; } 
}
window.renderPromoBanner = renderPromoBanner;

function updateStoreBranding() {
    const nameEl = document.getElementById('shop-name-header');
    if (nameEl && state.settings.shopName) nameEl.textContent = state.settings.shopName;
    const logoEl = document.getElementById('shop-logo-img-container');
    if (!logoEl) return;

    const defaultLogo = 'icon-192.png?v=4';
    const customLogo = String(state.settings.logoUrl || '').trim();
    const img = document.createElement('img');
    img.className = 'brand-logo-image';
    img.alt = 'Thier Décor';
    img.onerror = function () {
        if (this.dataset.fallbackApplied === '1') return;
        this.dataset.fallbackApplied = '1';
        this.src = defaultLogo;
        logoEl.style.background = '#fff';
    };
    img.src = customLogo || defaultLogo;
    logoEl.replaceChildren(img);
    logoEl.style.background = '#fff';
    logoEl.style.color = 'transparent';
}
window.updateStoreBranding = updateStoreBranding;

function getFeaturedProductIds() {
    const stored = state.settings?.customPrices?.__featuredProductIds;
    return Array.isArray(stored) ? stored.map(String) : [];
}
function getFeaturedProducts() {
    const ids = getFeaturedProductIds();
    return ids.length ? ids.map(id => state.products.find(p => String(p.id) === id)).filter(Boolean) : [];
}
function normalizeStoreCategory(value) {
    return String(value || '')
        .normalize('NFKC')
        .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLocaleLowerCase();
}
window.normalizeStoreCategory = normalizeStoreCategory;
function renderCategories() {
    const c = document.getElementById('store-categories'); if (!c) return;
    const products = Array.isArray(state.products) ? state.products : [];
    const categoryMap = new Map();
    products.forEach(product => {
        const label = String(product.category || '').trim();
        const key = normalizeStoreCategory(label);
        if (key && !categoryMap.has(key)) categoryMap.set(key, label);
    });
    const storedOrder = Array.isArray(state.settings?.customPrices?.__categoryOrder)
        ? state.settings.customPrices.__categoryOrder.map(normalizeStoreCategory) : [];
    const orderedCategories = [...categoryMap.values()].sort((a, b) => {
        const ai = storedOrder.indexOf(normalizeStoreCategory(a));
        const bi = storedOrder.indexOf(normalizeStoreCategory(b));
        if (ai < 0 && bi < 0) return 0;
        if (ai < 0) return 1;
        if (bi < 0) return -1;
        return ai - bi;
    });
    const categories = ['all', ...orderedCategories];
    c.innerHTML = categories.map(cat => {
        const isAll = cat === 'all';
        const label = isAll ? i18n[state.currentLang].all : cat;
        const active = isAll ? currentCategory === 'all' : normalizeStoreCategory(cat) === normalizeStoreCategory(currentCategory);
        return `<button type="button" class="category-item category-text-item ${active ? 'active' : ''}" data-store-category="${esc(cat)}" aria-pressed="${active ? 'true' : 'false'}"><span class="category-label">${esc(label)}</span></button>`;
    }).join('');
    if (state.session && state.session.role === 'customer' && customerCatalogHasMore) {
        const label = state.currentLang === 'fr' ? 'Charger toutes les catégories' : 'تحميل بقية الأصناف';
        c.insertAdjacentHTML('beforeend', '<button type="button" class="category-item category-text-item" onclick="ensureFullCustomerCatalog().then(renderCategories).then(renderShop).catch(error=>toast(error.message, \'error\'))">' + label + '</button>');
    }
}
window.renderCategories = renderCategories;

async function filterByCategory(cat) {
    currentCategory = cat;
    if (state.session && state.session.role === 'customer') {
        try { await ensureFullCustomerCatalog(); }
        catch (error) { toast(error.message || 'تعذر تحميل منتجات الصنف بالكامل.', 'error'); return; }
    }
    renderCategories();
    const search = document.getElementById('shop-search-input') || document.querySelector('#screen-shop .header-search input');
    if (search) search.value = '';
    const sort = document.getElementById('shop-sort');
    if (sort) sort.value = 'default';
    renderShop();
    const section = document.getElementById('featured-products-section');
    if (section && cat !== 'all' && window.matchMedia('(max-width: 680px)').matches) {
        window.requestAnimationFrame(() => section.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    }
}
window.filterByCategory = filterByCategory;
document.addEventListener('click', event => {
    const button = event.target.closest?.('#store-categories [data-store-category]');
    if (!button) return;
    event.preventDefault();
    filterByCategory(button.dataset.storeCategory || 'all');
});

function getCurrentShopProducts() {
    const catalog = Array.isArray(state.products) ? state.products : [];
    if (currentCategory !== 'all') {
        const selectedKey = normalizeStoreCategory(currentCategory);
        return catalog.filter(p => normalizeStoreCategory(p.category) === selectedKey);
    }
    // Registered customers can browse the full catalog; visitors see featured products only.
    const isCustomer = Boolean(state.session && state.session.role === 'customer');
    return isCustomer ? catalog : getFeaturedProducts();
}
function updateShopSectionHeading() {
    const title = document.getElementById('featured-products-title');
    const description = document.getElementById('featured-products-description');
    const hint = document.getElementById('shop-category-hint');
    const context = document.getElementById('shop-products-context');
    if (hint) hint.textContent = state.currentLang === 'fr' ? 'Choisissez une catégorie pour découvrir ses produits' : 'اختر صنفاً لاكتشاف منتجاته';
    if (context) context.textContent = state.currentLang === 'fr' ? 'Produits disponibles' : 'المنتجات المتاحة';
    if (!title || !description) return;
    if (currentCategory === 'all') {
        title.textContent = state.currentLang === 'fr' ? 'Sélection du moment' : 'المنتجات المميزة';
        description.textContent = state.currentLang === 'fr' ? 'Nos coups de cœur, sélectionnés pour vous' : 'اختياراتنا المميزة لكم';
    } else {
        title.textContent = currentCategory;
        description.textContent = state.currentLang === 'fr' ? 'Découvrez les produits de cette catégorie' : 'اكتشف منتجات هذا الصنف';
    }
}
async function sortShopProducts(val) {
    if (state.session && state.session.role === 'customer') {
        try { await ensureFullCustomerCatalog(); }
        catch (error) { toast(error.message || 'تعذر تحميل المنتجات للترتيب.', 'error'); return; }
    }
    let list = getCurrentShopProducts().slice();
    if (val === 'price-asc') list.sort((a,b) => effectiveProductPrice(a) - effectiveProductPrice(b));
    else if (val === 'price-desc') list.sort((a,b) => effectiveProductPrice(b) - effectiveProductPrice(a));
    else if (val === 'newest') list.sort((a,b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    renderShopHTML(list);
}
window.sortShopProducts = sortShopProducts;

function renderShop() {
    const productsContainer = document.getElementById('s-products');
    if (catalogLoading) {
        if (productsContainer) productsContainer.innerHTML = `<div role="status" aria-live="polite" style="grid-column:1/-1;display:flex;align-items:center;justify-content:center;gap:10px;padding:42px 16px;color:var(--text-muted,#64748b);font-weight:700;"><i class="fas fa-spinner fa-spin" aria-hidden="true"></i><span>${state.currentLang === 'fr' ? 'Chargement des produits actuels...' : 'جاري تحميل المنتجات الحالية...'}</span></div>`;
        return;
    }
    updateShopSectionHeading();
    // Keep featured-product admin selectors in sync with the catalog without observing every DOM mutation.
    if (typeof window.refreshFeaturedProductsAdminUI === 'function') window.refreshFeaturedProductsAdminUI();
    const newProductsBox = document.getElementById('new-products-box');
    if (newProductsBox) newProductsBox.style.display = 'none';
    const products = getCurrentShopProducts();
    const isGuest = !(state.session && state.session.role === 'customer');
    if (isGuest && currentCategory === 'all' && getFeaturedProductIds().length === 0) {
        const container = document.getElementById('s-products');
        if (container) container.innerHTML = `<div class="featured-empty-state"><i class="fas fa-star"></i><strong>${state.currentLang === 'fr' ? 'Aucun produit vedette pour le moment' : 'لا توجد منتجات مميزة حالياً'}</strong><span>${state.currentLang === 'fr' ? 'Choisissez les produits à mettre en avant depuis les paramètres administrateur.' : 'اختر المنتجات التي تريد إبرازها من إعدادات المسؤول.'}</span></div>`;
        return;
    }
    renderShopHTML(products);
}
window.renderShop = renderShop;

function getProductVariantKey(product) {
    if (!product || product.isPack) return 'single:' + String(product?.id ?? '');
    const normalizedName = String(product.name || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
    const normalizedCategory = String(product.category || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
    const price = Number(effectiveProductPrice(product)) || 0;
    return JSON.stringify([normalizedName, normalizedCategory, price]);
}
function getProductVariants(productId) {
    const selected = state.products.find(product => String(product.id) === String(productId));
    if (!selected) return [];
    if (selected.isPack) return [selected];
    const key = getProductVariantKey(selected);
    return state.products.filter(product => !product.isPack && getProductVariantKey(product) === key);
}
window.getProductVariants = getProductVariants;
async function addProductFromCard(productId) {
    if (state.session && state.session.role === 'customer') {
        try { await ensureFullCustomerCatalog(); }
        catch (error) { toast(error.message || 'تعذر تحميل أشكال المنتج.', 'error'); return; }
    }
    const variants = getProductVariants(productId);
    if (variants.length > 1) return showProductView(productId);
    return addToCart(productId);
}
window.addProductFromCard = addProductFromCard;

function getProductImages(product) {
    // NULL/absent image_urls means not migrated: use legacy images.
    // An empty array is an intentional no-image state and must not resurrect deleted images.
    if (Array.isArray(product?.image_urls)) {
        return product.image_urls.filter(image => typeof image === 'string' && image.length > 0);
    }
    return Array.isArray(product?.images)
        ? product.images.filter(image => typeof image === 'string' && image.length > 0)
        : [];
}
window.getProductImages = getProductImages;

async function uploadProductImageToR2(dataUrl) {
    ensureApiConfigured();
    const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || ''));
    if (!match) throw new Error(state.currentLang === 'fr' ? 'Format d’image invalide.' : 'صيغة الصورة غير صالحة.');
    if (!window.firebaseReady || typeof firebase === 'undefined' || !firebase.auth) {
        throw new Error(state.currentLang === 'fr' ? 'Session administrateur indisponible.' : 'جلسة المسؤول غير متاحة.');
    }
    const user = firebase.auth().currentUser;
    if (!user || user.uid !== TD_ADMIN_UID) throw new Error(state.currentLang === 'fr' ? 'Accès administrateur refusé.' : 'تم رفض صلاحية المسؤول.');
    const idToken = await user.getIdToken();
    const binary = atob(match[1]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const response = await fetch(TD_ADMIN_API_URL.replace(/\/+$/, '') + '/images/upload', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + idToken, 'Content-Type': 'image/jpeg' },
        body: bytes,
        cache: 'no-store'
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.success !== true || typeof result.url !== 'string') {
        throw new Error(result?.error || (state.currentLang === 'fr' ? 'Échec du téléversement de l’image.' : 'فشل رفع الصورة إلى التخزين.'));
    }
    return result.url;
}

function renderShopHTML(list) {
    const c = document.getElementById('s-products'); if (!c) return;
    if (list.length === 0) {
        c.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:40px;">${i18n[state.currentLang].no_products}</div>`;
        if (state.session && state.session.role === 'customer' && customerCatalogHasMore) {
            c.insertAdjacentHTML('beforeend', '<div style="grid-column:1/-1;text-align:center;padding:18px;"><button type="button" class="btn-primary" onclick="loadMoreCustomerProducts()">' + (state.currentLang === 'fr' ? 'Charger plus de produits' : 'تحميل المزيد من المنتجات') + '</button></div>');
        }
        return;
    }

    const visibleIds = new Set(list.map(product => String(product.id)));
    const seenGroups = new Set();
    const cards = [];
    list.forEach(product => {
        const key = getProductVariantKey(product);
        if (seenGroups.has(key)) return;
        seenGroups.add(key);
        const variants = getProductVariants(product.id).filter(variant => visibleIds.has(String(variant.id)));
        cards.push({ product, variants: variants.length ? variants : [product] });
    });

    c.innerHTML = cards.map(({ product: p, variants }, cardIndex) => {
        const productImages = getProductImages(p);
        const imageSrc = productImages[0] && productImages[0].length > 10 ? esc(productImages[0]) : null;
        const promoPrice = effectiveProductPrice(p);
        const isPromo = promoPrice < Number(p.price);
        const isWish = state.wishlist.includes(p.id);
        const isOutOfStock = variants.every(variant => Number(variant.qty) <= 0);
        const stockLabel = state.currentLang === 'fr' ? 'Rupture de stock' : 'نفدت الكمية';
        const variantBadge = variants.length > 1
            ? `<span class="product-variant-count">${state.currentLang === 'fr' ? variants.length + ' modèles' : variants.length + ' أشكال'}</span>`
            : '';

        return `<div class="product-card" onclick="showProductView(${p.id})">
            <div class="product-img">
                ${imageSrc ? `<img src="${imageSrc}" loading="${cardIndex < 4 ? 'eager' : 'lazy'}" fetchpriority="${cardIndex < 2 ? 'high' : 'auto'}" decoding="async" alt="${esc(p.name)}" onerror="this.onerror=null; this.parentElement.innerHTML='<i class=\\'fas fa-image\\' style=\\'color:#cbd5e1;font-size:2rem;\\'></i>';">` : '<i class="fas fa-image" style="color:#cbd5e1;font-size:2rem;"></i>'}
                ${variantBadge}
                ${isOutOfStock ? `<span class="td-out-of-stock-badge">${stockLabel}</span>` : ''}
            </div>
            <div class="product-actions-under-image">
                <button type="button" class="product-mini-action ${isWish ? 'is-favorite' : ''}" title="${state.currentLang === 'ar' ? 'أضف إلى المفضلة' : 'Ajouter aux favoris'}" aria-label="${state.currentLang === 'ar' ? 'أضف إلى المفضلة' : 'Ajouter aux favoris'}" onclick="event.stopPropagation();toggleWishlist(${p.id})">
                    <i class="fas fa-heart"></i>
                </button>
                <button type="button" class="product-mini-action product-mini-cart" title="${isOutOfStock ? stockLabel : (state.currentLang === 'ar' ? 'اختر الشكل' : 'Choisir le modèle')}" aria-label="${isOutOfStock ? stockLabel : (state.currentLang === 'ar' ? 'اختر الشكل' : 'Choisir le modèle')}" ${isOutOfStock ? 'disabled' : ''} onclick="event.stopPropagation();addProductFromCard(${p.id})">
                    <i class="fas ${isOutOfStock ? 'fa-ban' : 'fa-shopping-basket'}"></i>
                </button>
            </div>
            <div class="product-info">
                <h3>${esc(p.name)}</h3>
                <div class="product-price-box">
                    ${isPromo ? `<del>${fmtMoney(p.price)}</del>` : ''}
                    <span>${fmtMoney(promoPrice)}</span>
                </div>
            </div>
        </div>`;
    }).join('');
    if (state.session && state.session.role === 'customer' && customerCatalogHasMore) {
        const label = customerCatalogLoadingMore
            ? (state.currentLang === 'fr' ? 'Chargement...' : 'جارٍ التحميل...')
            : (state.currentLang === 'fr' ? 'Charger plus de produits' : 'تحميل المزيد من المنتجات');
        const disabled = customerCatalogLoadingMore ? 'disabled' : '';
        c.insertAdjacentHTML('beforeend', '<div style="grid-column:1/-1;text-align:center;padding:18px;"><button id="customer-catalog-load-more" type="button" class="btn-primary" onclick="loadMoreCustomerProducts()" style="min-width:220px;" ' + disabled + '>' + label + '</button></div>');
    }
}

function renderNewProducts() {
    const box = document.getElementById('new-products-box');
    if (box) box.style.display = 'none';
}
window.renderNewProducts = renderNewProducts;

async function filterShopProducts(q) {
    const c = document.getElementById('s-products'); if (!c) return;
    currentCategory = 'all';
    if (state.session && state.session.role === 'customer') {
        try { await ensureFullCustomerCatalog(); }
        catch (error) { toast(error.message || 'تعذر تحميل المنتجات للبحث.', 'error'); return; }
    }
    if (!q.trim()) { renderShop(); return; }
    const lq = q.toLocaleLowerCase();
    const source = state.session && state.session.role === 'customer' ? state.products : getFeaturedProducts();
    const list = source.filter(p =>
        String(p.name || '').toLocaleLowerCase().includes(lq) ||
        String(p.category || '').toLocaleLowerCase().includes(lq)
    );
    renderShopHTML(list);
}
window.filterShopProducts = filterShopProducts;

async function toggleWishlist(id) {
    if (!state.session || state.session.role !== 'customer') { toast(i18n[state.currentLang].login_first, 'error'); openCustomerAuthModal(); return; }
    const previous = [...state.wishlist];
    const idx = state.wishlist.indexOf(id);
    if (idx > -1) state.wishlist.splice(idx, 1); else state.wishlist.push(id);
    try {
        const result = await callCustomerWorker('customerUpdateWishlist', { wishlist: state.wishlist });
        state.wishlist = Array.isArray(result.wishlist) ? result.wishlist : state.wishlist;
        const cust = state.customers.find(c => String(c.id) === String(state.session.id));
        if (cust) { cust.wishlist = state.wishlist; save(K.customers, state.customers); }
        save(K.wishlist, state.wishlist); updateWishlistBadge(); renderWishlist(); renderShop();
        toast(idx > -1 ? '✓' : '❤️');
    } catch (error) {
        state.wishlist = previous; save(K.wishlist, previous); updateWishlistBadge(); renderWishlist(); renderShop();
        toast(error.message || i18n[state.currentLang].save_failed, 'error');
    }
}
window.toggleWishlist = toggleWishlist;


function updateWishlistBadge() { const b = document.getElementById('wishlist-badge'); if (b) { b.textContent = state.wishlist.length; b.style.display = state.wishlist.length > 0 ? 'flex' : 'none'; } }
async function renderWishlist() {
    const c = document.getElementById('s-wishlist-items'); if (!c) return;
    if (state.session && state.session.role === 'customer') {
        try { await ensureFullCustomerCatalog(); }
        catch (error) { toast(error.message || 'تعذر تحميل المفضلة كاملة.', 'error'); return; }
    }
    const items = state.products.filter(p => state.wishlist.includes(p.id));
    if (items.length === 0) { c.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:40px;">${i18n[state.currentLang].empty_wishlist}</div>`; return; }
    c.innerHTML = items.map(p => { const image = getProductImages(p)[0]; const out = Number(p.qty) <= 0; const stockText = state.currentLang === 'fr' ? 'Rupture de stock' : 'نفدت الكمية'; return `<div class="product-card" onclick="showProductView(${p.id})"><div class="product-img">${image ? `<img src="${esc(image)}">` : '📦'}${out ? `<span class="td-out-of-stock-badge">${stockText}</span>` : ''}</div><div class="product-info"><h3>${esc(p.name)}</h3><div style="font-weight:900;margin:10px 0;">${fmtMoney(p.price)}</div><button class="btn-primary" style="width:100%;padding:8px;" ${out ? 'disabled' : ''} onclick="event.stopPropagation();addToCart(${p.id})">${out ? stockText : i18n[state.currentLang].add_to_cart}</button></div></div>`; }).join('');
}
window.updateWishlistBadge = updateWishlistBadge; window.renderWishlist = renderWishlist;

async function showProductView(id) {
    if (state.session && state.session.role === 'customer') {
        try { await ensureFullCustomerCatalog(); }
        catch (error) { toast(error.message || 'تعذر تحميل تفاصيل المنتج كاملة.', 'error'); return; }
    }
    const p = state.products.find(x => String(x.id) === String(id)); if (!p) return;
    const variants = getProductVariants(p.id);
    const variantPicker = variants.length > 1 ? `
        <div class="product-variants-picker">
            <div class="product-variants-heading">${state.currentLang === 'fr' ? 'Choisissez la couleur ou la forme' : 'اختر اللون أو الشكل'} <small>${state.currentLang === 'fr' ? variants.length + ' modèles disponibles' : variants.length + ' أشكال متوفرة'}</small></div>
            <div class="product-variants-list">
                ${variants.map((variant, index) => {
                    const thumbImage = getProductImages(variant)[0];
                    const thumb = thumbImage ? esc(thumbImage) : '';
                    const selected = String(variant.id) === String(p.id);
                    const label = state.currentLang === 'fr' ? 'Modèle ' + (index + 1) : 'الشكل ' + (index + 1);
                    return `<button type="button" class="product-variant-option ${selected ? 'active' : ''}" onclick="showProductView(${Number(variant.id)})" aria-label="${label}" title="${label}">
                        ${thumb ? `<img src="${thumb}" alt="">` : '<span class="product-variant-no-image"><i class="fas fa-image"></i></span>'}
                        <span>${label}</span><small>${state.currentLang === 'fr' ? 'Stock: ' : 'المتوفر: '}${Math.max(0, Number(variant.qty) || 0)}</small>
                    </button>`;
                }).join('')}
            </div>
        </div>` : '';
    document.getElementById('pv-name').textContent = p.name;
    document.getElementById('pv-price').textContent = fmtMoney(effectiveProductPrice(p));
    const packDescription = p.isPack && Array.isArray(p.packItems) ? `\n\n${i18n[state.currentLang].pack_items}: ${p.packItems.map(item => { const product=state.products.find(x=>x.id===item.id); return product ? `${product.name} × ${item.qty}` : ''; }).filter(Boolean).join(', ')}` : '';
    document.getElementById('pv-desc').textContent = (p.desc || '') + packDescription;
    const variantsBox = document.getElementById('pv-variants');
    if (variantsBox) variantsBox.innerHTML = variantPicker;
    const imgBox = document.getElementById('pv-image-box');
    const productImages = getProductImages(p);
    if (productImages.length > 0) { imgBox.innerHTML = `<div class="product-gallery">${productImages.map(img => `<img src="${esc(img)}" alt="${esc(p.name)}">`).join('')}</div>`; }
    else { imgBox.innerHTML = '<div style="height:200px;background:#f1f5f9;text-align:center;font-size:3rem;">📦</div>'; }
    const revList = document.getElementById('pv-reviews-list');
    if (p.reviews && p.reviews.length > 0) { revList.innerHTML = p.reviews.map(r => `<div style="border-bottom:1px dashed #eee; padding:5px 0;"><strong>${esc(r.name)}</strong> <span style="color:#f59e0b;">${'⭐'.repeat(r.stars)}</span><br><small>${esc(r.text)}</small></div>`).join(''); }
    else { revList.innerHTML = `<small>${i18n[state.currentLang].no_reviews}</small>`; }
    const addButton = document.getElementById('pv-add-to-cart');
    const isOutOfStock = Number(p.qty) <= 0;
    const stockLabel = state.currentLang === 'fr' ? 'Rupture de stock' : 'نفدت الكمية';
    addButton.setAttribute('data-id', p.id);
    addButton.disabled = isOutOfStock;
    addButton.textContent = isOutOfStock ? stockLabel : i18n[state.currentLang].add_to_cart;
    addButton.onclick = () => { if (Number(p.qty) <= 0) return; addToCart(p.id); closeModal('m-product-view'); };
    openModal('m-product-view');
}
window.showProductView = showProductView;


async function submitReview() {
    if (!state.session || state.session.role !== 'customer') return toast(i18n[state.currentLang].login_first, 'error');
    const stars = Number(document.getElementById('pv-review-stars').value);
    const text = document.getElementById('pv-review-text').value.trim();
    if (!text) return toast(i18n[state.currentLang].review_placeholder, 'error');
    const productId = Number(document.getElementById('pv-add-to-cart').getAttribute('data-id'));
    const prod = state.products.find(p => Number(p.id) === productId);
    if (!prod) return;
    try {
        const result = await callCustomerWorker('customerAddReview', { productId, stars, text });
        prod.reviews = Array.isArray(result.reviews) ? result.reviews : prod.reviews;
        save(K.products, state.products);
        document.getElementById('pv-review-text').value = '';
        showProductView(prod.id); toast('✅');
    } catch (error) { toast(error.message || i18n[state.currentLang].save_failed, 'error'); }
}
window.submitReview = submitReview;


function addToCart(id) {
    const p = state.products.find(x => x.id === id); if (!p) return;
    if (Number(p.qty) <= 0) return toast(i18n[state.currentLang].max_stock, 'error');
    const item = state.cart.find(x => x.id === id);
    if (item) { if (item.qty < p.qty) item.qty++; else return toast(i18n[state.currentLang].max_stock, 'error'); }
    else { state.cart.push({ id: p.id, name: p.name, price: effectiveProductPrice(p), qty: 1 }); }
    save(K.cart, state.cart); updateCartBadge(); toast('✓');
}
window.addToCart = addToCart;

function updateCartBadge() { const b = document.getElementById('cart-badge'); if (b) { const q = state.cart.reduce((s, i) => s + i.qty, 0); b.textContent = q; b.style.display = q > 0 ? 'flex' : 'none'; } }
function updateCartQty(id, d) {
    const item = state.cart.find(c => String(c.id) === String(id)); if (!item) return;
    const product = state.products.find(p => String(p.id) === String(id));
    const maxQty = product ? Math.max(0, Number(product.qty) || 0) : Number.MAX_SAFE_INTEGER;
    const nextQty = Number(item.qty) + Number(d);
    if (nextQty > maxQty) return toast(i18n[state.currentLang].max_stock, 'error');
    if (nextQty <= 0) state.cart = state.cart.filter(c => String(c.id) !== String(id)); else item.qty = nextQty;
    save(K.cart, state.cart); renderCart(); updateCartBadge();
}
function updateCartQtyDirect(id, value) {
    const item = state.cart.find(c => String(c.id) === String(id)); if (!item) return;
    const product = state.products.find(p => String(p.id) === String(id));
    const maxQty = product ? Math.max(0, Number(product.qty) || 0) : Number.MAX_SAFE_INTEGER;
    const raw = String(value ?? '').trim();
    if (!/^\d+$/.test(raw)) { renderCart(); return; }
    const qty = Number(raw);
    if (!Number.isSafeInteger(qty) || qty < 1) { renderCart(); return; }
    if (qty > maxQty) { item.qty = maxQty; toast(i18n[state.currentLang].max_stock, 'error'); } else item.qty = qty;
    if (item.qty < 1) state.cart = state.cart.filter(c => String(c.id) !== String(id));
    save(K.cart, state.cart); renderCart(); updateCartBadge();
}
function removeFromCart(id) { state.cart = state.cart.filter(c => c.id !== id); save(K.cart, state.cart); renderCart(); updateCartBadge(); }
window.updateCartBadge = updateCartBadge; window.updateCartQty = updateCartQty; window.updateCartQtyDirect = updateCartQtyDirect; window.removeFromCart = removeFromCart;

async function renderCart() {
    if (state.session && state.session.role === 'customer') {
        try { await ensureFullCustomerCatalog(); }
        catch (error) { toast(error.message || 'تعذر تحميل منتجات السلة بالكامل.', 'error'); return; }
    }
    const c = document.getElementById('s-cart-items'); const sum = document.getElementById('s-cart-summary'); if (!c) return;
    if (state.cart.length === 0) { c.innerHTML = `<div style="text-align:center;padding:40px;">${i18n[state.currentLang].cart_empty}</div>`; sum.innerHTML = ''; return; }
    c.innerHTML = state.cart.map(i => {
        const product = state.products.find(p => String(p.id) === String(i.id));
        const productImage = getProductImages(product)[0];
        const image = productImage ? esc(productImage) : '';
        return `<div class="admin-card cart-variant-row">${image ? `<img class="cart-variant-thumb" src="${image}" alt="">` : ''}<div class="cart-variant-info"><strong>${esc(i.name)}</strong><br><small>${fmtMoney(i.price)} x ${i.qty}</small></div><div class="cart-qty-control"><button type="button" class="cart-qty-step" onclick="updateCartQty(${i.id},-1)" aria-label="${state.currentLang === 'ar' ? 'إنقاص الكمية' : 'Diminuer la quantité'}" title="${state.currentLang === 'ar' ? 'إنقاص الكمية' : 'Diminuer la quantité'}"><i class="fas fa-minus"></i></button><input class="cart-qty-input" type="number" inputmode="numeric" pattern="[0-9]*" min="1" max="${product ? Math.max(0, Number(product.qty) || 0) : ''}" step="1" value="${Math.max(1, Number(i.qty) || 1)}" aria-label="${state.currentLang === 'ar' ? 'الكمية' : 'Quantité'}" onchange="updateCartQtyDirect(${i.id},this.value)" onkeydown="if(event.key==='Enter'){this.blur();}"><button type="button" class="cart-qty-step" onclick="updateCartQty(${i.id},1)" aria-label="${state.currentLang === 'ar' ? 'زيادة الكمية' : 'Augmenter la quantité'}" title="${state.currentLang === 'ar' ? 'زيادة الكمية' : 'Augmenter la quantité'}"><i class="fas fa-plus"></i></button><button type="button" class="cart-qty-remove" onclick="removeFromCart(${i.id})" aria-label="${state.currentLang === 'ar' ? 'حذف المنتج' : 'Supprimer le produit'}" title="${state.currentLang === 'ar' ? 'حذف المنتج' : 'Supprimer le produit'}"><i class="fas fa-trash-alt"></i></button></div></div>`;
    }).join('');
    sum.innerHTML = `<div class="delivery-cost-box">${i18n[state.currentLang].total_price} ${fmtMoney(state.cart.reduce((s, i) => s + i.price * i.qty, 0))}</div>`;
}
window.renderCart = renderCart;

function openShopCheckout() {
    if (state.cart.length === 0) return toast(i18n[state.currentLang].cart_empty, 'error');
    if (!state.session || state.session.role !== 'customer') { pendingCheckout = true; toast(i18n[state.currentLang].login_first, 'error'); openCustomerAuthModal(); return; }
    document.getElementById('chk-coupon').value = ''; appliedCoupon = null;
    const pointsToggle = document.getElementById('chk-use-points');
    const customer = state.customers.find(x => String(x.id) === String(state.session.id));
    // Reuse the address saved in the customer's profile instead of asking for it again.
    const savedAddressInput = document.getElementById('chk-address');
    if (savedAddressInput) savedAddressInput.value = customer?.address || '';
    if (pointsToggle) { pointsToggle.checked = false; pointsToggle.disabled = Number(customer?.points || 0) < 200; }
    const pointsBalance = document.getElementById('chk-points-balance');
    if (pointsBalance) pointsBalance.textContent = i18n[state.currentLang].points_balance + ': ' + Number(customer?.points || 0);
    populateWilayas();
    document.getElementById('chk-courier').value = 'noest';
    document.getElementById('chk-type').value = 'home';
    toggleStationField();
    updateDeliveryPrice();
    openModal('m-checkout');
}
window.openShopCheckout = openShopCheckout;

function populateWilayas() { const s = document.getElementById('chk-wilaya'); if (s) s.innerHTML = `<option value="">${i18n[state.currentLang].select_wilaya_first}</option>` + ALGERIA_WILAYAS.map(w => `<option value="${w.code}">${esc(w.name)}</option>`).join(''); }
window.populateWilayas = populateWilayas;

function handleWilayaChange() { updateDeliveryPrice(); populateCourierStations(); }
function handleTypeChange() { toggleStationField(); handleWilayaChange(); }
function handleCourierChange() { toggleStationField(); handleWilayaChange(); }
function toggleStationField() {
    const courier = document.getElementById('chk-courier').value; const type = document.getElementById('chk-type').value;
    const group = document.getElementById('group-station');
    const communeGroup = document.getElementById('group-commune');
    const addressInput = document.getElementById('chk-address')?.closest('.form-group');
    const office = type === 'stopdesk';
    if (group) group.style.display = office ? 'block' : 'none';
    if (communeGroup) communeGroup.style.display = office ? 'none' : 'block';
    if (addressInput) addressInput.style.display = office ? 'none' : 'block';
    const label = group?.querySelector('label');
    if (label) label.textContent = (courier === 'yalidine' ? '📍 ' + i18n[state.currentLang].yalidine_network : '📍 NOEST');
    if (!office) { const sel=document.getElementById('chk-station'); if(sel) sel.value=''; }
}
function populateCourierStations() {
    const wilayaCode = parseInt(document.getElementById('chk-wilaya').value);
    const courier = document.getElementById('chk-courier').value;
    const type = document.getElementById('chk-type').value;
    const select = document.getElementById('chk-station'); if (!select) return;
    if (type !== 'stopdesk') return;
    if (!wilayaCode) { select.innerHTML = `<option value="">${i18n[state.currentLang].select_wilaya_first}</option>`; return; }
    let stations = courier === 'yalidine' ? (YALIDINE_STATIONS[String(wilayaCode)] || []) : (NOEST_STATIONS[String(wilayaCode)] || []);
    if (stations.length === 0) { select.innerHTML = `<option value="">${i18n[state.currentLang].no_offices}</option>`; return; }
    select.innerHTML = `<option value="">${i18n[state.currentLang].select_office}</option>` + stations.map(s => {
        const label = `${s.name}${s.address ? ' — ' + s.address : ''}`;
        return `<option value="${esc(s.code)}" data-name="${esc(s.name)}" data-address="${esc(s.address || '')}">${esc(label)} (${esc(s.code)})</option>`;
    }).join('');
}
function populateNoestStations() { populateCourierStations(); }
window.handleWilayaChange = handleWilayaChange; window.handleTypeChange = handleTypeChange; window.handleCourierChange = handleCourierChange; window.populateNoestStations = populateNoestStations; window.populateCourierStations = populateCourierStations;

function normalizePromoPhone(phone) { return String(phone || '').replace(/[^0-9]/g, ''); }
async function applyCoupon() {
    const code = document.getElementById('chk-coupon').value.trim().toUpperCase();
    const customer = state.session && state.session.role === 'customer' ? state.customers.find(x => x.id === state.session.id) : null;
    if (!customer || !customer.phone) return toast('سجّل الدخول برقم هاتفك أولًا / Connectez-vous avec votre téléphone', 'error');
    if (customer.isTop === true) { appliedCoupon = null; updateDeliveryPrice(); return toast(state.currentLang === 'fr' ? 'La remise Couronne remplace les codes promo.' : 'تخفيض التاج يغني عن استعمال كود البرومو.','error'); }
    if (!code) return toast('أدخل كود البرومو / Saisissez le code promo', 'error');
    if (!state.session?.customerToken) return toast(state.currentLang === 'fr' ? 'Veuillez vous reconnecter.' : 'يرجى تسجيل الدخول مجدداً.', 'error');
    try {
        const result = await callCustomerWorker('customerCheckPromo', { code });
        const data = result.promo;
        if (!data || data.valid !== true) {
            const messages = { phone_mismatch: 'هذا الكود غير مرتبط برقم هاتفك', limit_reached: 'انتهى عدد استعمالات هذا الكود', expired: 'انتهت صلاحية الكود', inactive: 'هذا الكود متوقف', not_found: 'كود غير صحيح' };
            appliedCoupon = null; updateDeliveryPrice(); return toast(messages[data?.reason] || 'كود غير صالح', 'error');
        }
        appliedCoupon = { code: data.code, discount: Number(data.discount), phone: customer.phone };
        updateDeliveryPrice(); toast('✓ تم تطبيق التخفيض');
    } catch (e) { console.error('Promo validation failed', e); appliedCoupon = null; updateDeliveryPrice(); toast(state.currentLang === 'fr' ? 'Impossible de vérifier ce code pour le moment.' : 'تعذر التحقق من الكود حالياً.', 'error'); }
}
window.applyCoupon = applyCoupon;

function updateDeliveryPrice() {
    const wId = parseInt(document.getElementById('chk-wilaya').value); const comp = document.getElementById('chk-courier').value; const type = document.getElementById('chk-type').value;
    const w = ALGERIA_WILAYAS.find(x => x.code === wId); let delPrice = 0;
    if (w) { delPrice = comp === 'yalidine' ? (type === 'home' ? w.yalidineHome : w.yalidineDesk) : (type === 'home' ? w.noestHome : w.noestDesk); if (state.settings.customPrices?.[wId]?.[comp]?.[type === 'home' ? 'home' : 'desk']) delPrice = state.settings.customPrices[wId][comp][type === 'home' ? 'home' : 'desk']; }
    let itemsTotal = state.cart.reduce((s, i) => s + i.price * i.qty, 0); let discountAmount = 0;
    const customer = state.session && state.session.role === 'customer' ? state.customers.find(x => String(x.id) === String(state.session.id)) : null;
    const crownDiscount = customer?.isTop === true;
    if (crownDiscount) discountAmount = itemsTotal * 0.04;
    else if (appliedCoupon) discountAmount = itemsTotal * (appliedCoupon.discount / 100);
    itemsTotal -= discountAmount;
    const usePoints = !!document.getElementById('chk-use-points')?.checked && Number(customer?.points || 0) >= 200;
    if (usePoints) delPrice = 0;
    const total = itemsTotal + delPrice;
    const deliveryLabel = document.getElementById('chk-delivery-label');
    if (deliveryLabel) deliveryLabel.textContent = usePoints ? (state.currentLang === 'fr' ? 'Livraison (200 points)' : 'التوصيل (200 نقطة)') : i18n[state.currentLang].delivery_cost;
    const pointsNote = document.getElementById('chk-points-note');
    if (pointsNote) pointsNote.textContent = usePoints ? i18n[state.currentLang].points_redeemed : '';
    document.getElementById('chk-discount').textContent = fmtMoney(discountAmount);
    const discountLabel = document.querySelector('#chk-discount')?.previousElementSibling;
    if (discountLabel) discountLabel.textContent = crownDiscount && discountAmount > 0 ? (state.currentLang === 'fr' ? 'Remise Couronne 👑 :' : 'تخفيض التاج 👑 :') : (state.currentLang === 'fr' ? 'Remise :' : 'الخصم:');
    document.getElementById('chk-del-price').textContent = fmtMoney(delPrice); 
    document.getElementById('chk-items-total').textContent = fmtMoney(itemsTotal + discountAmount); 
    document.getElementById('chk-total-price').textContent = fmtMoney(total);
}
window.updateDeliveryPrice = updateDeliveryPrice;

async function confirmShopOrder() {
    if (!state.session || state.session.role !== 'customer') return toast(i18n[state.currentLang].login_first, 'error');
    if (orderSubmitting) return;
    const c = state.customers.find(x => String(x.id) === String(state.session.id)); if (!c) return toast('حساب الزبون غير موجود، يرجى تحديث الصفحة', 'error');
    const wilayaCode = parseInt(document.getElementById('chk-wilaya').value); const type = document.getElementById('chk-type').value; const courier = document.getElementById('chk-courier').value;
    const commune = document.getElementById('chk-commune').value.trim(); const address = document.getElementById('chk-address').value.trim();
    const stationSelect = document.getElementById('chk-station'); const stationCode = type === 'stopdesk' ? stationSelect.value : '';
    const stationName = stationSelect && stationSelect.value ? (stationSelect.options[stationSelect.selectedIndex]?.dataset.name || '') : '';
    const stationAddress = stationSelect && stationSelect.value ? (stationSelect.options[stationSelect.selectedIndex]?.dataset.address || '') : '';
    const finalCommune = type === 'stopdesk' ? (stationName || '') : commune;
    const finalAddress = type === 'stopdesk' ? stationAddress : address;
    if (!wilayaCode) return toast(i18n[state.currentLang].select_wilaya_first, 'error');
    if (type === 'home' && (!commune || !address)) return toast(i18n[state.currentLang].complete_address, 'error');
    if (type === 'stopdesk' && !stationCode) return toast(i18n[state.currentLang].select_office, 'error');

    const wData = ALGERIA_WILAYAS.find(w => w.code === wilayaCode);
    let delPrice = wData ? (courier === 'yalidine' ? (type === 'home' ? wData.yalidineHome : wData.yalidineDesk) : (type === 'home' ? wData.noestHome : wData.noestDesk)) : 800;
    if (state.settings.customPrices?.[wilayaCode]?.[courier]?.[type === 'home' ? 'home' : 'desk']) delPrice = state.settings.customPrices[wilayaCode][courier][type === 'home' ? 'home' : 'desk'];

    const orderItems = [];
    let priceChanged = false;
    for (const ci of state.cart) {
        const prod = state.products.find(p => String(p.id) === String(ci.id));
        if (!prod) return toast(state.currentLang === 'fr' ? 'Un produit de votre panier n’est plus disponible. Retirez-le puis réessayez.' : 'أحد منتجات السلة لم يعد متاحاً. أزله من السلة ثم حاول مجدداً.', 'error');
        const currentPrice = Number(effectiveProductPrice(prod)) || 0;
        if (currentPrice !== Number(ci.price)) {
            ci.price = currentPrice;
            ci.name = prod.name;
            priceChanged = true;
        }
        orderItems.push({ id: prod.id, name: prod.name, price: currentPrice, qty: Number(ci.qty) || 0, cost: Number(prod.cost) || 0, isPack: Boolean(prod.isPack), packItems: Array.isArray(prod.packItems) ? prod.packItems : [] });
    }
    if (priceChanged) {
        save(K.cart, state.cart); renderCart(); updateCartBadge();
        return toast(state.currentLang === 'fr' ? 'Certains prix ont changé. Vérifiez votre panier avant de confirmer la commande.' : 'تغيّرت أسعار بعض المنتجات. راجع السلة ثم أكّد الطلبية من جديد.', 'error');
    }
    let itemsTotal = orderItems.reduce((s, i) => s + (Number(i.price) || 0) * (Number(i.qty) || 0), 0); let discountAmount = 0;
    const isCrownCustomer = c.isTop === true;
    const crownDiscountAmount = isCrownCustomer ? Math.round(itemsTotal * 0.04 * 100) / 100 : 0;
    if (isCrownCustomer) { appliedCoupon = null; discountAmount = crownDiscountAmount; }
    else if (appliedCoupon) discountAmount = itemsTotal * (appliedCoupon.discount / 100);
    itemsTotal -= discountAmount;
    const useLoyaltyPoints = !!document.getElementById('chk-use-points')?.checked;
    if (useLoyaltyPoints && Number(c.points || 0) < 200) return toast(i18n[state.currentLang].points_not_enough, 'error');
    if (useLoyaltyPoints) delPrice = 0;
    const total = itemsTotal + delPrice;

    // Stock availability, authoritative prices and coupon consumption are checked atomically by the Worker RPC.

    const order = { id: (lastKnownOrderId || (lastKnownOrderId = Date.now())), customerId: state.session.id, customerName: c.name, customerPhone: c.phone, items: orderItems, itemsTotal: itemsTotal + discountAmount, discount: discountAmount, couponCode: appliedCoupon ? appliedCoupon.code : null, promoCode: appliedCoupon ? appliedCoupon.code : null, promoDiscountPercent: appliedCoupon ? appliedCoupon.discount : 0, promoDiscountAmount: isCrownCustomer ? 0 : discountAmount, crownDiscountPercent: isCrownCustomer ? 4 : 0, crownDiscountAmount, deliveryPrice: delPrice, total: total, courier, deliveryType: type, wilaya: wData.name, wilayaCode, commune: finalCommune, address: finalAddress, stationCode: stationCode || null, stationName: stationName || null, stationAddress: stationAddress || null, status: 'new', createdAt: new Date().toISOString(), useLoyaltyPoints };

    if (state.session.customerToken) {
        orderSubmitting = true;
        try {
            // The Worker verifies the signed customer session before invoking the service-role RPC.
            const activeCustomerToken = await ensureFreshCustomerSession();
            const response = await fetch(TD_CUSTOMER_API_URL, {
                method: 'POST',
                headers: { 'Authorization': 'Bearer ' + activeCustomerToken, 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'createOrder', order }),
                cache: 'no-store'
            });
            const result = await response.json().catch(() => null);
            if (response.status === 401 || response.status === 403) throw customerSessionExpiredError();
            if (!response.ok || result?.success !== true || !result.order) throw new Error(result?.error || 'Order creation was not confirmed by the server.');
            Object.assign(order, result.order);
            orderSubmitting = false;
            lastKnownOrderId = null;
            if (result.customer) { Object.assign(c, result.customer); save(K.customers, state.customers); }
            const stockDeltas = getOrderStockDeltas(orderItems);
            for (const [productId, quantity] of stockDeltas) {
                const prod = state.products.find(p => String(p.id) === String(productId));
                if (prod) prod.qty = Math.max(0, Number(prod.qty) - Number(quantity));
            }
        } catch (error) {
            orderSubmitting = false;
            console.error(error);
            if (error.code === 'CUSTOMER_SESSION_EXPIRED') return reopenCustomerLoginAfterExpiry(true);
            return toast((error.message || i18n[state.currentLang].order_failed), 'error');
        }
    } else { return toast('انتهت جلسة الزبون، سجّل الدخول مجدداً لإتمام الطلبية', 'error'); }

    // Loyalty points are awarded only by the trusted backend after delivery confirmation.
    // Never grant points in the browser at checkout.

    state.orders.unshift(order); save(K.orders, state.orders); save(K.products, state.products); save(K.customers, state.customers);
    state.cart = []; save(K.cart, state.cart); updateCartBadge();
    const pointsToggle = document.getElementById('chk-use-points'); if (pointsToggle) pointsToggle.checked = false;
    closeModal('m-checkout'); toast('✅ ' + i18n[state.currentLang].saved); shopGo('orders'); renderShop();
}
window.confirmShopOrder = confirmShopOrder;
function callStore() { const phone = state.settings.shopPhone ? state.settings.shopPhone.replace(/[^0-9+]/g, '') : ''; if (!phone) return toast(i18n[state.currentLang].save_failed, 'error'); window.location.href = `tel:${phone}`; }
window.callStore = callStore;

function handleAccountClick() {
    if (state.session && state.session.role === 'customer') {
        const shop = document.getElementById('screen-shop');
        if (shop) shop.classList.toggle('customer-menu-open');
        shopGo('profile');
        if (shop) shop.classList.add('customer-menu-open');
    } else openCustomerAuthModal();
}
function openCustomerAuthModal() {
    const authModeTabs = document.getElementById('btn-auth-login')?.parentElement;
    // The regular account entry is login-only; registration is opened by the dedicated guest CTA.
    if (authModeTabs) authModeTabs.style.display = 'none';
    if (state.session) {
        const cust = state.customers.find(x => x.id === state.session.id);
        document.getElementById('auth-logged-out').style.display = 'none'; document.getElementById('auth-logged-in').style.display = 'block';
        document.getElementById('auth-welcome').textContent = `${i18n[state.currentLang].welcome_back} ${cust ? cust.name : ''}`;
    } else {
        document.getElementById('auth-logged-out').style.display = 'block'; document.getElementById('auth-logged-in').style.display = 'none';
        document.getElementById('auth-name').value = ''; document.getElementById('auth-phone').value = ''; document.getElementById('auth-pass').value = ''; document.getElementById('auth-recovery-pin').value = '';
        switchAuthMode('login');
    }
    openModal('m-customer-auth');
}
function openCustomerRegisterModal() {
    openCustomerAuthModal();
    if (state.session && state.session.role === 'customer') return;
    switchAuthMode('register');
    const authModeTabs = document.getElementById('btn-auth-login')?.parentElement;
    if (authModeTabs) authModeTabs.style.display = 'none';
}
window.openCustomerRegisterModal = openCustomerRegisterModal;
window.handleAccountClick = handleAccountClick; window.openCustomerAuthModal = openCustomerAuthModal;

function switchAuthMode(mode) {
    currentAuthMode = mode;
    if (mode === 'login') {
        document.getElementById('btn-auth-login').style.borderBottom = '2px solid var(--primary)'; document.getElementById('btn-auth-login').style.color = 'var(--primary)';
        document.getElementById('btn-auth-register').style.borderBottom = 'none'; document.getElementById('btn-auth-register').style.color = 'var(--text-mid)';
        document.getElementById('group-auth-name').style.display = 'none'; document.getElementById('group-auth-recovery').style.display = 'none';
        document.getElementById('group-forgot-pass').style.display = 'block'; document.getElementById('btn-auth-submit').textContent = i18n[state.currentLang].login_btn;
    } else {
        document.getElementById('btn-auth-register').style.borderBottom = '2px solid var(--primary)'; document.getElementById('btn-auth-register').style.color = 'var(--primary)';
        document.getElementById('btn-auth-login').style.borderBottom = 'none'; document.getElementById('btn-auth-login').style.color = 'var(--text-mid)';
        document.getElementById('group-auth-name').style.display = 'block'; document.getElementById('group-auth-recovery').style.display = 'block';
        document.getElementById('group-forgot-pass').style.display = 'none'; document.getElementById('btn-auth-submit').textContent = i18n[state.currentLang].register_btn;
    }
}
window.switchAuthMode = switchAuthMode;

async function confirmCustomerAuth() {
    const phone = document.getElementById('auth-phone').value.trim(); 
    const pass = document.getElementById('auth-pass').value.trim();
    const name = document.getElementById('auth-name').value.trim(); 
    const recoveryPin = document.getElementById('auth-recovery-pin').value.trim();
    const submitBtn = document.getElementById('btn-auth-submit');
    
    if (!phone || !pass) return toast(i18n[state.currentLang].login_first, 'error');
    if (submitBtn.disabled) return; 
    submitBtn.disabled = true; 
    const originalText = submitBtn.textContent; 
    submitBtn.textContent = '...';

    try {
        let c = null;
        
        // 1. تسجيل الدخول: التحقق من كلمة المرور داخل الخادم، دون فتح SELECT العام على customers.
        if (currentAuthMode === 'login') {
            const loginResult = await callCustomerLoginWorker(phone, pass);
            c = loginResult.customer;
            var customerSessionToken = loginResult.token;
            if (c.isBlocked) throw new Error('🚫 عذراً، هذا الحساب محظور.');
            toast(`✅ ${i18n[state.currentLang].welcome_back} ${c.name}`);
        }
        // 2. إنشاء حساب جديد: لا نقرأ جدول customers من المتصفح؛ يعتمد منع التكرار على قيد UNIQUE في قاعدة البيانات.
        else {
            if (!name) throw new Error('أدخل الاسم');
            if (!recoveryPin) throw new Error('أدخل الرقم السري');
            const response = await fetch(TD_CUSTOMER_API_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'customerRegister', name, phone, password: pass, recoveryPin }),
                cache: 'no-store'
            });
            const registerResult = await response.json().catch(() => null);
            if (!response.ok || registerResult?.success !== true || !registerResult.customer || !registerResult.token) {
                throw new Error(registerResult?.error || 'تعذر إنشاء الحساب. حاول مجدداً.');
            }
            c = registerResult.customer;
            var customerSessionToken = registerResult.token;
            toast(`✅ ${i18n[state.currentLang].welcome_new}`);
        }
        
                // 4. حفظ الجلسة وحفظ بيانات الزبون في الذاكرة ليعمل الطلب
        const existingCustIndex = state.customers.findIndex(x => String(x.id) === String(c.id));
        if (existingCustIndex >= 0) {
            state.customers[existingCustIndex] = c; // تحديث بيانات الزبون إذا كان موجوداً
        } else {
            state.customers.push(c); // إضافة الزبون إذا كان جديداً
        }
        save(K.customers, state.customers); // حفظ في المتصفح

        state.session = { id: c.id, role: 'customer', ...(typeof customerSessionToken === 'string' ? { customerToken: customerSessionToken } : {}) }; 
        save(K.session, state.session); 
        state.wishlist = c.wishlist || []; 
        save(K.wishlist, state.wishlist); 
        updateWishlistBadge();
        
        closeModal('m-customer-auth'); 
        updateUIBasedOnSession(); 
        loadOrdersListener();
        
        if (pendingCheckout) { pendingCheckout = false; openShopCheckout(); } else { shopGo('profile'); }
        
    } catch (error) { 
        toast(error.message, 'error'); 
    } finally { 
        submitBtn.disabled = false; 
        submitBtn.textContent = originalText; 
    }
}
window.confirmCustomerAuth = confirmCustomerAuth;

async function customerForgotPassword() {
    const phone = prompt("أدخل رقم الهاتف الذي سجلت به:");
    if (!phone) return;
    const pin = prompt("أدخل رمز الاسترجاع الذي اخترته عند التسجيل:");
    if (!pin) return;
    const newPass = prompt("أدخل كلمة المرور الجديدة (4 أحرف على الأقل):");
    if (!newPass || newPass.trim().length < 4) return toast("❌ كلمة المرور قصيرة جداً", "error");
    try {
        const response = await fetch(TD_CUSTOMER_API_URL, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'customerResetPassword', phone: phone.trim(), recoveryPin: pin.trim(), password: newPass.trim() }),
            cache: 'no-store'
        });
        const result = await response.json().catch(() => null);
        if (!response.ok || result?.success !== true) throw new Error(result?.error || 'تعذر تغيير كلمة المرور.');
        toast("✅ تم تغيير كلمة المرور بنجاح!");
        document.getElementById('auth-phone').value = phone.trim();
        document.getElementById('auth-pass').value = '';
        document.getElementById('auth-pass').focus();
    } catch (error) { toast(error.message || 'تعذر تغيير كلمة المرور.', 'error'); }
}
window.customerForgotPassword = customerForgotPassword;

function renderProfile() {
    const n = document.getElementById('p-name'), p = document.getElementById('p-phone'), a = document.getElementById('p-address');
    if (!n) return;
    const welcomeName = document.getElementById('customer-profile-name');
    if (!state.session) {
        n.value = ''; if (p) p.value = ''; if (a) a.value = '';
        if (welcomeName) welcomeName.textContent = state.currentLang === 'fr' ? 'Bienvenue' : 'مرحباً بك';
        return;
    }
    const c = state.customers.find(x => String(x.id) === String(state.session.id));
    if (c) {
        n.value = c.name || '';
        if (p) p.value = c.phone || '';
        if (a) a.value = c.address || '';
        if (welcomeName) welcomeName.textContent = (state.currentLang === 'fr' ? 'Bienvenue, ' : 'مرحباً، ') + (c.name || '');
        const pointsEl = document.getElementById('p-points');
        if (pointsEl) pointsEl.textContent = String(c.points || 0);
    }
}
window.renderProfile = renderProfile;

async function updateCustomerProfile() {
    if (!state.session || !state.session.customerToken) return toast(i18n[state.currentLang].login_first, 'error');
    const c = state.customers.find(x => String(x.id) === String(state.session.id));
    if (!c) return toast(i18n[state.currentLang].error_fetch, 'error');
    const payload = { name: document.getElementById('p-name').value.trim(), phone: document.getElementById('p-phone').value.trim(), address: document.getElementById('p-address').value.trim() };
    if (!payload.name || !payload.phone) return toast(state.currentLang === 'fr' ? 'Le nom et le téléphone sont obligatoires.' : 'الاسم ورقم الهاتف إجباريان.', 'error');
    try {
      const activeCustomerToken = await ensureFreshCustomerSession();
      const response = await fetch(TD_CUSTOMER_API_URL, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + activeCustomerToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'updateCustomerProfile', ...payload }),
        cache: 'no-store'
      });
      const result = await response.json().catch(() => null);
      if (response.status === 401 || response.status === 403) throw customerSessionExpiredError();
      if (!response.ok || result?.success !== true || !result.customer) throw new Error(result?.error || 'تعذر حفظ بيانات الحساب.');
      Object.assign(c, result.customer);
      save(K.customers, state.customers);
      toast('✅ ' + i18n[state.currentLang].saved);
      setTimeout(() => shopGo('shop'), 1000);
    } catch (error) {
      if (error.code === 'CUSTOMER_SESSION_EXPIRED') return reopenCustomerLoginAfterExpiry(false);
      toast(error.message || i18n[state.currentLang].save_failed, 'error');
    }
}
window.updateCustomerProfile = updateCustomerProfile;

// A stored zero is an explicit unpaid balance; NULL remains legacy "not tracked".
function getRecordedPaidAmount(order) {
    const total = Math.max(0, Number(order?.total) || 0);
    if (order?.paidAmount === null || order?.paidAmount === undefined) return total;
    const recorded = Number(order.paidAmount);
    if (!Number.isFinite(recorded)) return total;
    return Math.min(total, Math.max(0, recorded));
}
function getOrderRemainingDebt(order) {
    return Math.max(0, (Number(order?.total) || 0) - getRecordedPaidAmount(order));
}
window.getRecordedPaidAmount = getRecordedPaidAmount;
window.getOrderRemainingDebt = getOrderRemainingDebt;

function renderMyOrders() {
    const c = document.getElementById('s-orders-list'); if (!c) return;
    if (!state.session) { c.innerHTML = `<div style="text-align:center;padding:40px;">${i18n[state.currentLang].login_to_see_messages}<br><br><button class="btn-primary" onclick="openCustomerAuthModal()">${i18n[state.currentLang].login_btn}</button></div>`; return; }
    const cust = state.customers.find(x => String(x.id) === String(state.session.id)); if (!cust) { c.innerHTML = `<div style="text-align:center;padding:40px;">⏳ جاري تحميل بياناتك... يرجى تحديث الصفحة</div>`; setTimeout(() => { if(TD_ADMIN_API_URL) loadOrdersListener(); }, 1000); return; }
    const myOrders = state.orders.filter(o => String(o.customerPhone).trim() === String(cust.phone).trim());
    if (myOrders.length === 0) { c.innerHTML = `<div style="text-align:center;padding:40px;">${i18n[state.currentLang].no_orders}</div>`; return; }
    const statusMap = {
        'new': { text: i18n[state.currentLang].new, color: '#b45309', bg: '#fffbeb', icon: 'fa-hourglass-half' },
        'confirmed': { text: i18n[state.currentLang].confirmed, color: '#1d4ed8', bg: '#eff6ff', icon: 'fa-check-circle' },
        'on_the_way': { text: i18n[state.currentLang].on_the_way, color: '#6d28d9', bg: '#f5f3ff', icon: 'fa-truck' },
        'out_for_delivery': { text: i18n[state.currentLang].out_for_delivery, color: '#a21caf', bg: '#fdf4ff', icon: 'fa-box-open' },
        'delivered': { text: i18n[state.currentLang].delivered, color: '#047857', bg: '#ecfdf5', icon: 'fa-check-double' },
        'cancelled': { text: i18n[state.currentLang].cancelled, color: '#b91c1c', bg: '#fef2f2', icon: 'fa-times-circle' }
    };
    c.innerHTML = myOrders.map(o => {
        const status = statusMap[o.status] || statusMap['new']; const debt = cust.isVip ? getOrderRemainingDebt(o) : 0;
        let debtHtml = ''; if (debt > 0) { debtHtml = `<div style="background: #fee2e2; border: 1px solid #ef4444; padding: 10px; border-radius: 8px; margin-top: 10px; display: flex; justify-content: space-between; align-items: center;"><span style="font-weight: bold; color: #b91c1c;"><i class="fas fa-exclamation-triangle"></i> ${i18n[state.currentLang].debt_alert}</span><span style="font-family: monospace; font-size: 1.1rem; font-weight: 900; color: #b91c1c;">${fmtMoney(debt)}</span></div>`; }
        let confirmBtnHtml = ''; if (o.status === 'on_the_way' || o.status === 'out_for_delivery') { confirmBtnHtml = `<button onclick="customerConfirmReceipt(${o.id})" class="btn-primary" style="background:#10b981; margin-top:10px; width:100%; padding:10px;">${i18n[state.currentLang].confirm_receipt}</button>`; }
        const itemsList = o.items.map(i => { const components = i.isPack && Array.isArray(i.packItems) && i.packItems.length ? `<div style="font-size:0.78rem; margin:2px 0 5px 10px; color:var(--text-mid);">${i.packItems.map(comp => `${esc(state.products.find(p => String(p.id) === String(comp.id))?.name || comp.name || 'Produit')} × ${Number(comp.qty)||0}`).join(' · ')}</div>` : ''; return `<div style="display:flex; justify-content:space-between; font-size:0.85rem; color:var(--text-mid); margin-bottom:4px;"><span>${esc(i.name)} (x${i.qty})</span><span>${fmtMoney(i.price * i.qty)}</span></div>${components}`; }).join('');
        return `<div class="admin-card" style="flex-direction: column; align-items: stretch; gap: 12px; margin-bottom: 15px;"><div style="display:flex; justify-content: space-between; align-items: center; gap:10px;"><strong style="font-size: 1.05rem;">${i18n[state.currentLang].order_num} #${String(o.id).slice(-6)}</strong></div><div role="status" aria-live="polite" style="display:flex; align-items:center; justify-content:space-between; gap:12px; width:100%; box-sizing:border-box; padding:14px 16px; border-radius:12px; background:${status.bg}; border:1px solid ${status.color}55; border-inline-start:5px solid ${status.color};"><div style="display:flex; align-items:center; gap:11px; min-width:0;"><span style="width:42px; height:42px; flex:0 0 42px; display:flex; align-items:center; justify-content:center; border-radius:50%; background:#ffffff; color:${status.color}; font-size:1.25rem;"><i class="fas ${status.icon}" aria-hidden="true"></i></span><div style="display:flex; flex-direction:column; gap:3px; min-width:0;"><small style="font-size:.76rem; font-weight:700; color:${status.color}; opacity:.85;">${state.currentLang === 'fr' ? 'ÉTAT DE LA COMMANDE' : 'حالة الطلبية'}</small><strong style="font-size:1.08rem; line-height:1.4; color:${status.color};">${status.text}</strong></div></div><i class="fas fa-chevron-left" aria-hidden="true" style="color:${status.color}; opacity:.65; font-size:.9rem;"></i></div>${o.trackingNumber ? `<div style="background: #e0f2fe; border: 1px solid #7dd3fc; padding: 12px; border-radius: 8px; display: flex; justify-content: space-between; align-items: center;"><span style="font-weight: bold; color: #0369a1;"><i class="fas fa-truck"></i> ${i18n[state.currentLang].your_tracking_code}:</span><span style="font-family: monospace; font-size: 1.2rem; font-weight: 900; color: #0f172a;">${esc(o.trackingNumber)}</span></div>` : ''}<div style="background:var(--bg-light); padding:10px; border-radius:8px;">${itemsList}${Number(o.crownDiscountAmount || 0) > 0 ? `<div style="display:flex;justify-content:space-between;margin-top:8px;color:#a16207;font-weight:800"><span><i class="fas fa-crown"></i> ${state.currentLang === 'fr' ? 'Remise Couronne' : 'تخفيض التاج'} ()</span><span>− ${fmtMoney(o.crownDiscountAmount)}</span></div>` : ''}${Number(o.promoDiscountAmount || 0) > 0 ? `<div style="display:flex;justify-content:space-between;margin-top:6px;color:#059669;font-weight:700"><span>${state.currentLang === 'fr' ? 'Code promo' : 'تخفيض البرومو'}</span><span>− ${fmtMoney(o.promoDiscountAmount)}</span></div>` : ''}<div style="display:flex; justify-content:space-between; margin-top:8px; padding-top:8px; border-top:1px dashed var(--border); font-weight:bold;"><span>${i18n[state.currentLang].total_with_delivery}</span><span>${fmtMoney(o.total)}</span></div></div>${debtHtml}${confirmBtnHtml}<div style="display: flex; justify-content: space-between; align-items: center; border-top: 1px solid var(--border); padding-top: 12px; flex-wrap: wrap; gap: 10px;"><small style="color: var(--text-mid);">${new Date(o.createdAt).toLocaleDateString()}</small><button onclick="printOrderInvoice(${o.id})" class="btn-primary" style="padding:10px 15px; width:auto; background:#6366f1;"><i class="fas fa-print"></i> ${i18n[state.currentLang].print_invoice}</button></div></div>`;
    }).join('');
}
window.renderMyOrders = renderMyOrders;

async function customerConfirmReceipt(orderId) {
    if (!confirm(i18n[state.currentLang].confirm_receipt_q)) return;
    try {
        const result = await callCustomerWorker('customerConfirmReceipt', { id: orderId });
        const order = result.order || { ...state.orders.find(x => String(x.id) === String(orderId)), status: 'delivered' };
        const index = state.orders.findIndex(x => String(x.id) === String(orderId));
        if (index >= 0) state.orders[index] = order;
        save(K.orders, state.orders);
        try {
            const refreshed = await fetchCustomerDataViaWorker(state.session.customerToken);
            if (refreshed.customer) {
                const customerIndex = state.customers.findIndex(c => String(c.id) === String(refreshed.customer.id));
                if (customerIndex >= 0) state.customers[customerIndex] = { ...state.customers[customerIndex], ...refreshed.customer };
                else state.customers.push(refreshed.customer);
                save(K.customers, state.customers);
            }
            if (Array.isArray(refreshed.orders)) { state.orders = refreshed.orders; save(K.orders, state.orders); }
        } catch (_) {}
        toast(i18n[state.currentLang].receipt_confirmed); renderMyOrders();
    } catch (error) { toast(error.message || i18n[state.currentLang].save_failed, 'error'); }
}
window.customerConfirmReceipt = customerConfirmReceipt;


function getOrderDiscountBreakdown(order) {
    const storedDiscount = Math.max(0, Number(order?.discount) || 0);
    const crown = Math.max(0, Number(order?.crownDiscountAmount) || 0);
    let promo = Math.max(0, Number(order?.promoDiscountAmount) || 0);
    let legacy = 0;

    // Older orders may store the discount only in the generic "discount" field.
    // Use it as a promo discount when a coupon code exists; otherwise show it as
    // a legacy/general discount. Never add it to an explicit crown/promo amount.
    if (crown <= 0 && promo <= 0 && storedDiscount > 0) {
        if (order?.promoCode || order?.couponCode) promo = storedDiscount;
        else legacy = storedDiscount;
    }

    return { crown, promo, legacy, total: crown + promo + legacy };
}

function printOrderInvoice(orderId) {
    const order = state.orders.find(o => o.id === orderId); if (!order) return;
    const storeName = state.settings.shopName || 'Thier Décor'; const storePhone = state.settings.shopPhone || ''; const storeAddress = state.settings.shopAddress || '';
    let rows = order.items.map(i => { const components = i.isPack && Array.isArray(i.packItems) && i.packItems.length ? `<br><small style="color:#64748b;">Composition : ${i.packItems.map(comp => `${esc(state.products.find(p => String(p.id) === String(comp.id))?.name || comp.name || 'Produit')} × ${Number(comp.qty)||0}`).join(' · ')}</small>` : ''; return `<tr><td style="padding:12px; border-bottom:1px solid #eee;">${esc(i.name)}${components}</td><td style="padding:12px; border-bottom:1px solid #eee; text-align:center;">${i.qty}</td><td style="padding:12px; border-bottom:1px solid #eee; text-align:right;">${Number(i.price||0).toLocaleString('fr-FR')} DA</td><td style="padding:12px; border-bottom:1px solid #eee; text-align:right;">${(Number(i.price||0) * Number(i.qty||0)).toLocaleString('fr-FR')} DA</td></tr>`; }).join('');
    const date = new Date(order.createdAt).toLocaleDateString('fr-FR');
    const paid = getRecordedPaidAmount(order); const debt = getOrderRemainingDebt(order); const discounts = getOrderDiscountBreakdown(order);
    let debtRow = ''; if (debt > 0) { debtRow = `<div style="display:flex; justify-content:space-between; margin-top:10px; color:#dc2626; font-weight:bold; font-size:16px;"><span>Reste à payer :</span><span>${debt.toLocaleString('fr-FR')} DA</span></div>`; }
    const htmlContent = `<html><head><meta charset="UTF-8"><title>Facture</title><style>body { font-family: sans-serif; padding:40px; } .header { border-bottom: 3px solid #0ea5e9; padding-bottom: 20px; margin-bottom: 30px; display:flex; justify-content:space-between;} table { width: 100%; border-collapse: collapse; } th { background: #f8fafc; padding: 12px; text-align: right; } .totals { width: 50%; float: right; margin-top:20px;} .total-row { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #eee; }</style></head><body><div class="header"><div><h1>${esc(storeName)}</h1><p>${esc(storePhone)}</p><p>${esc(storeAddress)}</p></div><div><h2>FACTURE</h2><p>N° : #${String(order.id).slice(-6)}</p><p>Date : ${date}</p></div></div><p><strong>Client :</strong> ${esc(order.customerName)}</p><p><strong>Tél :</strong> ${esc(order.customerPhone)}</p><p><strong>Adresse :</strong> ${esc(order.wilaya)} - ${esc(order.commune)} - ${esc(order.address)}</p><br><table><thead><tr><th>Produit</th><th style="text-align: center;">Qté</th><th style="text-align: right;">P.U</th><th style="text-align: right;">Total</th></tr></thead><tbody>${rows}</tbody></table><div class="totals"><div class="total-row"><span>Sous-total :</span><span>${Number(order.itemsTotal ?? (order.items||[]).reduce((sum,i)=>sum+Number(i.price||0)*Number(i.qty||0),0)).toLocaleString('fr-FR')} DA</span></div><div class="total-row"><span>Livraison :</span><span>${(Number(order.deliveryPrice) || 0).toLocaleString('fr-FR')} DA</span></div>${discounts.crown > 0 ? `<div class="total-row" style="color:#a16207"><span>Remise couronne :</span><span>− ${discounts.crown.toLocaleString('fr-FR')} DA</span></div>` : ''}${discounts.promo > 0 ? `<div class="total-row" style="color:#059669"><span>Remise promo ${order.promoCode ? '«' + esc(order.promoCode) + '»' : ''} :</span><span>− ${discounts.promo.toLocaleString('fr-FR')} DA</span></div>` : ''}${discounts.legacy > 0 ? `<div class="total-row" style="color:#059669"><span>Remise :</span><span>− ${discounts.legacy.toLocaleString('fr-FR')} DA</span></div>` : ''}<div class="total-row" style="font-weight:bold; font-size:18px;"><span>Total TTC :</span><span>${Number(order.total||0).toLocaleString('fr-FR')} DA</span></div>${debtRow}</div><div style="clear:both; padding-top:50px;"></div><script>window.onload = function() { setTimeout(function(){ window.print(); }, 500); }</script></body></html>`;
    const printWindow = window.open('', '_blank');
    if (printWindow) { printWindow.document.open(); printWindow.document.write(htmlContent); printWindow.document.close(); } else { toast(i18n[state.currentLang].save_failed, 'error'); }
}
window.printOrderInvoice = printOrderInvoice;

function renderMyRequests() {
    const c = document.getElementById('s-myrequests-list'); if (!c) return; if (!state.session) return;
    const cust = state.customers.find(x => String(x.id) === String(state.session.id)); if (!cust) { c.innerHTML = `<div style="text-align:center;padding:20px;">${i18n[state.currentLang].no_requests}</div>`; return; } const myReqs = state.requests.filter(r => String(r.customerId || '') === String(cust.id) || r.customerPhone === cust.phone);
    const explainer = `<div style="background: var(--primary-light); padding: 12px; border-radius: 8px; margin-bottom: 15px; border: 1px solid var(--border);"><p style="margin: 0; font-size: 0.85rem; color: var(--text-dark); font-weight: bold;">📋</p></div>`;
    if (myReqs.length === 0) { c.innerHTML = explainer + `<div style="text-align:center; padding: 40px 20px; color: var(--text-mid);">${i18n[state.currentLang].no_requests}</div>`; return; }
    c.innerHTML = explainer + myReqs.map(r => { const isFulfilled = r.status === 'fulfilled'; const isRejected = r.status === 'rejected'; const requestStatusText = isFulfilled ? i18n[state.currentLang].status_fulfilled : (isRejected ? i18n[state.currentLang].status_rejected : i18n[state.currentLang].status_pending); const requestStatusColor = isFulfilled ? '#10b981' : (isRejected ? '#ef4444' : '#f59e0b'); return `<div class="admin-card" style="border-right: 4px solid ${requestStatusColor}; flex-direction: column; align-items: stretch; gap: 8px;"><div style="display: flex; justify-content: space-between; align-items: center;"><strong style="font-size: 1rem;">${esc(r.productName)} (x${r.qty})</strong><span style="background: ${isFulfilled ? '#d1fae5' : (isRejected ? '#fee2e2' : '#fef3c7')}; color: ${isFulfilled ? '#059669' : (isRejected ? '#b91c1c' : '#d97706')}; padding: 4px 10px; border-radius: 20px; font-size: 0.75rem; font-weight: bold;">${requestStatusText}</span></div>${r.details ? `<div style="font-size: 0.8rem; color: var(--text-mid);">📝 ${esc(r.details)}</div>` : ''}</div>`; }).join('');
}
window.renderMyRequests = renderMyRequests;

function openMessageModal() {
    if (!state.session || state.session.role !== 'customer' || !state.session.customerToken) {
        toast(state.currentLang === 'fr' ? 'Connectez-vous pour envoyer un message.' : 'سجّل الدخول كزبون لإرسال رسالة.', 'error');
        openCustomerAuthModal();
        return;
    }
    const messageInput = document.getElementById('msg-text');
    if (messageInput) messageInput.value = '';
    openModal('m-customer-message');
}
async function submitCustomerMessage() {
    if (!state.session || state.session.role !== 'customer' || !state.session.customerToken) {
        closeModal('m-customer-message');
        toast(state.currentLang === 'fr' ? 'Connectez-vous pour envoyer un message.' : 'يجب تسجيل الدخول كزبون لإرسال رسالة.', 'error');
        openCustomerAuthModal();
        return;
    }
    const text = document.getElementById('msg-text')?.value.trim() || '';
    if (!text) return toast(i18n[state.currentLang].write_message_first, 'error');
    try {
        const result = await callCustomerWorker('customerSendMessage', { text });
        if (result.message) { state.messages.unshift(result.message); save(K.messages, state.messages); }
        closeModal('m-customer-message'); toast('✅ ' + i18n[state.currentLang].msg_sent_success);
    } catch (error) {
        toast((state.currentLang === 'fr' ? 'Envoi impossible: ' : 'تعذر إرسال الرسالة: ') + (error.message || ''), 'error');
    }
}
window.openMessageModal = openMessageModal; window.submitCustomerMessage = submitCustomerMessage;



function renderCustomerNotifications() {
    const container = document.getElementById('s-customer-notifications-list');
    if (!container) return;
    // The current customer API does not expose a notification feed yet.
    // Show a clear empty state rather than leaving a blank page or broken action.
    const message = state.currentLang === 'fr'
        ? 'Aucune notification pour le moment.'
        : 'لا توجد إشعارات حالياً.';
    container.innerHTML = `<div class="customer-empty-state" role="status" style="text-align:center;padding:42px 18px;color:var(--text-mid);"><i class="fas fa-bell" style="display:block;font-size:2rem;margin-bottom:12px;color:var(--primary);"></i><strong>${message}</strong></div>`;
}
window.renderCustomerNotifications = renderCustomerNotifications;

function renderCustomerMessages() {
    const c = document.getElementById('s-customer-messages-list'); if (!c || !state.session) return;
    const cust = state.customers.find(x => x.id === state.session.id); const myMessages = state.messages.filter(m => m.customerId === state.session.id || m.phone === (cust ? cust.phone : ''));
    if (myMessages.length === 0) { c.innerHTML = `<div style="text-align:center;padding:40px;color:var(--text-mid);">${i18n[state.currentLang].no_previous_messages}</div>`; return; }
    c.innerHTML = myMessages.map(m => `<div class="admin-card" style="flex-direction: column; align-items: stretch; margin-bottom:10px; border-right: 4px solid ${m.reply ? 'var(--success)' : 'var(--primary)'};"><div style="margin-bottom:8px;"><small style="color:var(--text-mid);">${i18n[state.currentLang].your_message} (${new Date(m.date).toLocaleDateString()}):</small><p style="font-weight:bold; margin-top:4px;">${esc(m.text)}</p></div>${m.reply ? `<div style="background:var(--primary-light); padding:10px; border-radius:8px; border:1px solid var(--border);"><small style="color:var(--primary); font-weight:bold;"><i class="fas fa-reply"></i> ${i18n[state.currentLang].admin_reply}:</small><p style="margin-top:4px;">${esc(m.reply)}</p></div>` : `<div style="text-align:center; font-size:0.8rem; color:var(--text-mid);">${i18n[state.currentLang].under_review}</div>`}</div>`).join('');
}
window.renderCustomerMessages = renderCustomerMessages;

let posCart = [];
let posPendingRequestKey = localStorage.getItem('td_pos_pending_request_key') || null;
let posPendingSalePayload = null;
try { posPendingSalePayload = JSON.parse(localStorage.getItem('td_pos_pending_sale_payload') || 'null'); } catch (_) { posPendingSalePayload = null; }
let posSelectedCategory = 'all';

const posTranslations = {
 ar: {
  heading:'البيع من المحل', intro:'اختر المنتجات، راجع السلة، ثم أكّد عملية البيع', saleTab:'البيع', reportsTab:'سجل الفواتير والتقارير', backToHub:'اختيار الإدارة',backToWebsite:'إدارة الموقع', language:'FR',
  customerPanel:'معلومات العميل للفاتورة', optional:'اختياري — اترك الحقول فارغة إذا كان البيع دون بيانات عميل',
  customerName:'اسم العميل', customerPhone:'رقم الهاتف', address:'العنوان', customerAddress:'عنوان العميل',
  products:'المنتجات', searchProducts:'ابحث واختر المنتجات لإضافتها إلى البيع', searchPlaceholder:'ابحث باسم المنتج...',
  allCategories:'كل الأصناف', noProducts:'لا توجد منتجات في هذا الصنف.', available:'متوفر',
  cart:'سلة البيع', reviewCart:'راجع الكميات والمبلغ قبل التأكيد', emptyCart:'السلة فارغة — اختر منتجًا من الأصناف لإضافته.',
  unit:'للوحدة', decrease:'إنقاص الكمية', increase:'زيادة الكمية',
  discount:'التخفيض (دج)', payment:'طريقة الدفع', cash:'نقداً', transfer:'تحويل', card:'بطاقة', other:'أخرى',
  total:'الإجمالي', recover:'استعادة الفواتير المعلّقة', submit:'تأكيد البيع وطباعة الفاتورة',
  stockNote:'يتم خصم المخزون عند تأكيد البيع فقط.', history:'سجل الفواتير وتقارير الأرباح',
  historyNote:'ملخص مبيعات هذا النظام فقط.', refresh:'تحديث',
  today:'مبيعات اليوم', todayProfit:'ربح اليوم', profitBasis:'بعد تكلفة المنتجات والتخفيضات', todaySummary:'ملخص أداء اليوم', todayInvoices:'عدد فواتير اليوم', week:'مبيعات آخر 7 أيام', month:'مبيعات هذا الشهر', profit:'الربح التقديري',
  invoice:'الفاتورة', customer:'العميل', date:'التاريخ', paymentMethod:'الدفع', amount:'الإجمالي',
  noInvoices:'لا توجد فواتير مبيعات بعد.', loadInvoices:'اضغط تحديث لعرض آخر الفواتير.',
  loading:'جارٍ تحميل الفواتير...', loadError:'تعذر تحميل الفواتير:',
  cashCustomer:'زبون نقدي', dayInvoice:'فاتورة', categoryAll:'كل الأصناف', invoiceSearch:'ابحث برقم الفاتورة أو اسم الزبون أو الهاتف', searchInvoices:'بحث', showAllInvoices:'عرض الكل', loadMoreInvoices:'تحميل المزيد', loadedInvoices:'فاتورة محملة',
  pendingExists:'يوجد بيع معلّق. أكمل تسجيله أولاً قبل بدء بيع جديد.',
  pendingEdit:'يوجد بيع معلّق. أكمل تسجيله أولاً قبل تعديل السلة.',
  unavailable:'المنتج غير متوفر.', emptySale:'السلة فارغة.', discountError:'التخفيض أكبر من المجموع.',
  allowPrint:'اسمح بفتح نافذة الفاتورة ثم أعد المحاولة.', saving:'جارٍ تسجيل البيع...',
  recovering:'جارٍ استكمال تسجيل البيع المعلّق...', pendingMessage:'البيع معلّق: تم التعامل مع المخزون، وتتم إعادة محاولة حفظ الفاتورة بنفس العملية.',
  invoiceMissing:'لم يتم استلام رقم الفاتورة.', saveError:'تعذر تسجيل البيع:', saved:'تم تسجيل البيع بنجاح:',
  pendingRetry:' — أعد المحاولة بنفس العملية ولا تبدأ بيعاً جديداً.',
  recoverButton:'استعادة الفواتير المعلّقة', recoveringButton:'جارٍ فحص واستعادة الفواتير...',
  recovered:'تمت استعادة', invoices:'فاتورة', remaining:'، توجد عمليات متبقية؛ اضغط الاستعادة مجدداً لإكمالها',
  recoverError:'تعذرت استعادة الفواتير:', noData:'لا توجد بيانات'
 },
 fr: {
  heading:'Vente', intro:'Choisissez les produits, vérifiez le panier, puis confirmez la vente.', saleTab:'Vente', reportsTab:'Factures et rapports', backToHub:'Choisir un espace', backToWebsite:'Administration du site', language:'AR',
  customerPanel:'Informations client pour la facture', optional:'Facultatif — laissez les champs vides pour une vente sans coordonnées client.',
  customerName:'Nom du client', customerPhone:'Téléphone', address:'Adresse', customerAddress:'Adresse du client',
  products:'Produits', searchProducts:'Recherchez et choisissez les produits à ajouter à la vente.',
  searchPlaceholder:'Rechercher un produit...', allCategories:'Toutes les catégories',
  noProducts:'Aucun produit dans cette catégorie.', available:'Disponible',
  cart:'Panier', reviewCart:'Vérifiez les quantités et le montant avant confirmation.',
  emptyCart:'Le panier est vide — choisissez un produit pour l’ajouter.',
  unit:'l’unité', decrease:'Diminuer la quantité', increase:'Augmenter la quantité',
  discount:'Remise (DA)', payment:'Mode de paiement', cash:'Espèces', transfer:'Virement', card:'Carte', other:'Autre',
  total:'Total', recover:'Récupérer les factures en attente', submit:'Confirmer la vente et imprimer la facture',
  stockNote:'Le stock est déduit uniquement après confirmation de la vente.',
  history:'Historique des factures et bénéfices', historyNote:'Résumé des ventes de ce système uniquement.',
  refresh:'Actualiser', todaySummary:'Résumé du jour', todayInvoices:'Factures du jour', todayProfit:'Bénéfice du jour', profitBasis:'Après coût des produits et remises', today:'Ventes du jour', week:'Ventes des 7 derniers jours',
  month:'Ventes du mois', profit:'Bénéfice estimé', invoice:'Facture', customer:'Client',
  date:'Date', paymentMethod:'Paiement', amount:'Total', noInvoices:'Aucune facture pour le moment.',
  loadInvoices:'Cliquez sur Actualiser pour afficher les dernières factures.',
  loading:'Chargement des factures...', loadError:'Impossible de charger les factures :',
  cashCustomer:'Client comptant', dayInvoice:'facture', categoryAll:'Toutes les catégories', invoiceSearch:'Rechercher par numéro, nom du client ou téléphone', searchInvoices:'Rechercher', showAllInvoices:'Tout afficher', loadMoreInvoices:'Charger plus', loadedInvoices:'factures chargées',
  pendingExists:'Une vente est en attente. Terminez-la avant de commencer une nouvelle vente.',
  pendingEdit:'Une vente est en attente. Terminez-la avant de modifier le panier.',
  unavailable:'Produit indisponible.', emptySale:'Le panier est vide.',
  discountError:'La remise dépasse le sous-total.', allowPrint:'Autorisez la fenêtre de facture puis réessayez.',
  saving:'Enregistrement de la vente...', recovering:'Finalisation de la vente en attente...',
  pendingMessage:'Vente en attente : le stock a été traité et l’enregistrement de la facture sera réessayé avec la même opération.',
  invoiceMissing:'Le numéro de facture n’a pas été reçu.',
  saveError:'Impossible d’enregistrer la vente :', saved:'Vente enregistrée avec succès :',
  pendingRetry:' — Réessayez la même opération sans commencer une nouvelle vente.',
  recoverButton:'Récupérer les factures en attente', recoveringButton:'Vérification et récupération des factures...',
  recovered:'', invoices:'facture(s) récupérée(s)', remaining:', des opérations restent à traiter ; relancez la récupération.',
  recoverError:'Échec de la récupération des factures :', noData:'Aucune donnée'
 }
};
function posText(key) { return posTranslations[state.currentLang === 'fr' ? 'fr' : 'ar'][key] || posTranslations.ar[key] || key; }
function applyPOSTranslations() {
 const lang=state.currentLang==='fr'?'fr':'ar';
 const root=document.getElementById('sec-pos'); if(!root)return;
 root.setAttribute('lang',lang); root.setAttribute('dir',lang==='fr'?'ltr':'rtl');
 root.querySelectorAll('[data-pos-i18n]').forEach(el=>{const key=el.getAttribute('data-pos-i18n');if(posTranslations[lang][key])el.textContent=posTranslations[lang][key];});
 root.querySelectorAll('[data-pos-placeholder]').forEach(el=>{const key=el.getAttribute('data-pos-placeholder');if(posTranslations[lang][key])el.setAttribute('placeholder',posTranslations[lang][key]);});
 const search=root.querySelector('#pos-search');if(search)search.setAttribute('aria-label',posText('searchPlaceholder'));
 const invoiceSearch=root.querySelector('#pos-invoice-search');if(invoiceSearch)invoiceSearch.setAttribute('placeholder',posText('invoiceSearch'));
 const searchButton=root.querySelector('#pos-invoice-search-button');if(searchButton)searchButton.innerHTML='<i class="fas fa-search"></i> '+posText('searchInvoices');
 const clearButton=root.querySelector('#pos-invoice-clear-button');if(clearButton)clearButton.innerHTML='<i class="fas fa-times"></i> '+posText('showAllInvoices');
 const moreButton=root.querySelector('#pos-load-more');if(moreButton)moreButton.innerHTML='<i class="fas fa-chevron-down"></i> '+posText('loadMoreInvoices');
 const loadedCount=root.querySelector('#pos-sales-count');if(loadedCount&&loadedCount.textContent)loadedCount.textContent=loadedCount.textContent.split(' ')[0]+' '+posText('loadedInvoices');
}

function renderPOSProducts() {
 const target=document.getElementById('pos-products'); if(!target)return;
 const q=String(document.getElementById('pos-search')?.value||'').trim().toLocaleLowerCase();
 const allProducts=Array.isArray(state.products)?state.products:[];
 const available=allProducts.filter(p=>Number(p.qty)>0);
 // Show every configured category, even if its products are temporarily out of stock.
 const categories=[...new Set(allProducts.map(p=>String(p.category||'').trim()).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'ar'));
 if(posSelectedCategory!=='all'&&!categories.includes(posSelectedCategory))posSelectedCategory='all';
 const filters=document.getElementById('pos-category-filters');
 if(filters)filters.innerHTML=[['all',posText('allCategories'),available.length],...categories.map(name=>[name,name,available.filter(p=>String(p.category||'').trim()===name).length])].map(([key,label,count])=>'<button type="button" class="pos-category-chip'+(posSelectedCategory===key?' active':'')+'" aria-pressed="'+(posSelectedCategory===key?'true':'false')+'" onclick="posSelectCategory(decodeURIComponent(\''+encodeURIComponent(key)+'\'))">'+esc(label)+' <span>'+count+'</span></button>').join('');
 const products=available.filter(p=>(posSelectedCategory==='all'||String(p.category||'').trim()===posSelectedCategory)&&String(p.name||'').toLocaleLowerCase().includes(q)).slice(0,80);
 target.innerHTML=products.map(p=>{const image=getProductImages(p)[0];return '<button type="button" class="admin-card pos-product-card" onclick="posAddProduct('+Number(p.id)+')"><div class="pos-product-image">'+(image?'<img src="'+esc(image)+'" loading="lazy">':'<i class="fas fa-box-open"></i>')+'</div><strong>'+esc(p.name)+'</strong><small>'+fmtMoney(effectiveProductPrice(p))+' · '+posText('available')+': '+Number(p.qty)+'</small></button>';}).join('')||'<p class="pos-empty-products">'+posText('noProducts')+'</p>';
}
function posSelectCategory(category){posSelectedCategory=category||'all';renderPOSProducts();}
window.posSelectCategory=posSelectCategory;
window.renderPOSProducts=renderPOSProducts;
function posAddProduct(id){if(posPendingSalePayload)return toast(posText('pendingExists'),'error');const p=(state.products||[]).find(x=>Number(x.id)===Number(id));if(!p||Number(p.qty)<=0)return toast(posText('unavailable'),'error');const line=posCart.find(x=>Number(x.id)===Number(id));if(line)line.qty=Math.min(Number(p.qty),line.qty+1);else posCart.push({id:Number(p.id),qty:1});renderPOSCart();}
window.posAddProduct=posAddProduct;
function posChangeQty(id,delta){if(posPendingSalePayload)return toast(posText('pendingEdit'),'error');const line=posCart.find(x=>Number(x.id)===Number(id));const p=(state.products||[]).find(x=>Number(x.id)===Number(id));if(!line||!p)return;line.qty=Math.max(0,Math.min(Number(p.qty),line.qty+delta));if(!line.qty)posCart=posCart.filter(x=>Number(x.id)!==Number(id));renderPOSCart();}
window.posChangeQty=posChangeQty;
function renderPOSCart(){
 const target=document.getElementById('pos-cart');if(!target)return;let subtotal=0;
 target.innerHTML=posCart.map(line=>{const p=(state.products||[]).find(x=>Number(x.id)===Number(line.id));if(!p)return '';const price=effectiveProductPrice(p);const lineTotal=price*line.qty;subtotal+=lineTotal;return '<article class="pos-cart-line"><div class="pos-cart-line-info"><strong>'+esc(p.name)+'</strong><small>'+fmtMoney(price)+' '+posText('unit')+'</small></div><div class="pos-cart-line-actions"><button type="button" class="pos-qty-button" aria-label="'+posText('decrease')+'" onclick="posChangeQty('+line.id+',-1)">−</button><b>'+line.qty+'</b><button type="button" class="pos-qty-button" aria-label="'+posText('increase')+'" onclick="posChangeQty('+line.id+',1)">+</button></div><strong class="pos-cart-line-total">'+fmtMoney(lineTotal)+'</strong></article>';}).join('')||'<p class="pos-empty-cart">'+posText('emptyCart')+'</p>';
 const discount=Math.max(0,Number(document.getElementById('pos-discount')?.value||0));const total=Math.max(0,subtotal-discount);const el=document.getElementById('pos-total');if(el)el.textContent=posText('total')+': '+fmtMoney(total);const count=posCart.reduce((n,x)=>n+x.qty,0);const badge=document.getElementById('pos-cart-count');if(badge)badge.textContent=String(count);return {subtotal,discount,total};
}
window.renderPOSCart=renderPOSCart;

function printPOSSale(sale,popup,language){
 // Read the language currently applied to the POS screen, not a stale global value.
 const uiLanguage=String(language||document.getElementById('sec-pos')?.getAttribute('lang')||state.currentLang||'ar').toLowerCase();
 const fr=uiLanguage.startsWith('fr');
 const locale=fr?'fr-FR':'ar-DZ';
 const money=value=>Number(value||0).toLocaleString(locale,{minimumFractionDigits:2,maximumFractionDigits:2})+(fr?' DA':' دج');
 const rows=(sale.items||[]).map(item=>'<tr><td>'+esc(item.name)+'</td><td>'+Number(item.qty||0)+'</td><td>'+money(item.price)+'</td><td>'+money(Number(item.qty||0)*Number(item.price||0))+'</td></tr>').join('');
 popup=popup||window.open('','_blank','width=760,height=800');
 if(!popup){toast(fr?'Autorisez la fenêtre de facture.':'اسمح بفتح نافذة الفاتورة.','error');return;}
 const shopName=sale.store_name||state.settings?.shopName||'Thier Décor';
 const shopPhone=sale.store_phone||state.settings?.shopPhone||'';
 const shopAddress=sale.store_address||state.settings?.shopAddress||'';
 const customerName=sale.customer_name||(fr?'Client comptant':'زبون نقدي');
 const customerPhone=sale.customer_phone||'—';
 const customerAddress=sale.customer_address||'—';
 const date=sale.created_at?new Date(sale.created_at).toLocaleString(locale):new Date().toLocaleString(locale);
 const subtotal=(sale.items||[]).reduce((sum,item)=>sum+Number(item.price||0)*Number(item.qty||0),0);
 const discount=Math.max(0,Number(sale.discount)||0);
 const labels=fr
  ?{invoice:'FACTURE',number:'N° de facture',date:'Date',client:'Client',phone:'Téléphone',address:'Adresse',item:'Désignation',qty:'Qté',price:'Prix unitaire',lineTotal:'Total',subtotal:'Sous-total',discount:'Remise',grand:'Total à payer',thanks:'Merci pour votre confiance !',download:'Télécharger la facture A4 (PDF)'}
  :{invoice:'فاتورة',number:'رقم الفاتورة',date:'التاريخ',client:'الزبون',phone:'الهاتف',address:'العنوان',item:'المنتج',qty:'الكمية',price:'السعر الوحدوي',lineTotal:'الإجمالي',subtotal:'المجموع الفرعي',discount:'التخفيض',grand:'المبلغ المستحق',thanks:'شكراً لثقتكم بنا!',download:'تحميل الفاتورة A4 (PDF)'};
 const html='<!doctype html><html lang="'+(fr?'fr':'ar')+'" dir="'+(fr?'ltr':'rtl')+'"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+labels.invoice+' '+esc(sale.invoice_no||'')+'</title><style>*{box-sizing:border-box}html[lang="fr"] body{direction:ltr;text-align:left}html[lang="ar"] body{direction:rtl;text-align:right}body{font-family:Arial,Tahoma,sans-serif;padding:32px;color:#1e293b;max-width:850px;margin:auto}.header{border-bottom:3px solid #0ea5e9;padding-bottom:18px;margin-bottom:22px;display:flex;justify-content:space-between;gap:20px}.header h1{margin:0 0 8px;color:#075985}.header p{margin:4px 0;color:#475569;font-size:13px}.invoice-title{text-align:end}.invoice-title h2{margin:0 0 8px;color:#075985}.client{margin:18px 0 24px;line-height:1.9}.client p{margin:4px 0}.client strong{color:#075985}table{width:100%;border-collapse:collapse;margin-top:16px}th{background:#f1f5f9;padding:11px;text-align:start;color:#075985}td{padding:11px;border-bottom:1px solid #e5e7eb;text-align:start}.totals{width:55%;margin:20px 0 0 auto}.total-row{display:flex;justify-content:space-between;gap:18px;padding:8px 0;border-bottom:1px solid #eee}.grand{font-weight:bold;font-size:19px;color:#075985;border-top:2px solid #0ea5e9;margin-top:8px;padding-top:12px}.thanks{text-align:center;margin-top:40px;color:#64748b;font-size:12px}.invoice-actions{display:flex;justify-content:flex-end;margin:0 0 20px}.invoice-download{border:0;border-radius:9px;background:#0284c7;color:#fff;padding:12px 20px;font-size:15px;font-weight:700;cursor:pointer}@page{size:A4;margin:15mm}@media print{.invoice-actions{display:none!important}body{padding:0;max-width:none}.header,.client,table,.totals{break-inside:avoid}}@media(max-width:560px){body{padding:15px}.header{flex-direction:column}.totals{width:100%}}</style></head><body><div class="invoice-actions"><button class="invoice-download" type="button" onclick="window.print()">&#8681; '+labels.download+'</button></div><header class="header"><div><h1>'+esc(shopName)+'</h1>'+(shopPhone?'<p>'+labels.phone+': '+esc(shopPhone)+'</p>':'')+(shopAddress?'<p>'+labels.address+': '+esc(shopAddress)+'</p>':'')+'</div><div class="invoice-title"><h2>'+labels.invoice+'</h2><p>'+labels.number+': '+esc(sale.invoice_no||'—')+'</p><p>'+labels.date+': '+esc(date)+'</p></div></header><section class="client"><p><strong>'+labels.client+':</strong> '+esc(customerName)+'</p><p><strong>'+labels.phone+':</strong> '+esc(customerPhone)+'</p><p><strong>'+labels.address+':</strong> '+esc(customerAddress)+'</p></section><table><thead><tr><th>'+labels.item+'</th><th>'+labels.qty+'</th><th>'+labels.price+'</th><th>'+labels.lineTotal+'</th></tr></thead><tbody>'+rows+'</tbody></table><section class="totals"><div class="total-row"><span>'+labels.subtotal+':</span><span>'+money(subtotal)+'</span></div>'+(discount>0?'<div class="total-row"><span>'+labels.discount+':</span><span>− '+money(discount)+'</span></div>':'')+'<div class="total-row grand"><span>'+labels.grand+':</span><span>'+money(sale.total)+'</span></div></section><p class="thanks">'+labels.thanks+'</p></body></html>';
 popup.document.open();popup.document.write(html);popup.document.close();popup.focus();
}

async function submitPOSSale(){
 const pendingPayload=posPendingSalePayload;
 if(!posCart.length&&!pendingPayload)return toast(posText('emptySale'),'error');
 const totals=pendingPayload?null:renderPOSCart();
 if(!pendingPayload&&totals.discount>totals.subtotal)return toast(posText('discountError'),'error');
 const invoiceWindow=window.open('about:blank','_blank','width=520,height=760');
 if(!invoiceWindow)return toast(posText('allowPrint'),'error');
 const button=document.querySelector('#sec-pos button[onclick="submitPOSSale()"]');
 if(button){button.disabled=true;button.textContent=pendingPayload?posText('recovering'):posText('saving');}
 try{
  if(!posPendingSalePayload){
   if(!posPendingRequestKey)posPendingRequestKey=crypto.randomUUID();
   posPendingSalePayload={
    requestKey:posPendingRequestKey,
    items:posCart.map(x=>({id:x.id,qty:x.qty})),
    discount:totals.discount,
    paymentMethod:document.getElementById('pos-payment')?.value||'cash',
    customerName:document.getElementById('pos-customer-name')?.value?.trim()||'',
    customerPhone:document.getElementById('pos-customer-phone')?.value?.trim()||'',
    customerAddress:document.getElementById('pos-customer-address')?.value?.trim()||'',
    storeName:state.settings?.shopName||'Thier Décor',
    storePhone:state.settings?.shopPhone||'',
    storeAddress:state.settings?.shopAddress||''
   };
   localStorage.setItem('td_pos_pending_request_key',posPendingRequestKey);
   localStorage.setItem('td_pos_pending_sale_payload',JSON.stringify(posPendingSalePayload));
  }
  const result=await callAdminWorker('adminCreateStoreSale',posPendingSalePayload);
  if(result?.pending===true){
   if(invoiceWindow&&!invoiceWindow.closed)invoiceWindow.close();
   toast(result.error||posText('pendingMessage'),'error');
   return;
  }
  if(!result.sale?.invoice_no)throw new Error(result.error||posText('invoiceMissing'));
  printPOSSale(result.sale,invoiceWindow);
  posPendingRequestKey=null;
  posPendingSalePayload=null;
  localStorage.removeItem('td_pos_pending_request_key');
  localStorage.removeItem('td_pos_pending_sale_payload');
  posCart=[];
  const d=document.getElementById('pos-discount');if(d)d.value='0';
  ['pos-customer-name','pos-customer-phone','pos-customer-address'].forEach(id=>{const el=document.getElementById(id);if(el)el.value='';});
  try{
   await loadOrdersListener({forceProducts:true,forceWait:true});
   renderPOSProducts();renderPOSCart();
  }catch(refreshError){
   console.warn('POS sale saved, but product refresh failed:',refreshError);
  }
  toast(posText('saved')+' '+result.sale.invoice_no);
  refreshPOSSales({ summaryOnly: true }).catch(error => console.warn('POS daily summary refresh failed:', error));
 }catch(e){
  if(invoiceWindow&&!invoiceWindow.closed)invoiceWindow.close();
  toast(posText('saveError')+' '+(e.message||'')+(posPendingSalePayload?posText('pendingRetry'):''),'error');
 }finally{
  if(button){button.disabled=false;button.innerHTML=posPendingSalePayload?'<i class="fas fa-sync-alt"></i> '+(state.currentLang==='fr'?'Terminer la vente en attente et imprimer':'استكمال البيع المعلّق وطباعة الفاتورة'):'<i class="fas fa-check-circle"></i> '+posText('submit');}
 }
}
let posSalesOffset = 0;
let posSalesSearch = '';
let posSalesLoading = false;
// Do not drop a history request when the daily-summary request is still running.
// A full/search refresh is replayed immediately after the in-flight request settles.
let posSalesQueuedRefresh = null;
function renderPOSSalesRows(rows, append = false) {
 const target=document.getElementById('pos-sales-history');
 if(!target)return;
 const money=value=>fmtMoney(Number(value||0));
 const downloadLabel=state.currentLang==='fr'?'Télécharger A4':'تحميل A4';
 const htmlRows=rows.map(sale=>{
  const items=Array.isArray(sale.pos_sale_items)?sale.pos_sale_items:[];
  const margin=items.reduce((sum,item)=>sum+((Number(item.unit_price)||0)-(Number(item.unit_cost)||0))*(Number(item.quantity)||0),0);
  const profit=margin-(Number(sale.discount)||0);
  const date=new Date(sale.created_at);
  const payment=(state.currentLang==='fr'?{cash:'Espèces',transfer:'Virement',card:'Carte',other:'Autre'}:{cash:'نقداً',transfer:'تحويل',card:'بطاقة',other:'أخرى'})[sale.payment_method]||sale.payment_method||'—';
  return '<tr><td><strong>'+esc(sale.invoice_no||'—')+'</strong></td><td>'+esc(sale.customer_name||posText('cashCustomer'))+'<br><small>'+esc(sale.customer_phone||'')+'</small></td><td>'+date.toLocaleString(state.currentLang==='fr'?'fr-FR':'ar-DZ')+'</td><td>'+esc(payment)+'</td><td>'+money(sale.total)+'</td><td>'+money(profit)+'</td><td><button type="button" class="pos-invoice-download-btn" data-sale-id="'+esc(String(sale.id))+'" onclick="downloadPOSSaleInvoice(this.dataset.saleId)"><i class="fas fa-file-pdf"></i> '+downloadLabel+'</button></td></tr>';
 }).join('');
 const tableHead='<div style="overflow-x:auto;"><table class="admin-table pos-invoice-table" style="width:100%;min-width:760px;"><thead><tr><th>'+posText('invoice')+'</th><th>'+posText('customer')+'</th><th>'+posText('date')+'</th><th>'+posText('paymentMethod')+'</th><th>'+posText('amount')+'</th><th>'+posText('profit')+'</th><th>'+(state.currentLang==='fr'?'Facture':'الفاتورة')+'</th></tr></thead><tbody>';
 if(append){
  const tbody=target.querySelector('tbody');
  if(tbody)tbody.insertAdjacentHTML('beforeend',htmlRows);
  else target.innerHTML=tableHead+htmlRows+'</tbody></table></div>';
 }else target.innerHTML=htmlRows?tableHead+htmlRows+'</tbody></table></div>':'<p style="text-align:center;color:var(--text-mid);padding:18px;">'+posText('noInvoices')+'</p>';
}
async function downloadPOSSaleInvoice(saleId){
 const popup=window.open('about:blank','_blank','width=760,height=800');
 if(!popup){toast(posText('allowPrint'),'error');return;}
 try{
  popup.document.write('<!doctype html><html><head><meta charset="utf-8"><title>...</title></head><body style="font-family:Arial;padding:30px;text-align:center;">'+(state.currentLang==='fr'?'Chargement de la facture...':'جارٍ تحميل الفاتورة...')+'</body></html>');
  const result=await callAdminWorker('adminGetPOSSaleInvoice',{id:String(saleId)});
  const sale=result.sale;
  if(!sale||!Array.isArray(sale.pos_sale_items)||!sale.pos_sale_items.length)throw new Error(state.currentLang==='fr'?'Les détails de la facture sont indisponibles.':'تفاصيل الفاتورة غير متاحة.');
  const items=sale.pos_sale_items.map(item=>({name:item.product_name||item.name||'—',qty:Number(item.quantity||0),price:Number(item.unit_price||0)}));
  const invoice={invoice_no:sale.invoice_no,created_at:sale.created_at,customer_name:sale.customer_name,customer_phone:sale.customer_phone,customer_address:sale.customer_address,store_name:sale.store_name||state.settings?.shopName||'Thier Décor',store_phone:sale.store_phone||state.settings?.shopPhone||'',store_address:sale.store_address||state.settings?.shopAddress||'',discount:sale.discount,total:sale.total,items};
  printPOSSale(invoice,popup);
 }catch(error){try{popup.close();}catch(_){}toast((state.currentLang==='fr'?'Téléchargement impossible : ':'تعذر تحميل الفاتورة: ')+(error.message||''),'error');}
}
window.downloadPOSSaleInvoice=downloadPOSSaleInvoice;
async function refreshPOSSales(options={}){
 const target=document.getElementById('pos-sales-history');
 if(posSalesLoading){
  // A full history/search request must not be lost behind a summary-only request.
  if(!options.summaryOnly)posSalesQueuedRefresh={...options};
  return;
 }
 const append=options.append===true;
 if(!append)posSalesOffset=0;
 if(target&&!append)target.innerHTML='<p style="text-align:center;padding:18px;">'+posText('loading')+'</p>';
 posSalesLoading=true;
 try{
  const result=await callAdminWorker('adminListPOSSales',{limit:options.summaryOnly?1:50,offset:options.summaryOnly?0:posSalesOffset,search:options.summaryOnly?'':posSalesSearch});
  const summary=result.summary||{};
  const money=value=>fmtMoney(Number(value||0));
  for(const [period,label] of [['today','day'],['week','week'],['month','month']]){
   const row=summary[period]||{};
   const sales=document.getElementById('pos-'+label+'-sales');
   const profit=document.getElementById('pos-'+label+'-profit');
   if(sales)sales.textContent=money(row.sales);
   if(profit)profit.textContent=posText('profit')+': '+money(row.profit)+' · '+Number(row.count||0)+' '+posText('dayInvoice');
   if(period==='today'){
    document.querySelectorAll('[data-pos-summary="today-sales"]').forEach(el=>el.textContent=money(row.sales));
    document.querySelectorAll('[data-pos-summary="today-profit"]').forEach(el=>el.textContent=money(row.profit));
    document.querySelectorAll('[data-pos-summary="today-count"]').forEach(el=>el.textContent=Number(row.count||0)+' '+posText('dayInvoice'));
   }
  }
  const rows=Array.isArray(result.sales)?result.sales:[];
  if(!options.summaryOnly){
   renderPOSSalesRows(rows,append);
   posSalesOffset+=rows.length;
  }
  const more=document.getElementById('pos-load-more');
  if(more)more.style.display=result.hasMore?'inline-flex':'none';
  const count=document.getElementById('pos-sales-count');
  if(count)count.textContent=String(posSalesOffset);
 }catch(error){
  if(target&&!append)target.innerHTML='<p style="color:#b91c1c;padding:18px;">'+posText('loadError')+' '+esc(error.message||'')+'</p>';
  else toast(posText('loadError')+' '+(error.message||''),'error');
 }finally{
  posSalesLoading=false;
  const queued=posSalesQueuedRefresh;
  posSalesQueuedRefresh=null;
  if(queued)Promise.resolve().then(()=>refreshPOSSales(queued));
 }
}
async function searchPOSSales(){
 posSalesSearch=String(document.getElementById('pos-invoice-search')?.value||'').trim().slice(0,100);
 await refreshPOSSales();
}
async function clearPOSSalesSearch(){
 const input=document.getElementById('pos-invoice-search');if(input)input.value='';
 posSalesSearch='';await refreshPOSSales();
}
async function loadMorePOSSales(){await refreshPOSSales({append:true});}
window.searchPOSSales=searchPOSSales;
window.clearPOSSalesSearch=clearPOSSalesSearch;
window.loadMorePOSSales=loadMorePOSSales;
window.refreshPOSSales=refreshPOSSales;

async function recoverPendingPOSSales(){
 const button=document.querySelector('#sec-pos button[onclick="recoverPendingPOSSales()"]');
 if(button){button.disabled=true;button.textContent=posText('recoveringButton');}
 let cursor=null,totalRecovered=0,blocked=false,finished=false;
 try{
  try{cursor=JSON.parse(localStorage.getItem('td_pos_recovery_cursor')||'null');}catch(_){cursor=null;}
  for(let page=0;page<10;page++){
   const result=await callAdminWorker('adminRecoverPendingStoreSales',{cursor});
   totalRecovered+=(Array.isArray(result.recovered)?result.recovered.length:0);
   if(result.done===true){
    localStorage.removeItem('td_pos_recovery_cursor');
    cursor=null;finished=true;
    break;
   }
   if(result.blocked===true||!result.nextCursor){
    blocked=true;
    if(result.nextCursor)localStorage.setItem('td_pos_recovery_cursor',JSON.stringify(result.nextCursor));
    break;
   }
   cursor=result.nextCursor;
   localStorage.setItem('td_pos_recovery_cursor',JSON.stringify(cursor));
   if(button)button.textContent=posText('recovered')+totalRecovered+' '+posText('invoices')+'...';
  }
  const incomplete=blocked||(!finished&&Boolean(cursor));
  toast(posText('recovered')+totalRecovered+' '+posText('invoices')+(incomplete?posText('remaining'):''),incomplete?'error':'success');
 }catch(error){
  if(cursor)localStorage.setItem('td_pos_recovery_cursor',JSON.stringify(cursor));
  toast(posText('recoverError')+' '+(error.message||'')+' — '+(state.currentLang==='fr'?'Réessayez pour terminer sans déduire le stock une seconde fois.':'أعد المحاولة لاستكمالها دون تكرار خصم المخزون.'),'error');
 }finally{
  if(button){button.disabled=false;button.innerHTML='<i class="fas fa-sync-alt"></i> '+posText('recoverButton');}
 }
}
window.recoverPendingPOSSales=recoverPendingPOSSales;
window.submitPOSSale=submitPOSSale;
function updateAdminHubLanguage() {
    const fr=state.currentLang==='fr';
    const values={title:fr?'Bienvenue dans votre espace de gestion':'مرحباً بك في لوحة التحكم',subtitle:fr?'Choisissez l’espace que vous souhaitez gérer':'اختر المساحة التي تريد إدارتها',site:fr?'Gestion du site':'إدارة الموقع',siteDesc:fr?'Produits, commandes, clients et paramètres de la boutique':'المنتجات والطلبات والزبائن وإعدادات المتجر',pos:fr?'Gestion du magasin':'إدارة المحل',posDesc:fr?'Vente directe, historique des factures et rapports de bénéfices':'البيع المباشر وسجل الفواتير وتقارير الأرباح',language:fr?'العربية':'Français',logout:fr?'Déconnexion':'خروج',returnLabel:fr?'Choisir un espace':'اختيار الإدارة'};
    const set=(id,value)=>{const el=document.getElementById(id);if(el)el.textContent=value;};
    set('admin-hub-title',values.title);set('admin-hub-subtitle',values.subtitle);set('admin-hub-site-title',values.site);set('admin-hub-site-desc',values.siteDesc);set('admin-hub-pos-title',values.pos);set('admin-hub-pos-desc',values.posDesc);set('admin-hub-language',values.language);set('admin-hub-logout',values.logout);set('admin-hub-return-label',values.returnLabel);
    const hub=document.getElementById('admin-area-hub');if(hub)hub.dir=fr?'ltr':'rtl';
}
function showAdminHub(){const hub=document.getElementById('admin-area-hub');const layout=document.querySelector('#screen-admin .admin-layout');if(hub)hub.style.display='flex';if(layout)layout.style.display='none';updateAdminHubLanguage();}
function openAdminArea(area){const hub=document.getElementById('admin-area-hub');const layout=document.querySelector('#screen-admin .admin-layout');if(hub)hub.style.display='none';if(layout)layout.style.display='';adminGo(area==='pos'?'pos':'dashboard');}
window.showAdminHub=showAdminHub;window.openAdminArea=openAdminArea;

function setPOSView(view = 'sale') {
    const saleView = document.getElementById('pos-sale-view');
    const reportsView = document.getElementById('pos-reports-view');
    if (!saleView || !reportsView) return;
    const showReports = view === 'reports';
    saleView.style.display = showReports ? 'none' : 'block';
    reportsView.style.display = showReports ? 'block' : 'none';
    document.querySelectorAll('#sec-pos .pos-view-tab').forEach(button => {
        const active = button.dataset.posView === (showReports ? 'reports' : 'sale');
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    if (showReports) refreshPOSSales();
}
window.setPOSView = setPOSView;

function adminGo(sec, btnElement) {
    const adminLayout = document.querySelector('#screen-admin .admin-layout');
    const targetSection = document.getElementById('sec-' + sec);
    if (!targetSection) return;
    if (adminLayout) adminLayout.classList.toggle('pos-workspace-mode', sec === 'pos');
    document.querySelectorAll('#screen-admin .admin-section').forEach(s => s.style.display = 'none');
    targetSection.style.display = 'block';
    document.querySelectorAll('#screen-admin .admin-nav a').forEach(a => a.classList.remove('active'));
    const activeNav = btnElement || Array.from(document.querySelectorAll('#screen-admin .admin-nav a')).find(a => a.getAttribute('onclick')?.includes("adminGo('dashboard'"));
    if (activeNav) activeNav.classList.add('active');
    const titleKey = sec === 'dashboard' ? 'admin_home' : 'admin_' + sec; document.getElementById('admin-page-title').textContent = sec === 'pos' ? (state.currentLang === 'fr' ? 'Vente' : 'البيع من المحل') : (i18n[state.currentLang][titleKey] || sec);
    if (sec === 'dashboard') renderAdminHome();
    if (sec === 'pos') {
        setPOSView('sale');
        applyPOSTranslations();
        refreshPOSSales({ summaryOnly: true }).catch(error => console.warn('POS daily summary refresh failed:', error));
        renderPOSProducts();
        renderPOSCart();
        // Always refresh the canonical catalog from the original store database
        // when entering POS; POS database intentionally contains no products.
        const posCatalogTarget = document.getElementById('pos-products');
        if (posCatalogTarget) posCatalogTarget.innerHTML = '<p class="pos-empty-products" role="status">' + (state.currentLang === 'fr' ? 'Chargement des produits du magasin...' : 'جارٍ تحميل منتجات المتجر...') + '</p>';
        loadOrdersListener({ forceProducts: true, forceWait: true })
            .then(() => {
                renderPOSProducts();
                renderPOSCart();
            })
            .catch(error => {
                console.error('POS catalog refresh failed:', error);
                if (posCatalogTarget) posCatalogTarget.innerHTML = '<p class="pos-empty-products">' + (state.currentLang === 'fr' ? 'Impossible de charger les produits. Vérifiez la connexion à la base du magasin.' : 'تعذر تحميل المنتجات. تحقق من الاتصال بقاعدة بيانات المتجر.') + '</p>';
            });
    }
    if (sec === 'orders') renderAdminOrdersList();
    if (sec === 'products') renderAdminProducts();
    if (sec === 'out-of-stock') {
        const list = document.getElementById('a-out-of-stock-list');
        const count = document.getElementById('a-out-of-stock-count');
        if (list) list.innerHTML = '<div class="admin-card">' + (state.currentLang === 'fr' ? 'Actualisation du stock...' : 'جارٍ تحديث بيانات المخزون...') + '</div>';
        if (count) count.textContent = '…';

        // Fetch the complete admin catalog directly. Avoid loadOrdersListener's
        // catalog-mode detection and silent cache fallback on this critical page.
        (async () => {
            try {
                const products = await fetchAdminProductsViaWorker();
                state.products = products;
                save(K.products, products);
                lastCatalogMode = 'admin';
                lastProductsFetchAt = Date.now();
                catalogLoading = false;
                renderOutOfStockProducts();
            } catch (error) {
                console.error('Out-of-stock admin catalog request failed:', error);
                if (count) count.textContent = '0';
                if (list) list.innerHTML = '<div class="admin-card">' +
                    (state.currentLang === 'fr'
                        ? 'Impossible de charger le stock administrateur. Vérifiez la connexion et les autorisations, puis réessayez.'
                        : 'تعذر تحميل مخزون الإدارة. تحقق من الاتصال وصلاحيات المدير ثم أعد المحاولة.') +
                    '<br><small>' + esc(error?.message || String(error)) + '</small></div>';
            }
        })();
    }
    if (sec === 'customers') {
        renderAdminCustomers(document.getElementById('admin-customer-search')?.value || '');
        // Always fetch the latest customer list when the admin opens this section.
        // This bypasses the two-minute admin-data cache and updates installed PWAs too.
        loadOrdersListener({ forceAdminData: true, forceWait: true })
            .catch(error => console.warn('Customer list refresh failed:', error.message || error));
    }
    if (sec === 'messages') renderAdminMessages();
    if (sec === 'expenses') renderAdminExpenses();
    if (sec === 'reports') renderAdminReports();
    if (sec === 'requests') renderAdminRequests();
    if (sec === 'debts') renderAdminDebts();
    if (sec === 'settings') renderAdminSettings();
}
window.adminGo = adminGo;

function switchSettingsTab(tab, btn) {
    document.querySelectorAll('.settings-content').forEach(c => c.style.display = 'none'); document.getElementById('set-tab-' + tab).style.display = 'block';
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active')); btn.classList.add('active');
    if (tab === 'coupons') renderCouponsList();
    if (tab === 'noest-prices') renderNoestPricesTab();
    if (tab === 'yalidine-prices') renderYalidinePricesTab();
}
window.switchSettingsTab = switchSettingsTab;

function toggleAdminSettingsPanel(panel) {
    const ids = {
        featured: 'admin-settings-featured-panel',
        categories: 'admin-settings-categories-panel',
        ads: 'admin-settings-ads-panel'
    };
    const targetId = ids[panel];
    if (!targetId) return;
    const target = document.getElementById(targetId);
    if (!target) return;
    const shouldOpen = target.hidden;
    Object.values(ids).forEach(id => {
        const element = document.getElementById(id);
        if (element) element.hidden = true;
    });
    target.hidden = !shouldOpen;
    const labels = {
        featured: ['المنتجات المميزة', 'Produits à la une'],
        categories: ['ترتيب الأصناف', 'Ordre des catégories'],
        ads: ['تفاصيل الإشهار', 'Détails de la publicité']
    };
    Object.entries(labels).forEach(([key, values]) => {
        const button = document.querySelector(`.admin-settings-shortcut[onclick="toggleAdminSettingsPanel('${key}')"]`);
        if (button) button.classList.toggle('active', key === panel && shouldOpen);
        const label = document.getElementById(`admin-settings-${key}-label`);
        if (label) label.textContent = state.currentLang === 'fr' ? values[1] : values[0];
    });
    if (shouldOpen) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
window.toggleAdminSettingsPanel = toggleAdminSettingsPanel;

function renderAdminHome() {
    const cap = state.products.reduce((s, p) => s + Number(p.cost || 0) * Number(p.qty || 0), 0); const sT = state.orders.reduce((s, o) => s + Number(o.itemsTotal || 0), 0) + Number(state.settings.manualSalesAdjustment || 0); const eT = state.expenses.reduce((s, e) => s + Number(e.amount || 0), 0);
    document.getElementById('a-capital-value').textContent = fmtMoney(cap); document.getElementById('a-total-sales').textContent = fmtMoney(sT); document.getElementById('a-total-expenses').textContent = fmtMoney(eT); document.getElementById('a-net-profit').textContent = fmtMoney(sT - cap - eT);
}
window.renderAdminHome = renderAdminHome;

async function adjustSales() {
    const val = prompt("", state.settings.manualSalesAdjustment || 0);
    if (val === null) return;
    const num = Number(val);
    if (!Number.isFinite(num)) return toast(i18n[state.currentLang].save_failed, 'error');
    try {
        await callAdminWorker('adminUpdateSettings', { settings: { manualSalesAdjustment: num } });
        state.settings.manualSalesAdjustment = num; save(K.settings, state.settings);
        renderAdminHome(); toast('✅ ' + i18n[state.currentLang].saved);
    } catch (error) { toast(error.message || i18n[state.currentLang].save_failed, 'error'); }
}
window.adjustSales = adjustSales;


function normalizeOrderStatus(status) {
    const value = String(status || 'new').trim().toLowerCase().replace(/[ -]+/g, '_');
    const aliases = { 'nouveau': 'new', 'nouvelle': 'new', 'new_order': 'new', 'confirmed_order': 'confirmed', 'confirmée': 'confirmed', 'confirmee': 'confirmed', 'en_route': 'on_the_way', 'onway': 'on_the_way', 'en_cours': 'on_the_way', 'en_cours_de_livraison': 'out_for_delivery', 'outfordelivery': 'out_for_delivery', 'livre': 'delivered', 'livrée': 'delivered', 'livree': 'delivered', 'delivered_order': 'delivered', 'annule': 'cancelled', 'annulé': 'cancelled', 'annulee': 'cancelled', 'annulée': 'cancelled' };
    return aliases[value] || value;
}

function filterAdminOrders(status, btn) {
    currentOrderFilter = normalizeOrderStatus(status);
    document.querySelectorAll('#sec-orders .filter-btn').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    renderAdminOrdersList();
}
window.filterAdminOrders = filterAdminOrders;

function renderAdminOrdersList() {
    const c = document.getElementById('a-orders-list'); if (!c) return;
    const f = currentOrderFilter === 'all' ? state.orders : state.orders.filter(o => normalizeOrderStatus(o.status) === currentOrderFilter);
    if (f.length === 0) { c.innerHTML = `<div style="text-align:center;padding:20px;">${i18n[state.currentLang].no_orders}</div>`; return; }
    c.innerHTML = f.map(o => {
        const customer = state.customers.find(cust => cust.phone === o.customerPhone || cust.id === o.customerId);
        const isStar = customer && customer.isVip; const isCrown = customer && customer.isTop; const discountInfo = getOrderDiscountBreakdown(o); let badges = ''; if (isCrown) badges += '<span title="VIP" style="font-size:1.2rem;">👑</span>'; if (isStar) badges += '<span title="Dette" style="font-size:1.2rem;">⭐</span>';
        let borderColor = 'var(--border)'; if (isCrown) borderColor = '#eab308'; else if (isStar) borderColor = '#f59e0b';
        const orderDate = new Date(o.createdAt).toLocaleString(state.currentLang === 'ar' ? 'ar-DZ' : 'fr-FR', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
        
        let deliveryBadge = '';
        if (o.deliveryType === 'stopdesk') {
            deliveryBadge = `<span style="background:#fef3c7; color:#b45309; padding:3px 8px; border-radius:6px; font-size:0.75rem; font-weight:bold; display:inline-block; margin-top:5px; border:1px solid #fcd34d;"><i class="fas fa-building"></i> ${esc(o.courier || 'NOEST').toUpperCase()} (مكتب: ${esc(o.stationName || 'غير محدد')})</span>`;
        } else {
            deliveryBadge = `<span style="background:#dcfce7; color:#15803d; padding:3px 8px; border-radius:6px; font-size:0.75rem; font-weight:bold; display:inline-block; margin-top:5px; border:1px solid #86efac;"><i class="fas fa-home"></i> ${esc(o.courier || 'NOEST').toUpperCase()} (المنزل)</span>`;
        }

        return `<div class="admin-card" style="flex-direction: column; align-items: stretch; gap: 10px; border-right: 5px solid ${borderColor};"><div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:10px;"><div class="admin-card-info"><strong>#${String(o.id).slice(-6)}</strong> - <span style="font-weight:900; font-size:1.05rem; color:var(--text-dark);">${esc(o.customerName)} ${badges}</span><a href="tel:${esc(o.customerPhone)}" style="color:green; margin-right:10px;"><i class="fas fa-phone"></i></a><br><small style="color:var(--primary); font-weight:bold; background:var(--primary-light); padding:2px 6px; border-radius:4px; display:inline-block; margin: 4px 0;"><i class="far fa-clock"></i> ${orderDate}</small><br><small>${esc(o.wilaya)} - ${fmtMoney(o.total)}</small><br>${discountInfo.total > 0 ? `<small style="color:#059669;font-weight:800;">${state.currentLang === 'fr' ? 'Remise' : 'التخفيض'} : − ${fmtMoney(discountInfo.total)}</small><br>` : ''}${deliveryBadge}</div><div class="admin-card-actions"><button class="btn-icon" onclick="viewOrderDetails(${o.id})" style="background:#e0f2fe; color:#0284c7;"><i class="fas fa-eye"></i></button><select onchange="updateOrderStatus(${o.id}, this.value)" style="padding:5px;border-radius:5px;font-weight:bold;"><option value="new" ${normalizeOrderStatus(o.status) === 'new' ? 'selected' : ''}>${i18n[state.currentLang].new}</option><option value="confirmed" ${normalizeOrderStatus(o.status) === 'confirmed' ? 'selected' : ''}>${i18n[state.currentLang].confirmed}</option><option value="on_the_way" ${normalizeOrderStatus(o.status) === 'on_the_way' ? 'selected' : ''}>${i18n[state.currentLang].on_the_way}</option><option value="out_for_delivery" ${normalizeOrderStatus(o.status) === 'out_for_delivery' ? 'selected' : ''}>${i18n[state.currentLang].out_for_delivery}</option><option value="delivered" ${normalizeOrderStatus(o.status) === 'delivered' ? 'selected' : ''}>${i18n[state.currentLang].delivered}</option><option value="cancelled" ${normalizeOrderStatus(o.status) === 'cancelled' ? 'selected' : ''}>${i18n[state.currentLang].cancelled}</option></select><button class="btn-icon" onclick="printOrderInvoice(${o.id})" title="Print"><i class="fas fa-print"></i></button><button class="btn-danger" onclick="deleteOrder(${o.id})" title="Delete"><i class="fas fa-trash"></i></button></div></div><div style="display:flex; gap:5px; background:var(--bg-light); padding:10px; border-radius:8px; border:1px dashed var(--primary);"><input type="text" id="track-input-${o.id}" value="${o.trackingNumber || ''}" placeholder="${i18n[state.currentLang].tracking_code}" style="flex:1; padding:8px; border:1px solid var(--border); border-radius:6px; font-family:monospace; font-weight:bold;"><button onclick="saveTrackingCode(${o.id})" class="btn-primary" style="width:auto; padding:8px 15px; border-radius:6px;"><i class="fas fa-paper-plane"></i> ${i18n[state.currentLang].save}</button></div></div>`;
    }).join('');
}
window.renderAdminOrdersList = renderAdminOrdersList;


async function saveTrackingCode(orderId) {
    const input = document.getElementById('track-input-' + orderId); if (!input) return;
    const trackingNumber = input.value.trim();
    const order = state.orders.find(o => String(o.id) === String(orderId)); if (!order) return;
    try {
        await callAdminWorker('adminUpdateOrderTracking', { id: orderId, trackingNumber });
        order.trackingNumber = trackingNumber; save(K.orders, state.orders);
        invalidateAdminOrdersCache();
        toast('✅ ' + i18n[state.currentLang].tracking_saved_success);
    } catch (error) { toast(error.message || i18n[state.currentLang].save_failed, 'error'); }
}
window.saveTrackingCode = saveTrackingCode;


function getOrderStockDeltas(items) {
    const deltas = new Map();
    for (const item of (Array.isArray(items) ? items : [])) {
        const qty = Math.max(0, Number(item.qty) || 0);
        const id = String(item.id);
        deltas.set(id, (deltas.get(id) || 0) + qty);
        if (item.isPack && Array.isArray(item.packItems)) {
            for (const comp of item.packItems) {
                const compId = String(comp.id);
                deltas.set(compId, (deltas.get(compId) || 0) + (Math.max(0, Number(comp.qty) || 0) * qty));
            }
        }
    }
    return deltas;
}

function addOrderStockDelta(target, item, multiplier) {
    const qty = Math.max(0, Number(item?.qty) || 0);
    const add = (id, amount) => {
        const key = String(id);
        target.set(key, (Number(target.get(key)) || 0) + amount);
    };
    if (!item) return;
    add(item.id, multiplier * qty);
    if (item.isPack && Array.isArray(item.packItems)) {
        for (const comp of item.packItems) add(comp.id, multiplier * (Math.max(0, Number(comp.qty) || 0) * qty));
    }
}

async function updateOrderStatus(id, status) {
    const order = state.orders.find(x => String(x.id) === String(id));
    if (!order) return;

    const previousStatus = normalizeOrderStatus(order.status);
    const nextStatus = normalizeOrderStatus(status);
    if (previousStatus === nextStatus) return;

    try {
        // Stock restoration and the status transition are performed together by the database RPC.
        // Never update product quantities from the browser here: that would restore stock twice.
        const result = await callAdminWorker('updateOrderStatus', { id, status: nextStatus });
        if (!result.order || String(result.order.id) !== String(id) || normalizeOrderStatus(result.order.status) !== nextStatus) {
            throw new Error(state.currentLang === 'fr' ? 'Le statut enregistré n’a pas pu être vérifié.' : 'لم نتمكن من التحقق من حفظ حالة الطلبية.');
        }

        order.status = nextStatus;
        save(K.orders, state.orders);
        invalidateAdminOrdersCache();
        toast('✓ ' + i18n[state.currentLang].updated);
    } catch (error) {
        order.status = previousStatus;
        save(K.orders, state.orders);
        console.error('Order status update failed:', error);
        toast((state.currentLang === 'ar' ? 'تعذر تحديث الطلبية: ' : 'Impossible de mettre à jour : ') + (error.message || ''), 'error');
    }

    if (typeof loadOrdersListener === 'function') {
        try {
            await loadOrdersListener({ forceWait: true, forceOrders: true, forceProducts: nextStatus === 'cancelled' });
        } catch (refreshError) {
            console.error('Order refresh failed:', refreshError);
        }
    }
    renderAdminOrdersList();
    renderAdminHome();
    renderShop();
    updateAdminBadges();
}
window.updateOrderStatus = updateOrderStatus;

async function deleteOrder(id) {
    if (!confirm(i18n[state.currentLang].delete_order_confirm)) return;
    const order = state.orders.find(o => String(o.id) === String(id)); if (!order) return;
    if (normalizeOrderStatus(order.status) === 'delivered') return toast(state.currentLang === 'fr'
        ? 'Une commande livrée ne peut pas être supprimée afin de préserver le stock et l’historique.'
        : 'لا يمكن حذف طلبية تم تسليمها حفاظاً على المخزون وسجل النقاط.', 'error');
    try {
        await callAdminWorker('adminDeleteOrder', { id });
        state.orders = state.orders.filter(o => String(o.id) !== String(id));
        save(K.orders, state.orders);
        invalidateAdminOrdersCache();
        await loadOrdersListener({ forceProducts: true, forceOrders: true, forceWait: true });
        renderAdminOrdersList(); renderAdminHome(); renderShop();
        toast('✅ ' + i18n[state.currentLang].deleted);
    } catch (error) {
        console.error('Delete order failed:', error);
        toast((state.currentLang === 'ar' ? 'تعذر حذف الطلبية: ' : 'Échec de suppression : ') + (error.message || ''), 'error');
    }
}
window.deleteOrder = deleteOrder;


function viewOrderDetails(orderId) {
    const order = state.orders.find(o => o.id === orderId); if (!order) return; const customer = state.customers.find(c => c.phone === order.customerPhone); const isVip = customer && customer.isVip;
    const itemsHtml = order.items.map(i => {
        const variantProduct = state.products.find(product => String(product.id) === String(i.id));
        const productImage = getProductImages(variantProduct)[0];
        const variantImage = productImage ? esc(productImage) : '';
        const imageHtml = variantImage ? `<img class="order-variant-thumb" src="${variantImage}" alt="" loading="lazy">` : '<span class="order-variant-thumb order-variant-placeholder"><i class="fas fa-image"></i></span>';
        const components = i.isPack && Array.isArray(i.packItems) && i.packItems.length ? `<div style="font-size:0.8rem;color:var(--text-mid);margin-top:4px;">${i.packItems.map(comp => `${esc(state.products.find(p => String(p.id) === String(comp.id))?.name || comp.name || 'Produit')} × ${Number(comp.qty)||0}`).join(' · ')}</div>` : '';
        return `<div class="order-variant-row">${imageHtml}<div class="order-variant-info"><strong>${esc(i.name)}</strong><br><small style="color:var(--text-mid);">${i.qty} × ${fmtMoney(i.price)}</small>${components}</div><div style="font-weight:900;">${fmtMoney(i.price * i.qty)}</div></div>`;
    }).join('');
    const paid = getRecordedPaidAmount(order); const debt = isVip ? getOrderRemainingDebt(order) : 0;
    let actionButtons = `<div style="margin-top:20px; border-top:2px dashed var(--border); padding-top:15px;"><h4 style="margin-bottom:10px; color:var(--primary);">Actions</h4><button onclick="makeDeliveryFree(${order.id})" class="btn-secondary" style="margin-bottom:10px; background:#10b981; color:white;"><i class="fas fa-truck"></i> ${i18n[state.currentLang].free_delivery}</button><button onclick="openEditOrder(${order.id})" class="btn-secondary" style="margin-bottom:10px; background:#f59e0b; color:white;"><i class="fas fa-edit"></i> ${i18n[state.currentLang].edit_order}</button>`;
    const discounts = getOrderDiscountBreakdown(order);
    const crownAmount = discounts.crown;
    const promoAmount = discounts.promo;
    const legacyDiscountAmount = discounts.legacy;
    if (isVip) {
        actionButtons += `<div style="background:#f0fdf4; padding:10px; border-radius:8px; border:1px solid #86efac; margin-top:10px;">
            <label style="font-weight:bold; color:#15803d; display:block; margin-bottom:5px;"><i class="fas fa-money-bill-wave"></i> تسجيل دفعة جديدة ⭐</label>
            <div style="display:flex; justify-content:space-between; margin:6px 0;"><span>المدفوع سابقاً:</span><strong>${fmtMoney(paid)}</strong></div>
            <div style="display:flex; justify-content:space-between; margin:6px 0 12px;"><span>الدين المتبقي قبل الدفعة:</span><strong style="color:var(--danger);">${fmtMoney(debt)}</strong></div>
            <div class="form-group"><label>مبلغ الدفعة الحالية (دج)</label><input type="number" min="0" max="${debt}" step="0.01" id="paid-amount-${order.id}" value="0" oninput="calcDebt(${order.id}, ${debt})" style="padding:8px; border-radius:6px; border:1px solid #cbd5e1; width:100%;"></div>
            <div style="display:flex; justify-content:space-between; font-weight:bold; margin-bottom:10px;"><span>المتبقي بعد هذه الدفعة:</span><span id="debt-display-${order.id}" style="color:var(--danger);">${fmtMoney(debt)}</span></div>
            <button type="button" onclick="document.getElementById('paid-amount-${order.id}').value=${debt}; calcDebt(${order.id}, ${debt})" class="btn-secondary" style="width:100%;margin-bottom:8px;">تسديد كامل المتبقي</button>
            <button onclick="saveOrderDebt(${order.id})" class="btn-primary" style="padding:8px; background:#10b981; width:100%;">حفظ الدفعة</button>
            <div id="order-payment-history-${order.id}" style="margin-top:12px;font-size:.9rem;">جاري تحميل سجل الدفعات...</div>
        </div>`;
    }
    actionButtons += `</div>`;
    
    document.getElementById('order-details-body').innerHTML = `<div style="margin-bottom:15px; background:var(--primary-light); padding:15px; border-radius:8px; border:1px solid var(--border);"><p><strong>${i18n[state.currentLang].full_name}:</strong> ${esc(order.customerName)} ${isVip ? '⭐' : ''}</p><p><strong>${i18n[state.currentLang].phone}:</strong> <a href="tel:${esc(order.customerPhone)}" style="color:green; font-weight:bold;">${esc(order.customerPhone)}</a></p><p><strong>${i18n[state.currentLang].address}:</strong> ${esc(order.wilaya)} - ${esc(order.commune)} - ${esc(order.address)}</p><p><strong>${i18n[state.currentLang].delivery_cost}</strong> ${esc(order.courier)} - <span style="color:${order.deliveryType === 'stopdesk' ? '#b45309' : '#15803d'}; font-weight:bold;">${order.deliveryType === 'stopdesk' ? '🏢 مكتب (' + esc(order.stationName || 'غير محدد') + ')' : '🏠 المنزل'}</span></p>${order.promoCode || order.couponCode ? `<p><strong>كود البرومو:</strong> ${esc(order.promoCode || order.couponCode)} — <strong>التخفيض:</strong> ${fmtMoney(promoAmount)}</p>` : ''}${crownAmount > 0 ? `<p style="color:#a16207;font-weight:800"><i class="fas fa-crown"></i> تخفيض التاج / Remise Couronne: ${fmtMoney(crownAmount)}</p>` : ''}${legacyDiscountAmount > 0 ? `<p style="color:#059669;font-weight:800">التخفيض / Remise: ${fmtMoney(legacyDiscountAmount)}</p>` : ''}</div><h4 style="margin-bottom:10px;">${i18n[state.currentLang].products_price}</h4><div style="margin-bottom:20px;">${itemsHtml}</div><div style="display:flex; justify-content:space-between; font-weight:bold; margin-bottom:8px;"><span>${i18n[state.currentLang].products_price}</span><span>${fmtMoney(order.itemsTotal)}</span></div>${promoAmount > 0 ? `<div style="display:flex;justify-content:space-between;font-weight:bold;margin-bottom:8px;color:#059669"><span>تخفيض البرومو</span><span>− ${fmtMoney(promoAmount)}</span></div>` : ''}${crownAmount > 0 ? `<div style="display:flex;justify-content:space-between;font-weight:bold;margin-bottom:8px;color:#a16207"><span><i class="fas fa-crown"></i> تخفيض التاج</span><span>− ${fmtMoney(crownAmount)}</span></div>` : ''}${legacyDiscountAmount > 0 ? `<div style="display:flex;justify-content:space-between;font-weight:bold;margin-bottom:8px;color:#059669"><span>التخفيض / Remise</span><span>− ${fmtMoney(legacyDiscountAmount)}</span></div>` : ''}<div style="display:flex; justify-content:space-between; font-weight:bold; margin-bottom:15px; color:var(--primary);"><span>${i18n[state.currentLang].delivery_cost}</span><span>${fmtMoney(order.deliveryPrice)}</span></div><div style="display:flex; justify-content:space-between; font-weight:900; font-size:1.3rem; border-top:2px solid var(--border); padding-top:15px;"><span>${i18n[state.currentLang].total_price}</span><span>${fmtMoney(order.total)}</span></div>${debt > 0 ? `<div style="display:flex; justify-content:space-between; font-weight:bold; font-size:1.1rem; margin-top:10px; color:var(--danger);"><span>${i18n[state.currentLang].remaining_debt}:</span><span>${fmtMoney(debt)}</span></div>` : ''}${actionButtons}`;
    
    openModal('m-order-details');
    if (isVip) loadOrderPaymentHistory(order.id);
                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    }
window.viewOrderDetails = viewOrderDetails;

async function makeDeliveryFree(orderId) {
    const order = state.orders.find(x => String(x.id) === String(orderId)); if (!order) return;
    try {
        await callAdminWorker('adminSetOrderFreeDelivery', { id: orderId });
        order.deliveryPrice = 0;
        order.total = Math.max(0, Number(order.itemsTotal || 0) - Number(order.discount || 0));
        save(K.orders, state.orders);
        invalidateAdminOrdersCache();
        toast('✅ ' + i18n[state.currentLang].saved);
        viewOrderDetails(orderId); renderAdminOrdersList();
    } catch (error) { toast(error.message || i18n[state.currentLang].save_failed, 'error'); }
}
window.makeDeliveryFree = makeDeliveryFree;


function calcDebt(orderId, currentDebt) {
    const amount = Number(document.getElementById(`paid-amount-${orderId}`)?.value) || 0;
    const remaining = Math.max(0, Number(currentDebt) - amount);
    const display = document.getElementById(`debt-display-${orderId}`);
    if (display) display.textContent = fmtMoney(remaining);
}
window.calcDebt = calcDebt;

async function loadOrderPaymentHistory(orderId) {
    const target = document.getElementById(`order-payment-history-${orderId}`);
    if (!target) return;
    try {
        const result = await callAdminWorker('adminListOrderPayments', { id: orderId });
        const payments = Array.isArray(result.payments) ? result.payments : [];
        target.innerHTML = payments.length
            ? `<strong>سجل الدفعات</strong>` + payments.map(p => `<div style="display:flex;justify-content:space-between;border-top:1px solid var(--border);padding:6px 0;"><span>${p.source === 'legacy_balance' ? 'رصيد مدفوع سابق قبل تفعيل السجل' : new Date(p.created_at).toLocaleString(state.currentLang === 'fr' ? 'fr-FR' : 'ar-DZ')}</span><strong>${fmtMoney(p.amount)}</strong></div>`).join('')
            : '<strong>سجل الدفعات:</strong><div>لا توجد دفعات مسجلة بعد.</div>';
    } catch (error) {
        target.textContent = 'تعذر تحميل سجل الدفعات.';
        console.error('Payment history load failed:', error);
    }
}
window.loadOrderPaymentHistory = loadOrderPaymentHistory;

async function saveOrderDebt(orderId) {
    const order = state.orders.find(x => String(x.id) === String(orderId)); if (!order) return;
    const amount = Number(document.getElementById('paid-amount-' + orderId)?.value);
    const remaining = getOrderRemainingDebt(order);
    if (!Number.isFinite(amount) || amount <= 0 || amount > remaining) return toast('أدخل مبلغ دفعة صحيحاً لا يتجاوز الدين المتبقي.', 'error');
    try {
        const result = await callAdminWorker('adminRecordOrderPayment', { id: orderId, amount });
        order.paidAmount = Number(result.paidAmount);
        save(K.orders, state.orders);
        invalidateAdminOrdersCache();
        toast('✅ تم حفظ الدفعة');
        viewOrderDetails(orderId);
        renderAdminOrdersList();
        renderAdminDebts();
    } catch (error) { toast(error.message || i18n[state.currentLang].save_failed, 'error'); }
}
window.saveOrderDebt = saveOrderDebt;


function openEditOrder(orderId) {
    const o = state.orders.find(x => String(x.id) === String(orderId)); if (!o) return;
    window.editingOrderId = orderId;
    editingOrderOriginal = JSON.parse(JSON.stringify(o));
    window.pendingStockDelta = new Map();
    closeModal('m-order-details'); renderEditOrderBody(o); openModal('m-edit-order');
}
window.openEditOrder = openEditOrder;
function renderEditOrderBody(o) {
    const itemsHtml = (o.items || []).map((i, idx) => `<div style="display:flex;justify-content:space-between;align-items:center;padding:8px;border-bottom:1px solid var(--border);"><div><strong>${esc(i.name)}</strong><br><small>${Number(i.qty)||0} × ${fmtMoney(i.price)}</small></div><button onclick="removeItemFromEditOrder(${idx})" class="btn-danger" style="padding:5px 10px;">✕</button></div>`).join('');
    const availableProducts = state.products.filter(p => (Number(p.qty||0) + Number(window.pendingStockDelta.get(String(p.id))||0)) > 0 && !(o.items||[]).find(i => String(i.id) === String(p.id)));
    const productsOptions = availableProducts.map(p => `<option value="${esc(String(p.id))}">${esc(p.name)} - ${fmtMoney(p.price)} (${Math.max(0,Number(p.qty||0)+Number(window.pendingStockDelta.get(String(p.id))||0))})</option>`).join('');
    document.getElementById('edit-order-body').innerHTML = `<h4 style="margin-bottom:10px;">${i18n[state.currentLang].products_price}</h4><div>${itemsHtml || '<p></p>'}</div><h4 style="margin:15px 0 10px 0;">${i18n[state.currentLang].add_product_to_order}</h4><div style="display:flex;gap:8px;"><select id="edit-add-product" style="flex:1;padding:8px;border-radius:6px;border:1px solid var(--border);"><option value="">...</option>${productsOptions}</select><input type="number" id="edit-add-qty" value="1" min="1" step="1" style="width:70px;padding:8px;border:1px solid var(--border);border-radius:6px;"><button onclick="addProductToOrder()" class="btn-primary" style="width:auto;padding:8px 15px;"><i class="fas fa-plus"></i></button></div><div style="margin-top:20px;text-align:center;"><button onclick="saveChangesOrder()" class="btn-primary" style="padding:12px 30px;">${i18n[state.currentLang].save_changes_order}</button></div>`;
}
function removeItemFromEditOrder(idx) {
    const o = state.orders.find(x => String(x.id) === String(window.editingOrderId)); if (!o || !o.items[idx]) return;
    const item = o.items[idx];
    addOrderStockDelta(window.pendingStockDelta, item, 1);
    o.items.splice(idx,1); recalcEditedOrder(o); renderEditOrderBody(o);
}
window.removeItemFromEditOrder = removeItemFromEditOrder;
function addProductToOrder() {
    const o = state.orders.find(x => String(x.id) === String(window.editingOrderId)); if (!o) return;
    const prodId = document.getElementById('edit-add-product').value; const qty = Number(document.getElementById('edit-add-qty').value);
    if (!prodId || !Number.isInteger(qty) || qty < 1) return toast(i18n[state.currentLang].max_stock, 'error');
    const prod = state.products.find(p => String(p.id) === String(prodId)); if (!prod) return toast(i18n[state.currentLang].no_products, 'error');
    const requirements = new Map([[String(prod.id), qty]]);
    if (prod.isPack && Array.isArray(prod.packItems)) for (const comp of prod.packItems) {
        const key = String(comp.id);
        requirements.set(key, (requirements.get(key) || 0) + (Number(comp.qty) || 0) * qty);
    }
    for (const [productId, requiredQty] of requirements) {
        const stockProduct = state.products.find(p => String(p.id) === productId);
        const available = Number(stockProduct?.qty || 0) + Number(window.pendingStockDelta.get(productId) || 0);
        if (!stockProduct || available < requiredQty) return toast(`${i18n[state.currentLang].max_stock}: ${stockProduct?.name || prod.name}`, 'error');
    }
    for (const [productId, requiredQty] of requirements) window.pendingStockDelta.set(productId, Number(window.pendingStockDelta.get(productId)||0) - requiredQty);
    const existing = o.items.find(i => String(i.id) === String(prod.id));
    if (existing) existing.qty = Number(existing.qty||0) + qty; else o.items.push({id:prod.id,name:prod.name,price:Number(effectiveProductPrice(prod)||0),qty,cost:Number(prod.cost||0),isPack:Boolean(prod.isPack),packItems:Array.isArray(prod.packItems)?JSON.parse(JSON.stringify(prod.packItems)):[]});
    recalcEditedOrder(o); renderEditOrderBody(o);
}
window.addProductToOrder = addProductToOrder;
function recalcEditedOrder(o) {
    o.itemsTotal = (o.items||[]).reduce((sum,i)=>sum + Number(i.price||0)*Number(i.qty||0),0);
    const discount = Math.max(0, Number(o.discount)||0);
    o.total = Math.max(0, o.itemsTotal - discount + Math.max(0,Number(o.deliveryPrice)||0));
}
async function saveChangesOrder() {
    const order = state.orders.find(x => String(x.id) === String(window.editingOrderId));
    if (!order) return toast(i18n[state.currentLang].error_connection, 'error');
    recalcEditedOrder(order);
    try {
        const result = await callAdminWorker('adminEditOrder', { id: order.id, items: order.items });
        if (result.order) {
            const index = state.orders.findIndex(x => String(x.id) === String(order.id));
            if (index >= 0) state.orders[index] = result.order;
        }
        window.pendingStockDelta.clear(); editingOrderOriginal = null;
        save(K.orders, state.orders);
        invalidateAdminOrdersCache();
        closeModal('m-edit-order'); toast('✅ ' + i18n[state.currentLang].saved);
        renderAdminOrdersList(); renderAdminHome(); renderShop();
        await loadOrdersListener({ forceProducts: true, forceOrders: true, forceWait: true });
    } catch (error) {
        console.error('Order edit failed:', error);
        if (editingOrderOriginal) {
            const index = state.orders.findIndex(x => String(x.id) === String(window.editingOrderId));
            if (index >= 0) state.orders[index] = editingOrderOriginal;
        }
        window.pendingStockDelta.clear(); save(K.orders, state.orders);
        toast((state.currentLang === 'ar' ? 'تعذر حفظ التعديلات: ' : 'Échec de sauvegarde : ') + (error.message || ''), 'error');
        renderAdminOrdersList(); renderShop();
    }
}
window.saveChangesOrder = saveChangesOrder;


function printLabels() {
    const newOrders = state.orders.filter(o => o.status === 'new'); if (newOrders.length === 0) return toast(i18n[state.currentLang].no_orders, 'error');
    let labelsHtml = ''; newOrders.forEach(o => { labelsHtml += `<div class="label"><div class="header">Thier Décor - ${esc(o.courier || '')}</div><p><strong>Order:</strong> #${esc(String(o.id).slice(-6))}</p><p><strong>Name:</strong> ${esc(o.customerName)}</p><p><strong>Phone:</strong> ${esc(o.customerPhone)}</p><p><strong>Address:</strong> ${esc(o.wilaya)} - ${esc(o.commune)} - ${esc(o.address)}</p><p><strong>Total:</strong> ${Number(o.total)||0} DA</p></div>`; });
    const htmlContent = `<html><head><title>Labels</title><style>body { font-family: sans-serif; padding: 20px; } .label { border: 2px solid #000; padding: 15px; margin-bottom: 15px; page-break-inside: avoid; } .header { font-weight: bold; font-size: 18px; border-bottom: 1px solid #000; padding-bottom: 10px; margin-bottom: 10px; }</style></head><body>${labelsHtml}</body></html>`;
    const printWindow = window.open('', '_blank'); if (printWindow) { printWindow.document.open(); printWindow.document.write(htmlContent); printWindow.document.close(); setTimeout(() => { printWindow.focus(); printWindow.print(); }, 500); }
}
window.printLabels = printLabels;

function renderAdminCustomers(query = '') {
    const c = document.getElementById('a-customers-list'); if (!c) return;
    let list = state.customers; if (query && query.trim() !== '') { const q = query.trim().toLowerCase(); list = list.filter(cust => (cust.phone && cust.phone.includes(q)) || (cust.name && cust.name.toLowerCase().includes(q))); }
    if (list.length === 0) { c.innerHTML = `<div style="text-align:center;padding:20px;">${query ? i18n[state.currentLang].no_results : i18n[state.currentLang].no_customers}</div>`; return; }
    c.innerHTML = list.map(cust => {
        const isBlocked = cust.isBlocked === true; const textColor = isBlocked ? 'color: #dc2626;' : 'color: inherit;';
        return `<div class="admin-card" style="flex-direction: column; align-items: stretch; gap: 10px; opacity: ${isBlocked ? '0.7' : '1'}; border-right: ${isBlocked ? '4px solid #dc2626' : 'none'};"><div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;"><div><strong style="font-size:1rem; ${textColor}">${cust.isTop ? '👑' : ''} ${esc(cust.name)} ${cust.isVip ? '⭐' : ''} ${isBlocked ? `<span style="font-size:0.75rem; background:#dc2626; color:#fff; padding:2px 6px; border-radius:4px;">${i18n[state.currentLang].blocked_badge}</span>` : ''}</strong><br><a href="tel:${esc(cust.phone)}" style="color:var(--success); font-weight:bold;"><i class="fas fa-phone"></i> ${esc(cust.phone)}</a></div></div><div style="display:flex; gap:8px; flex-wrap:wrap; padding-top:8px; border-top:1px dashed var(--border);"><button onclick="toggleCustomerTop(${cust.id})" style="background:${cust.isTop ? '#eab308' : '#f1f5f9'}; color:${cust.isTop ? '#fff' : '#64748b'}; padding:8px; border-radius:6px; border:none;"><i class="fas fa-crown"></i> ${cust.isTop ? i18n[state.currentLang].crown : i18n[state.currentLang].grant_crown}</button><button onclick="toggleCustomerVip(${cust.id})" style="background:${cust.isVip ? '#f59e0b' : '#f1f5f9'}; color:${cust.isVip ? '#fff' : '#64748b'}; padding:8px; border-radius:6px; border:none;"><i class="fas fa-star"></i> ${cust.isVip ? i18n[state.currentLang].star : i18n[state.currentLang].grant_star}</button><button onclick="toggleCustomerBlock(${cust.id})" style="background:${isBlocked ? '#fef2f2' : '#fee2e2'}; color:${isBlocked ? '#16a34a' : '#dc2626'}; padding:8px; border-radius:6px; border:1px solid ${isBlocked ? '#16a34a' : '#dc2626'};"><i class="fas fa-ban"></i> ${isBlocked ? i18n[state.currentLang].unblock : i18n[state.currentLang].block}</button><button onclick="resetCustomerPassword(${cust.id})" style="background:#e0f2fe;color:#075985;padding:8px;border-radius:6px;border:1px solid #7dd3fc;"><i class="fas fa-key"></i> ${state.currentLang === 'fr' ? 'Réinitialiser le mot de passe' : 'إعادة تعيين كلمة المرور'}</button><button onclick="deleteCustomer(${cust.id})" style="background:#f1f5f9; color:#64748b; padding:8px; border-radius:6px; border:none;"><i class="fas fa-trash"></i></button></div></div>`;
    }).join('');
}
async function resetCustomerPassword(id) {
    const customer = state.customers.find(item => String(item.id) === String(id));
    if (!customer) return toast('حساب الزبون غير موجود.', 'error');
    if (!confirm('هل تحققت من هوية الزبون عبر تواصل موثوق، وليس بمجرد معرفة رقم الهاتف؟')) return;
    if (!confirm('سيتم استبدال كلمة مرور ' + customer.name + ' (' + customer.phone + '). هل تريد المتابعة؟')) return;
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
    const random = new Uint8Array(16);
    crypto.getRandomValues(random);
    const temporaryPassword = Array.from(random, byte => alphabet[byte % alphabet.length]).join('');
    try {
        await callAdminWorker('adminResetCustomerPassword', { id: id, password: temporaryPassword });
        const copiedPassword = window.prompt(state.currentLang === 'fr' ? 'Nouveau mot de passe. Communiquez-le au client en privé :' : 'كلمة المرور الجديدة. أرسلها للزبون بطريقة خاصة:', temporaryPassword);
        if (copiedPassword === null) toast(state.currentLang === 'fr' ? 'Mot de passe modifié. Relancez la réinitialisation si vous avez fermé la fenêtre sans le copier.' : 'تغيرت كلمة المرور، لكن أغلقت نافذة عرضها. أعد التعيين إذا لم تحفظها.', 'error');
        else toast(state.currentLang === 'fr' ? 'Mot de passe réinitialisé.' : 'تمت إعادة تعيين كلمة المرور.');
    } catch (error) {
        toast('فشل إعادة التعيين: ' + (error.message || ''), 'error');
    }
}
window.resetCustomerPassword = resetCustomerPassword;
window.renderAdminCustomers = renderAdminCustomers;
function filterAdminCustomers(query) { renderAdminCustomers(query); }
window.filterAdminCustomers = filterAdminCustomers;

async function toggleCustomerVip(id) {
    const c = state.customers.find(x => String(x.id) === String(id)); if (!c) return;
    const value = !c.isVip;
    try { await callAdminWorker('adminSetCustomerFlags', { id, flags: { isVip: value } }); c.isVip = value; save(K.customers, state.customers); renderAdminCustomers(document.getElementById('admin-customer-search')?.value); toast(value ? '⭐' : '✓'); }
    catch (error) { toast(error.message || i18n[state.currentLang].save_failed, 'error'); }
}
window.toggleCustomerVip = toggleCustomerVip;


async function toggleCustomerTop(id) {
    const c = state.customers.find(x => String(x.id) === String(id)); if (!c) return;
    const value = !c.isTop;
    try { await callAdminWorker('adminSetCustomerFlags', { id, flags: { isTop: value } }); c.isTop = value; save(K.customers, state.customers); renderAdminCustomers(document.getElementById('admin-customer-search')?.value); updateProductRequestButton(); toast(value ? '👑' : '✓'); }
    catch (error) { toast(error.message || i18n[state.currentLang].save_failed, 'error'); }
}
window.toggleCustomerTop = toggleCustomerTop;


async function toggleCustomerBlock(id) {
    const c = state.customers.find(x => String(x.id) === String(id)); if (!c) return;
    const value = !c.isBlocked;
    try {
        await callAdminWorker('adminSetCustomerFlags', { id, flags: { isBlocked: value } });
        c.isBlocked = value; save(K.customers, state.customers);
        if (value && state.session && String(state.session.id) === String(id)) { setTimeout(() => { logoutCustomer(); toast('🚫', 'error'); }, 500); }
        renderAdminCustomers(document.getElementById('admin-customer-search')?.value); toast(value ? '🚫' : '✅');
    } catch (error) { toast('❌ ' + (error.message || i18n[state.currentLang].save_failed), 'error'); }
}
window.toggleCustomerBlock = toggleCustomerBlock;


async function deleteCustomer(id) {
    if (!confirm(i18n[state.currentLang].delete_customer_confirm)) return;
    const customer = state.customers.find(c => String(c.id) === String(id)); if (!customer) return;
    try {
        await callAdminWorker('adminDeleteCustomer', { id });
        state.customers = state.customers.filter(c => String(c.id) !== String(id));
        save(K.customers, state.customers); renderAdminCustomers(); toast('✓ ' + i18n[state.currentLang].deleted);
    } catch (error) {
        console.error('Customer deletion failed:', error);
        toast((state.currentLang === 'fr' ? 'Échec de suppression: ' : 'فشل حذف الزبون: ') + (error.message || ''), 'error');
    }
}
window.deleteCustomer = deleteCustomer;


function effectiveProductPrice(p) {
    if (!p) return 0;
    const promo = Number(p.promoPrice);
    const now = new Date();
    const startOk = !p.promoStart || p.promoStart <= now.toISOString().slice(0,10);
    const endOk = !p.promoEnd || p.promoEnd >= now.toISOString().slice(0,10);
    return promo > 0 && promo < Number(p.price) && startOk && endOk ? promo : Number(p.price) || 0;
}
window.effectiveProductPrice = effectiveProductPrice;
let adminProductListView = 'all';
let adminProductCategoryFilter = null;
window.productEditorReturnContext = null;

function setAdminProductView(view) {
    const cats = document.getElementById('a-products-categories');
    const list = document.getElementById('a-products-list');
    adminProductListView = view === 'categories' ? 'all' : view;
    adminProductCategoryFilter = null;
    if (view === 'categories') { cats.style.display='grid'; list.style.display='none'; renderAdminProductCategories(); }
    else { cats.style.display='none'; list.style.display='grid'; renderAdminProducts(view); }
}
window.setAdminProductView = setAdminProductView;
function renderAdminProductCategories() {
    const box=document.getElementById('a-products-categories'); if(!box) return;
    const groups={}; state.products.forEach(p=>{const name=(p.category||i18n[state.currentLang].all).trim(); groups[name]=(groups[name]||0)+1;});
    const entries=Object.entries(groups); box.innerHTML=entries.length?entries.map(([name,count])=>`<button class="admin-category-tile" onclick="filterAdminProductsByCategory(decodeURIComponent('${encodeURIComponent(name)}'))"><strong>${esc(name)}</strong><span>${count} ${i18n[state.currentLang].category_products_count}</span></button>`).join(''):`<div class="admin-card">${i18n[state.currentLang].no_categories}</div>`;
}
window.renderAdminProductCategories=renderAdminProductCategories;
function filterAdminProductsByCategory(category) {
    adminProductListView = 'all';
    adminProductCategoryFilter = category;
    renderAdminProducts(adminProductListView, adminProductCategoryFilter);
    document.getElementById('a-products-categories').style.display='none';
    document.getElementById('a-products-list').style.display='grid';
}
window.filterAdminProductsByCategory=filterAdminProductsByCategory;
function openPackModal() {
    document.getElementById('pack-name').value=''; document.getElementById('pack-category').value='Packs'; document.getElementById('pack-price').value=''; document.getElementById('pack-qty').value='1'; document.getElementById('pack-desc').value='';
    const box=document.getElementById('pack-products-choices'); box.innerHTML=state.products.filter(p=>!p.isPack).map(p=>`<label class="pack-product-choice"><input type="checkbox" value="${p.id}" class="pack-product-check"><span>${esc(p.name)} — ${fmtMoney(effectiveProductPrice(p))}</span><input aria-label="${i18n[state.currentLang].quantity}" type="number" min="1" value="1" class="pack-product-qty" data-product-id="${p.id}"></label>`).join('') || `<p>${i18n[state.currentLang].no_products}</p>`; openModal('m-pack-form');
}
window.openPackModal=openPackModal;
async function savePack() {
    const name = document.getElementById('pack-name').value.trim();
    const price = Number(document.getElementById('pack-price').value);
    const qty = Math.max(0, Number(document.getElementById('pack-qty').value) || 0);
    const category = document.getElementById('pack-category').value.trim() || 'Packs';
    const packItems = [...document.querySelectorAll('.pack-product-check:checked')].map(ch => ({ id: Number(ch.value), qty: Math.max(1, Number(document.querySelector('.pack-product-qty[data-product-id="' + ch.value + '"]')?.value) || 1) }));
    if (!name || !(price > 0)) return toast(i18n[state.currentLang].save_failed, 'error');
    if (!packItems.length) return toast(i18n[state.currentLang].select_one_product, 'error');
    const description = document.getElementById('pack-desc').value.trim();
    const packCost = packItems.reduce((sum, pi) => {
        const component = state.products.find(cp => String(cp.id) === String(pi.id));
        return sum + (Number(component?.cost) || 0) * pi.qty;
    }, 0);
    const firstComponent = state.products.find(p => String(p.id) === String(packItems[0].id));
    const firstComponentImages = getProductImages(firstComponent).slice(0, 1);
    try {
        const packImageUrls = [];
        for (const image of firstComponentImages) {
            if (/^https:\/\/images\.thierdecor\.com\/(?:products\/images\/)?[a-f0-9]{64}\.jpg$/i.test(String(image))) packImageUrls.push(image);
            else packImageUrls.push(await uploadProductImageToR2(image));
        }
        const newP = { id: Date.now(), name, price, cost: packCost, qty, category, desc: description, image_urls: packImageUrls, isPack: true, packItems, createdAt: new Date().toISOString() };
        await callAdminWorker('adminUpsertProduct', { product: newP });
        state.products.push(newP); save(K.products, state.products);
        closeModal('m-pack-form'); renderAdminProducts(); renderCategories(); renderShop();
        toast('✓ ' + i18n[state.currentLang].pack_saved);
    } catch (error) { toast(i18n[state.currentLang].save_error + (error.message || ''), 'error'); }
}
window.savePack=savePack;

function openPromoModal() { const sel=document.getElementById('promo-product'); sel.innerHTML=state.products.map(p=>`<option value="${p.id}">${esc(p.name)}</option>`).join(''); if(!state.products.length) return toast(i18n[state.currentLang].no_products,'error'); updatePromoOriginalPrice(); const p=state.products.find(x=>x.id===Number(sel.value)); document.getElementById('promo-price').value=p?.promoPrice||''; document.getElementById('promo-start').value=p?.promoStart||''; document.getElementById('promo-end').value=p?.promoEnd||''; openModal('m-promo-form'); }
window.openPromoModal=openPromoModal;
function updatePromoOriginalPrice(){const p=state.products.find(x=>x.id===Number(document.getElementById('promo-product')?.value)); const el=document.getElementById('promo-original-price'); if(el)el.value=p?.price||''; const pr=document.getElementById('promo-price'); if(p&&pr&&!pr.value&&p.promoPrice)pr.value=p.promoPrice;}
window.updatePromoOriginalPrice=updatePromoOriginalPrice;
async function savePromo() {
    const id = Number(document.getElementById('promo-product').value);
    const p = state.products.find(x => x.id === id);
    if (!p) return;
    const promoPrice = Number(document.getElementById('promo-price').value);
    if (!(promoPrice > 0 && promoPrice < Number(p.price))) return toast(i18n[state.currentLang].invalid_promo_price, 'error');
    const updated = { ...p, promoPrice, promoStart: document.getElementById('promo-start').value || null, promoEnd: document.getElementById('promo-end').value || null };
    try {
        await callAdminWorker('adminUpsertProduct', { id, product: updated });
        Object.assign(p, updated); save(K.products, state.products);
        closeModal('m-promo-form'); renderAdminProducts(); renderShop(); renderNewProducts();
        toast('✓ ' + i18n[state.currentLang].promo_saved);
    } catch (error) { toast(i18n[state.currentLang].save_error + (error.message || ''), 'error'); }
}
window.savePromo=savePromo;

async function removePromo() {
    const id = Number(document.getElementById('promo-product').value);
    const p = state.products.find(x => x.id === id);
    if (!p) return;
    const updated = { ...p, promoPrice: null, promoStart: null, promoEnd: null };
    try {
        await callAdminWorker('adminUpsertProduct', { id, product: updated });
        Object.assign(p, updated); save(K.products, state.products);
        closeModal('m-promo-form'); renderAdminProducts(); renderShop(); renderNewProducts();
        toast('✓ ' + i18n[state.currentLang].saved);
    } catch (error) { toast(i18n[state.currentLang].save_error + (error.message || ''), 'error'); }
}
window.removePromo=removePromo;


function renderAdminProducts(view = 'all', categoryFilter = null) {
    const c = document.getElementById('a-products-list'); if (!c) return;
    let products = state.products.slice(); if (view === 'packs') products = products.filter(p => p.isPack); if (categoryFilter !== null) products = products.filter(p => (p.category || i18n[state.currentLang].all) === categoryFilter);
    c.innerHTML = products.map(p => { const activePrice=effectiveProductPrice(p); const promo=activePrice < Number(p.price); return `<div class="admin-card"><div style="display:flex;align-items:center;gap:15px;"><div style="width:58px;height:58px;background:#eff8ff;border-radius:10px;overflow:hidden;flex-shrink:0;">${getProductImages(p)[0] ? `<img src="${esc(getProductImages(p)[0])}" style="width:100%;height:100%;object-fit:cover;">` : '📦'}</div><div><strong>${esc(p.name)} ${p.isPack ? `(${i18n[state.currentLang].pack_badge})` : ''} ${p.isSpecial ? `(${i18n[state.currentLang].special_badge})` : ''} ${promo ? `<span class="promo-pill">${i18n[state.currentLang].promo_badge}</span>` : ''}</strong><br><small>${promo ? `<del>${fmtMoney(p.price)}</del> <b>${fmtMoney(activePrice)}</b>` : fmtMoney(p.price)} · ${i18n[state.currentLang].quantity}: ${p.qty}</small>${p.isPack && Array.isArray(p.packItems) ? `<br><small>${i18n[state.currentLang].pack_items}: ${p.packItems.map(i=>esc(state.products.find(x=>x.id===i.id)?.name||'')).filter(Boolean).join('، ')}</small>` : ''}</div></div><div class="admin-card-actions"><button class="btn-icon" title="${i18n[state.currentLang].create_promo}" onclick="openPromoModalFor(${p.id})"><i class="fas fa-tags"></i></button><button class="btn-icon" title="${i18n[state.currentLang].edit_order}" onclick="openProductModal(${p.id})"><i class="fas fa-edit"></i></button><button class="btn-danger" onclick="deleteProduct(${p.id})"><i class="fas fa-trash"></i></button></div></div>`; }).join('') || `<div class="admin-card">${i18n[state.currentLang].no_products}</div>`;

    renderOutOfStockProducts();
}

function renderOutOfStockProducts() {
    const container = document.getElementById('a-out-of-stock-list');
    const count = document.getElementById('a-out-of-stock-count');
    if (!container) return;
    const products = (Array.isArray(state.products) ? state.products : [])
        .filter(product => { const quantity = Number(product?.qty ?? 0); return Number.isFinite(quantity) && quantity <= 0; })
        .sort((a, b) => Number(a.qty) - Number(b.qty) || String(a.name || '').localeCompare(String(b.name || ''), state.currentLang));
    if (count) count.textContent = String(products.length);
    container.innerHTML = products.map(p => {
        const images = getProductImages(p);
        const qty = Number(p.qty) || 0;
        return `<div class="admin-card">
            <div style="display:flex;align-items:center;gap:15px;min-width:0;">
                <div style="width:58px;height:58px;background:#eff8ff;border-radius:10px;overflow:hidden;flex-shrink:0;">
                    ${images[0] ? `<img src="${esc(images[0])}" alt="" loading="lazy" style="width:100%;height:100%;object-fit:cover;">` : '📦'}
                </div>
                <div style="min-width:0;">
                    <strong>${esc(p.name || '')}</strong><br>
                    <small>${esc(p.category || i18n[state.currentLang].all)} · ${fmtMoney(p.price)}</small><br>
                    <span style="color:#b42318;font-weight:800;">${i18n[state.currentLang].stock_label}: ${qty}</span>
                </div>
            </div>
            <div class="admin-card-actions">
                <button type="button" class="btn-icon" title="${i18n[state.currentLang].edit_order}" aria-label="${i18n[state.currentLang].edit_order}" onclick="openProductModal(${Number(p.id)})"><i class="fas fa-edit"></i></button>
            </div>
        </div>`;
    }).join('') || `<div class="admin-card">${i18n[state.currentLang].out_of_stock_empty}</div>`;
}
window.renderOutOfStockProducts = renderOutOfStockProducts;

async function migrateLegacyImagesBatch() {
    const button = document.getElementById('btn-migrate-r2-images');
    const status = document.getElementById('r2-migration-status');
    if (window.__tdR2MigrationRunning) return;
    if (!confirm(state.currentLang === 'fr'
        ? 'Lancer le transfert d’un lot de 2 produits vers R2 ? Les anciennes images Supabase seront conservées.'
        : 'هل تريد نقل دفعة من منتجين إلى R2؟ ستبقى الصور القديمة في Supabase دون حذف.')) return;
    window.__tdR2MigrationRunning = true;
    if (button) button.disabled = true;
    try {
        const key = 'td_r2_migration_cursor';
        const cursor = sessionStorage.getItem(key) || null;
        const result = await callAdminWorker('adminMigrateLegacyImages', { limit: 2, cursor });
        if (result.nextCursor != null) sessionStorage.setItem(key, String(result.nextCursor));
        if (!result.hasMore) sessionStorage.removeItem(key);
        const summary = state.currentLang === 'fr'
            ? `Lot terminé — analysés: ${result.scanned}, transférés: ${result.migrated}, ignorés: ${result.skipped}, échecs: ${result.failed}.`
            : `انتهت الدفعة — تم فحص: ${result.scanned}، نُقل: ${result.migrated}، تم تجاوز: ${result.skipped}، فشل: ${result.failed}.`;
        const continuation = result.hasMore
            ? (state.currentLang === 'fr' ? ' Cliquez à nouveau pour continuer.' : ' اضغط مرة أخرى لنقل الدفعة التالية.')
            : (state.currentLang === 'fr' ? ' Transfert terminé.' : ' اكتمل فحص المنتجات.');
        const errors = Array.isArray(result.errors) && result.errors.length
            ? '\\n' + result.errors.map(e => `#${e.productId}: ${e.reason}`).join(' | ')
            : '';
        if (status) status.textContent = summary + continuation + errors;
        toast(summary, result.failed ? 'error' : 'success');
    } catch (error) {
        if (status) status.textContent = error.message || String(error);
        toast(error.message || String(error), 'error');
    } finally {
        window.__tdR2MigrationRunning = false;
        if (button) button.disabled = false;
    }
}
window.migrateLegacyImagesBatch = migrateLegacyImagesBatch;

function openPromoModalFor(id){openPromoModal();const s=document.getElementById('promo-product');s.value=String(id);updatePromoOriginalPrice();const p=state.products.find(x=>x.id===id);document.getElementById('promo-price').value=p?.promoPrice||'';document.getElementById('promo-start').value=p?.promoStart||'';document.getElementById('promo-end').value=p?.promoEnd||'';}
window.openPromoModalFor=openPromoModalFor;
window.renderAdminProducts = renderAdminProducts;

function openProductModal(id = null) {
    const cats = document.getElementById('a-products-categories');
    const list = document.getElementById('a-products-list');
    window.productEditorReturnContext = {
        view: adminProductListView,
        category: adminProductCategoryFilter,
        showingCategories: !!cats && cats.style.display !== 'none' && (!list || list.style.display === 'none')
    };
    const p = id ? state.products.find(x => x.id === id) : null;
    document.getElementById('pf-title').textContent = p ? i18n[state.currentLang].edit_order : i18n[state.currentLang].add_product;
    document.getElementById('pf-id').value = id || ''; document.getElementById('pf-name').value = p ? p.name : ''; document.getElementById('pf-price').value = p ? p.price : '';
    document.getElementById('pf-cost').value = p ? p.cost : ''; document.getElementById('pf-qty').value = p ? p.qty : ''; document.getElementById('pf-category').value = p ? p.category : '';
    document.getElementById('pf-desc').value = p ? p.desc : ''; tempUploadedImages = p ? [...getProductImages(p)] : []; if (!p) window.pendingRequestId = null;
    renderImagePreviews(); openModal('m-product-form');
}
window.openProductModal = openProductModal;

// Compress uploaded images in the browser before storing them in database JSON fields.
// This keeps the original aspect ratio and avoids unnecessarily large base64 payloads.
function optimizeImageFile(file, options = {}) {
    const maxDimension = Number(options.maxDimension || 1200);
    const maxBytes = Number(options.maxBytes || 480 * 1024);
    const startQuality = Number(options.quality || 0.82);
    return new Promise((resolve, reject) => {
        if (!file || !file.type || !file.type.startsWith('image/')) return reject(new Error('not_image'));
        if (file.size > 15 * 1024 * 1024) return reject(new Error('file_too_large'));
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('read_failed'));
        reader.onload = () => {
            const image = new Image();
            image.onerror = () => reject(new Error('decode_failed'));
            image.onload = async () => {
                try {
                    const ratio = Math.min(1, maxDimension / Math.max(image.naturalWidth || image.width, image.naturalHeight || image.height));
                    const canvas = document.createElement('canvas');
                    canvas.width = Math.max(1, Math.round((image.naturalWidth || image.width) * ratio));
                    canvas.height = Math.max(1, Math.round((image.naturalHeight || image.height) * ratio));
                    const ctx = canvas.getContext('2d', { alpha: false });
                    if (!ctx) return reject(new Error('canvas_unavailable'));
                    ctx.fillStyle = '#ffffff';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
                    let quality = startQuality;
                    let blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', quality));
                    while (blob && blob.size > maxBytes && quality > 0.55) {
                        quality = Math.max(0.55, quality - 0.07);
                        blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', quality));
                    }
                    if (!blob) return reject(new Error('compress_failed'));
                    const outputReader = new FileReader();
                    outputReader.onerror = () => reject(new Error('encode_failed'));
                    outputReader.onload = () => resolve(String(outputReader.result));
                    outputReader.readAsDataURL(blob);
                } catch (err) { reject(err); }
            };
            image.src = String(reader.result);
        };
        reader.readAsDataURL(file);
    });
}
window.optimizeImageFile = optimizeImageFile;

async function handleImageUpload(event) {
    const files = Array.from(event.target.files || []);
    if (!files.length) return;
    const input = event.target;
    input.disabled = true;
    try {
        for (const file of files) {
            try {
                const optimized = await optimizeImageFile(file, { maxDimension: 1200, maxBytes: 480 * 1024, quality: 0.82 });
                tempUploadedImages.push(optimized);
                renderImagePreviews();
            } catch (err) {
                const message = err.message === 'file_too_large'
                    ? (state.currentLang === 'fr' ? 'Image trop volumineuse (maximum 15 Mo).' : 'الصورة كبيرة جدًا؛ الحد الأقصى 15 ميغابايت.')
                    : (state.currentLang === 'fr' ? 'Impossible de traiter une image sélectionnée.' : 'تعذّر معالجة إحدى الصور المختارة.');
                toast(message, 'error');
            }
        }
    } finally {
        input.disabled = false;
        input.value = '';
    }
}
window.handleImageUpload = handleImageUpload;

function renderImagePreviews() {
    const grid = document.getElementById('pf-preview');
    if (!grid) return;
    const isFrench = state.currentLang === 'fr';
    if (!tempUploadedImages.length) {
        grid.innerHTML = '';
        return;
    }
    grid.innerHTML = tempUploadedImages.map((img, index) => {
        const isMain = index === 0;
        const mainLabel = isFrench ? 'Image principale' : 'الصورة الرئيسية';
        const chooseLabel = isFrench ? 'Définir comme principale' : 'اجعلها الصورة الرئيسية';
        return `<div class="td-image-choice" style="position:relative;display:flex;flex-direction:column;gap:7px;padding:8px;border:1px solid ${isMain ? '#2563eb' : '#dbe3ee'};border-radius:12px;background:${isMain ? '#eff6ff' : '#fff'};min-width:0;">
            <img src="${esc(img)}" alt="${isFrench ? 'Aperçu du produit' : 'معاينة صورة المنتج'}" style="width:100%;height:112px;object-fit:contain;background:#f8fafc;padding:5px;border-radius:8px;">
            ${isMain ? `<span style="display:block;text-align:center;font-size:12px;font-weight:800;color:#1d4ed8;">★ ${mainLabel}</span>` : `<button type="button" onclick="setMainUploadedImage(${index})" style="width:100%;padding:7px 5px;border:1px solid #2563eb;border-radius:8px;background:#fff;color:#1d4ed8;font-size:11px;font-weight:700;cursor:pointer;">☆ ${chooseLabel}</button>`}
            <button type="button" aria-label="${isFrench ? 'Supprimer cette image' : 'حذف الصورة'}" title="${isFrench ? 'Supprimer' : 'حذف'}" onclick="removeUploadedImage(${index})" style="position:absolute;top:4px;right:4px;background:var(--danger);color:#fff;border:0;border-radius:50%;width:25px;height:25px;cursor:pointer;">✕</button>
        </div>`;
    }).join('');
}
function setMainUploadedImage(index) {
    const selectedIndex = Number(index);
    if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= tempUploadedImages.length) return;
    if (selectedIndex === 0) return;
    const selectedImage = tempUploadedImages.splice(selectedIndex, 1)[0];
    tempUploadedImages.unshift(selectedImage);
    renderImagePreviews();
    toast(state.currentLang === 'fr' ? 'Image principale sélectionnée' : 'تم اختيار الصورة الرئيسية');
}
window.setMainUploadedImage = setMainUploadedImage;
function removeUploadedImage(index) {
    tempUploadedImages.splice(Number(index), 1);
    renderImagePreviews();
}
window.removeUploadedImage = removeUploadedImage;

async function saveProduct() {
    const id = document.getElementById('pf-id').value;
    const n = document.getElementById('pf-name').value.trim();
    const price = Number(document.getElementById('pf-price').value);
    const cost = Number(document.getElementById('pf-cost').value) || 0;
    const qty = Number(document.getElementById('pf-qty').value) || 0;
    const cat = document.getElementById('pf-category').value.trim();
    const desc = document.getElementById('pf-desc').value.trim();
    if (!n || !(price > 0) || qty < 0) return toast(i18n[state.currentLang].save_failed, 'error');
    const existingProduct = id ? state.products.find(x => String(x.id) === String(id)) : null;
    try {
        const imageUrls = [];
        for (const image of tempUploadedImages) {
            if (/^https:\/\/images\.thierdecor\.com\/(?:products\/images\/)?[a-f0-9]{64}\.jpg$/i.test(String(image))) imageUrls.push(image);
            else imageUrls.push(await uploadProductImageToR2(image));
        }
        const newP = {
            ...(existingProduct || {}),
            name: n, price, cost, qty, category: cat, desc, image_urls: imageUrls,
            isPack: existingProduct?.isPack || false, packItems: existingProduct?.packItems || [],
            isSpecial: existingProduct?.isSpecial || false, promoPrice: existingProduct?.promoPrice || null,
            promoStart: existingProduct?.promoStart || null, promoEnd: existingProduct?.promoEnd || null
        };
        delete newP.images;
    if (id) newP.id = Number(id);
    else { newP.id = Date.now(); newP.createdAt = new Date().toISOString(); }
        await callAdminWorker('adminUpsertProduct', { ...(id ? { id: Number(id) } : {}), product: newP });
        if (id) {
            const idx = state.products.findIndex(x => String(x.id) === String(id));
            if (idx >= 0) state.products[idx] = { ...state.products[idx], ...newP };
        } else state.products.push(newP);
        save(K.products, state.products);
        if (window.pendingRequestId) {
            const req = state.requests.find(r => String(r.id) === String(window.pendingRequestId));
            if (req) {
                await callAdminWorker('adminSetRequestStatus', { id: req.id, status: 'fulfilled' });
                req.status = 'fulfilled'; save(K.requests, state.requests);
                await notifyCustomerProductAvailable(req);
            }
            window.pendingRequestId = null; renderAdminRequests(); toast('🎉');
        } else toast('✅ ' + i18n[state.currentLang].saved);
        const returnContext = window.productEditorReturnContext || { view: 'all', category: null, showingCategories: false };
        closeModal('m-product-form');
        renderCategories();
        renderAdminProducts(returnContext.view || 'all', returnContext.category ?? null);
        const categoryBox = document.getElementById('a-products-categories');
        const productList = document.getElementById('a-products-list');
        if (categoryBox && productList) {
            categoryBox.style.display = returnContext.showingCategories ? 'grid' : 'none';
            productList.style.display = returnContext.showingCategories ? 'none' : 'grid';
            if (returnContext.showingCategories) renderAdminProductCategories();
        }
        window.productEditorReturnContext = null;
        renderShop(); renderNewProducts();
    } catch (error) {
        console.error('saveProduct failed:', error);
        toast((state.currentLang === 'fr' ? 'Échec de sauvegarde: ' : 'فشل حفظ المنتج: ') + (error.message || String(error)), 'error');
    }
}
window.saveProduct = saveProduct;


async function deleteProduct(id) {
    if (!confirm(i18n[state.currentLang].delete_product_confirm)) return;
    try {
        await callAdminWorker('adminDeleteProduct', { id });
        state.products = state.products.filter(p => String(p.id) !== String(id));
        save(K.products, state.products); renderCategories(); renderAdminProducts(); renderShop();
    } catch (error) { toast(i18n[state.currentLang].save_error + (error.message || ''), 'error'); }
}
window.deleteProduct = deleteProduct;


function renderAdminMessages() {
    const c = document.getElementById('a-messages-list'); if (!c) return;
    if (state.messages.length === 0) { c.innerHTML = `<div style="text-align:center;padding:20px;">${i18n[state.currentLang].no_messages}</div>`; return; }
    c.innerHTML = state.messages.map(m => `<div class="admin-card" style="flex-direction: column; align-items: stretch; gap: 10px; border-right: 4px solid ${m.reply ? 'var(--success)' : 'var(--primary)'};"><div style="display:flex; justify-content:space-between; border-bottom:1px solid var(--border); padding-bottom:8px;"><div><strong>${esc(m.name)}</strong> ${m.phone !== 'غير متوفر' ? `<a href="tel:${esc(m.phone)}" style="color:green;">(${esc(m.phone)})</a>` : ''}</div><small>${new Date(m.date).toLocaleString()}</small></div><div style="background:var(--bg-light); padding:10px; border-radius:8px;">${esc(m.text)}</div><div style="background: #f0fdf4; padding:10px; border-radius:8px; margin-top:5px;">${m.reply ? `<p style="font-size:0.9rem; margin-bottom:5px;"><strong>${i18n[state.currentLang].previous_reply}:</strong> ${esc(m.reply)}</p>` : ''}<textarea id="reply-${m.id}" placeholder="${i18n[state.currentLang].reply_placeholder}" style="width:100%; padding:8px; border-radius:6px; border:1px solid #cbd5e1; margin-bottom:5px;"></textarea><div style="display:flex; justify-content:space-between;"><button class="btn-primary" style="padding:6px 12px;" onclick="replyToMessage(${m.id})">${i18n[state.currentLang].send_reply}</button><button class="btn-danger" onclick="deleteMessage(${m.id})" style="padding:6px 12px;">${i18n[state.currentLang].delete}</button></div></div></div>`).join('');
}
window.renderAdminMessages = renderAdminMessages;

async function replyToMessage(msgId) {
    const input = document.getElementById('reply-' + msgId);
    const reply = input?.value.trim() || '';
    if (!reply) return toast(i18n[state.currentLang].write_reply_first, 'error');
    const msg = state.messages.find(m => String(m.id) === String(msgId));
    if (!msg) return;
    try {
        await callAdminWorker('adminReplyMessage', { id: msgId, reply });
        msg.reply = reply; msg.repliedAt = new Date().toISOString();
        save(K.messages, state.messages); renderAdminMessages();
        toast('✅ ' + i18n[state.currentLang].reply_sent_success);
    } catch (error) { toast(error.message || i18n[state.currentLang].save_failed, 'error'); }
}
window.replyToMessage = replyToMessage;


async function deleteMessage(id) {
    if (!confirm(i18n[state.currentLang].delete_message_confirm)) return;
    const message = state.messages.find(m => String(m.id) === String(id)); if (!message) return;
    try {
        await callAdminWorker('adminDeleteMessage', { id });
        state.messages = state.messages.filter(m => String(m.id) !== String(id));
        save(K.messages, state.messages); renderAdminMessages(); toast('✓ ' + i18n[state.currentLang].deleted);
    } catch (error) {
        console.error('Message deletion failed:', error);
        toast((state.currentLang === 'fr' ? 'Échec de suppression: ' : 'فشل حذف الرسالة: ') + (error.message || ''), 'error');
    }
}
window.deleteMessage = deleteMessage;


function renderAdminExpenses() {
    const c = document.getElementById('a-expenses-list'); if (!c) return;
    c.innerHTML = state.expenses.map(e => `<div class="admin-card"><div><strong>${esc(e.title)}</strong><br><small>${e.date}</small></div><div class="admin-card-actions"><span>${fmtMoney(e.amount)}</span><button class="btn-danger" onclick="deleteExpense(${e.id})">${i18n[state.currentLang].delete}</button></div></div>`).join('');
}
window.renderAdminExpenses = renderAdminExpenses;

function openExpenseModal() { document.getElementById('ef-title').value = ''; document.getElementById('ef-amount').value = ''; document.getElementById('ef-date').value = new Date().toISOString().slice(0, 10); openModal('m-expense-form'); }
window.openExpenseModal = openExpenseModal;

async function saveExpense() {
    const title = document.getElementById('ef-title').value.trim();
    const amount = Number(document.getElementById('ef-amount').value);
    const date = document.getElementById('ef-date').value;
    if (!title || !Number.isFinite(amount) || amount <= 0) return toast(i18n[state.currentLang].save_failed, 'error');
    const expense = { id: Date.now(), title, amount, date };
    try {
        await callAdminWorker('adminCreateExpense', { expense });
        state.expenses.push(expense); save(K.expenses, state.expenses);
        closeModal('m-expense-form'); renderAdminExpenses(); renderAdminHome();
        toast('✅ ' + i18n[state.currentLang].saved);
    } catch (error) { toast(error.message || i18n[state.currentLang].save_failed, 'error'); }
}
window.saveExpense = saveExpense;


async function deleteExpense(id) {
    if (!confirm(i18n[state.currentLang].delete_expense_confirm)) return;
    try {
        await callAdminWorker('adminDeleteExpense', { id });
        state.expenses = state.expenses.filter(e => String(e.id) !== String(id));
        save(K.expenses, state.expenses); renderAdminExpenses(); renderAdminHome();
    } catch (error) { toast(error.message || i18n[state.currentLang].save_failed, 'error'); }
}
window.deleteExpense = deleteExpense;


function renderAdminReports() {
    const now = new Date(); const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(); const startOfWeek = now.getTime() - (7 * 24 * 60 * 60 * 1000);
    let daily = { sales: 0, profit: 0 }, weekly = { sales: 0, profit: 0 };
    state.orders.filter(o => o.status !== 'cancelled').forEach(o => {
        const orderTime = new Date(o.createdAt).getTime(); let orderProfit = 0;
        (o.items || []).forEach(i => { orderProfit += (Number(i.price) - Number(i.cost || 0)) * Number(i.qty || 0); });
        const totalNum = Number(o.total) || 0;
        if (orderTime >= startOfDay) { daily.sales += totalNum; daily.profit += orderProfit; }
        if (orderTime >= startOfWeek) { weekly.sales += totalNum; weekly.profit += orderProfit; }
    });
    document.getElementById('rep-day-sales').textContent = fmtMoney(daily.sales); document.getElementById('rep-day-profit').textContent = `${i18n[state.currentLang].profit}: ${fmtMoney(daily.profit)}`;
    document.getElementById('rep-week-sales').textContent = fmtMoney(weekly.sales); document.getElementById('rep-week-profit').textContent = `${i18n[state.currentLang].profit}: ${fmtMoney(weekly.profit)}`;
}
window.renderAdminReports = renderAdminReports;

function renderAdminDebts() {
    const c = document.getElementById('a-debts-list'); if (!c) return;
    const debtOrders = state.orders.filter(o => { const customer = state.customers.find(cust => cust.phone === o.customerPhone || cust.id === o.customerId); return getOrderRemainingDebt(o) > 0 && o.status !== 'cancelled' && customer && customer.isVip; });
    if (debtOrders.length === 0) { c.innerHTML = `<div style="text-align:center;padding:20px;">${i18n[state.currentLang].no_debts}</div>`; return; }
    let debtsByCustomer = {};
    debtOrders.forEach(o => { if (!debtsByCustomer[o.customerPhone]) debtsByCustomer[o.customerPhone] = { name: o.customerName, phone: o.customerPhone, total: 0, count: 0 }; debtsByCustomer[o.customerPhone].total += getOrderRemainingDebt(o); debtsByCustomer[o.customerPhone].count++; });
    c.innerHTML = Object.values(debtsByCustomer).map(cust => `<div class="admin-card" style="border-right: 5px solid var(--danger);"><div><strong>⭐ ${esc(cust.name)}</strong><br><a href="tel:${cust.phone}">${cust.phone}</a><br><small>${cust.count} ${i18n[state.currentLang].my_orders}</small></div><div style="color:var(--danger); font-size:1.2rem; font-weight:900;">${fmtMoney(cust.total)}</div></div>`).join('');
}
window.renderAdminDebts = renderAdminDebts;

function renderAdminSettings() {
    document.getElementById('set-shop').value = state.settings.shopName || ''; document.getElementById('set-phone').value = state.settings.shopPhone || ''; const addressInput = document.getElementById('set-address'); if (addressInput) addressInput.value = state.settings.shopAddress || '';
    document.getElementById('set-promo-text').value = state.settings.promoText || ''; document.getElementById('set-promo-active').checked = !!state.settings.promoActive;
    document.getElementById('set-ad-active').checked = !!state.settings.adActive; document.getElementById('set-ad-text').value = state.settings.adText || '';
    document.getElementById('set-ad-endtime').value = state.settings.adEndTime || ''; tempAdImages = state.settings.adImages || []; renderAdPreviews();
}
window.renderAdminSettings = renderAdminSettings;
document.addEventListener('input', event => { if (event.target && event.target.id === 'set-ad-text') renderAdPreviews(); });

async function saveSettingsToCloud() {
    state.settings.shopName = document.getElementById('set-shop').value.trim() || 'Thier Décor';
    state.settings.shopPhone = document.getElementById('set-phone').value.trim();
    const addressInput = document.getElementById('set-address');
    if (addressInput) state.settings.shopAddress = addressInput.value.trim();
    state.settings.promoText = document.getElementById('set-promo-text').value;
    state.settings.promoActive = document.getElementById('set-promo-active').checked;
    state.settings.adActive = document.getElementById('set-ad-active').checked;
    state.settings.adText = document.getElementById('set-ad-text').value.trim();
    state.settings.adEndTime = document.getElementById('set-ad-endtime').value;
    state.settings.adImages = [...tempAdImages];
    try {
        await callAdminWorker('adminUpdateSettings', { settings: {
            shopName: state.settings.shopName, shopPhone: state.settings.shopPhone, shopAddress: state.settings.shopAddress || '',
            promoText: state.settings.promoText, promoActive: state.settings.promoActive, adActive: state.settings.adActive,
            adText: state.settings.adText, adEndTime: state.settings.adEndTime, adImages: state.settings.adImages
        }});
        // Read back directly through the existing no-store POST action. This
        // verifies the database value without depending on the public CDN cache
        // or requiring a Worker deployment just for a confirmation response.
        const persisted = await callAdminWorker('publicSettings');
        if (typeof persisted?.settings?.adActive !== 'boolean' || persisted.settings.adActive !== state.settings.adActive) {
            throw new Error(state.currentLang === 'fr'
                ? "Le serveur n'a pas confirmé l'état d'activation des annonces image. Vérifiez puis réessayez."
                : 'لم يؤكد الخادم حالة تفعيل إشهار الصور. لم نعتبر الحفظ ناجحًا؛ تحقق من التفعيل ثم أعد المحاولة.');
        }
        save(K.settings, state.settings); updateStoreBranding(); renderPromoBanner(); renderSliderAd();
        if (state.settings.adImages.length > 0 && !state.settings.adActive) {
            toast(state.currentLang === 'fr'
                ? "Paramètres et images enregistrés, mais la publicité image reste désactivée. Activez « Activer la publicité image » pour l'afficher aux visiteurs."
                : 'تم حفظ الصور والإعدادات، لكن إشهار الصور ما زال متوقفًا ولن يظهر للزوار. فعّل خيار «تفعيل إشهار الصور» لإظهاره.');
            return;
        }
        toast('✅ ' + i18n[state.currentLang].saved); setTimeout(() => adminGo('dashboard'), 1000);
    } catch (error) { console.error('Settings save failed:', error); toast('❌ ' + (error.message || ''), 'error'); }
}
window.saveSettingsToCloud = saveSettingsToCloud;


function renderYalidinePricesTab() {
    const tbody = document.getElementById('yalidine-prices-body'); if (!tbody) return;
    const currentPrices = state.settings.customPrices || {};
    tbody.innerHTML = ALGERIA_WILAYAS.map(w => {
        const home = currentPrices[w.code]?.yalidine?.home ?? ''; const desk = currentPrices[w.code]?.yalidine?.desk ?? '';
        return `<tr style="border-bottom:1px solid var(--border);"><td style="padding:8px;font-weight:bold;font-size:.85rem">${esc(w.name)}</td><td style="padding:8px;text-align:center"><input type="number" min="0" data-wilaya="${w.code}" data-type="home" value="${home}" placeholder="${w.yalidineHome}" style="width:90px;padding:6px;border:1px solid var(--border);border-radius:6px;text-align:center"></td><td style="padding:8px;text-align:center"><input type="number" min="0" data-wilaya="${w.code}" data-type="desk" value="${desk}" placeholder="${w.yalidineDesk}" style="width:90px;padding:6px;border:1px solid var(--border);border-radius:6px;text-align:center"></td></tr>`;
    }).join('');
}
window.renderYalidinePricesTab = renderYalidinePricesTab;
async function saveYalidinePrices() {
    const inputs = document.querySelectorAll('#yalidine-prices-body input');
    const newPrices = JSON.parse(JSON.stringify(state.settings.customPrices || {}));
    inputs.forEach(input => {
        const wilaya = input.dataset.wilaya, type = input.dataset.type, val = input.value.trim();
        if (!newPrices[wilaya]) newPrices[wilaya] = {};
        if (!newPrices[wilaya].yalidine) newPrices[wilaya].yalidine = {};
        if (val !== '') newPrices[wilaya].yalidine[type] = Number(val); else delete newPrices[wilaya].yalidine[type];
        if (!Object.keys(newPrices[wilaya].yalidine).length) delete newPrices[wilaya].yalidine;
        if (!Object.keys(newPrices[wilaya]).length) delete newPrices[wilaya];
    });
    try {
        await callAdminWorker('adminUpdateSettings', { settings: { customPrices: newPrices } });
        state.settings.customPrices = newPrices; save(K.settings, state.settings);
        toast('✅ ' + i18n[state.currentLang].saved);
    } catch (error) { toast('❌ ' + (error.message || i18n[state.currentLang].save_failed), 'error'); }
}
window.saveYalidinePrices = saveYalidinePrices;


function renderNoestPricesTab() {
    const tbody = document.getElementById('noest-prices-body'); if (!tbody) return;
    const currentPrices = state.settings.customPrices || {};
    tbody.innerHTML = ALGERIA_WILAYAS.map(w => {
        const home = currentPrices[w.code]?.noest?.home ?? ''; const desk = currentPrices[w.code]?.noest?.desk ?? '';
        return `<tr style="border-bottom:1px solid var(--border);"><td style="padding:8px; font-weight:bold; font-size:0.85rem;">${esc(w.name)}</td><td style="padding:8px; text-align:center;"><input type="number" data-wilaya="${w.code}" data-type="home" value="${home}" placeholder="${w.noestHome}" style="width:90px; padding:6px; border:1px solid var(--border); border-radius:6px; text-align:center;"></td><td style="padding:8px; text-align:center;"><input type="number" data-wilaya="${w.code}" data-type="desk" value="${desk}" placeholder="${w.noestDesk}" style="width:90px; padding:6px; border:1px solid var(--border); border-radius:6px; text-align:center;"></td></tr>`;
    }).join('');
}
window.renderNoestPricesTab = renderNoestPricesTab;

async function saveNoestPrices() {
    const inputs = document.querySelectorAll('#noest-prices-body input');
    const newPrices = JSON.parse(JSON.stringify(state.settings.customPrices || {}));
    inputs.forEach(input => {
        const wilaya = input.dataset.wilaya, type = input.dataset.type, val = input.value.trim();
        if (!newPrices[wilaya]) newPrices[wilaya] = {};
        if (!newPrices[wilaya].noest) newPrices[wilaya].noest = {};
        if (val !== '') newPrices[wilaya].noest[type] = Number(val); else delete newPrices[wilaya].noest[type];
        if (!Object.keys(newPrices[wilaya].noest).length) delete newPrices[wilaya].noest;
        if (!Object.keys(newPrices[wilaya]).length) delete newPrices[wilaya];
    });
    try {
        await callAdminWorker('adminUpdateSettings', { settings: { customPrices: newPrices } });
        state.settings.customPrices = newPrices; save(K.settings, state.settings);
        toast('✅ ' + i18n[state.currentLang].saved);
    } catch (error) { toast('❌ ' + (error.message || i18n[state.currentLang].save_failed), 'error'); }
}
window.saveNoestPrices = saveNoestPrices;


async function handleAdImageUpload(event) {
    const files = Array.from(event.target.files || []);
    if (!files.length) return;
    const input = event.target;
    input.disabled = true;
    try {
        for (const file of files) {
            try {
                const optimized = await optimizeImageFile(file, { maxDimension: 1400, maxBytes: 600 * 1024, quality: 0.80 });
                tempAdImages.push(optimized);
                renderAdPreviews();
            } catch (_) {
                toast(state.currentLang === 'fr' ? 'Impossible de traiter une image sélectionnée.' : 'تعذّر معالجة إحدى الصور المختارة.', 'error');
            }
        }
    } finally {
        input.disabled = false;
        input.value = '';
    }
}
window.handleAdImageUpload = handleAdImageUpload;

function renderAdPreviews() {
    const grid = document.getElementById('set-ad-preview');
    if (grid) grid.innerHTML = tempAdImages.map((img, index) => `<div class="ad-thumb"><img src="${img}" alt="Ad image ${index + 1}"><button type="button" aria-label="Remove image" onclick="removeAdImage(${index})">×</button></div>`).join('');
    const live = document.getElementById('ad-live-preview');
    if (live) {
        const text = (document.getElementById('set-ad-text')?.value || '').trim();
        live.innerHTML = tempAdImages.length ? `<div class="ad-live-image"><img src="${tempAdImages[0]}" alt="Ad preview"><div class="ad-live-overlay"><strong>${esc(text || (state.currentLang === 'ar' ? 'عنوان الإشهار يظهر هنا' : 'Votre annonce apparaît ici'))}</strong><small>${tempAdImages.length > 1 ? (state.currentLang === 'ar' ? `+ ${tempAdImages.length - 1} صور أخرى` : `+ ${tempAdImages.length - 1} autre(s) image(s)`) : (state.currentLang === 'ar' ? 'معاينة الإشهار' : 'Aperçu de la publicité')}</small></div></div>` : `<div class="ad-empty-preview"><i class="fas fa-images"></i><span>${state.currentLang === 'ar' ? 'أضف صورًا لمعاينة الإشهار' : 'Ajoutez des images pour prévisualiser'}</span></div>`;
    }
}
function removeAdImage(index) { tempAdImages.splice(index, 1); renderAdPreviews(); }
window.removeAdImage = removeAdImage;

function renderSliderAd() {
    const container = document.getElementById('slider-ad-container'); const imagesBox = document.getElementById('slider-ad-images'); const textEl = document.getElementById('slider-ad-text'); const timerEl = document.getElementById('slider-ad-timer');
    if (adSliderInterval) clearInterval(adSliderInterval);
    if (window.adTimerInterval) { clearInterval(window.adTimerInterval); window.adTimerInterval = null; }
    if (!container || !imagesBox || !textEl || !timerEl) return;
    if (!state.settings.adActive || !state.settings.adImages || state.settings.adImages.length === 0) { container.style.display = 'none'; return; }
    if (state.settings.adEndTime) { if (Date.now() >= new Date(state.settings.adEndTime).getTime()) { container.style.display = 'none'; return; } }
    container.style.display = 'block'; textEl.textContent = state.settings.adText || ''; imagesBox.innerHTML = state.settings.adImages.map((img, i) => `<img src="${esc(img)}" alt="" class="ad-slide ${i === 0 ? 'active' : ''}">`).join('');
    currentAdIndex = 0; const slides = imagesBox.querySelectorAll('.ad-slide');
    if (slides.length > 1) { adSliderInterval = setInterval(() => { slides[currentAdIndex].classList.remove('active'); currentAdIndex = (currentAdIndex + 1) % slides.length; slides[currentAdIndex].classList.add('active'); }, 3000); }
    if (state.settings.adEndTime) { const updateTimer = () => { const diff = new Date(state.settings.adEndTime).getTime() - Date.now(); if (diff <= 0) { timerEl.textContent = i18n[state.currentLang].ends_soon; clearInterval(adSliderInterval); return; } timerEl.innerHTML = `<i class="fas fa-clock"></i> ${i18n[state.currentLang].ends_soon} ${Math.floor(diff/(1000*60*60))}`; }; updateTimer(); window.adTimerInterval = setInterval(updateTimer, 60000); }
}
window.renderSliderAd = renderSliderAd;

let editingCouponIndex = -1;
async function saveCouponsToSettings() {
    try {
        await callAdminWorker('adminUpdateSettings', { settings: { coupons: state.settings.coupons || [] } });
        save(K.settings, state.settings);
        return { error: null };
    } catch (error) { return { error }; }
}
async function addCoupon() {
    const code = document.getElementById('new-coupon-code').value.trim().toUpperCase();
    const phone = document.getElementById('new-coupon-phone').value.trim();
    const disc = Number(document.getElementById('new-coupon-discount').value);
    const maxUses = Number.parseInt(document.getElementById('new-coupon-max-uses').value, 10);
    const expiry = document.getElementById('new-coupon-expiry').value;
    if (!code || !phone || !normalizePromoPhone(phone) || !(disc > 0 && disc <= 100) || !(maxUses >= 1)) return toast('أكمل الكود والهاتف والنسبة وعدد الطلبيات بشكل صحيح', 'error');
    if (!Array.isArray(state.settings.coupons)) state.settings.coupons = [];
    const duplicate = state.settings.coupons.some((x, i) => x.code === code && i !== editingCouponIndex);
    if (duplicate) return toast('هذا الكود موجود مسبقًا', 'error');
    const existing = editingCouponIndex >= 0 ? state.settings.coupons[editingCouponIndex] : null;
    const cp = { code, phone, discount: disc, maxUses, expiresAt: expiry ? new Date(expiry + 'T23:59:59').toISOString() : null, active: existing ? existing.active !== false : true, createdAt: existing?.createdAt || new Date().toISOString() };
    if (existing) state.settings.coupons[editingCouponIndex] = cp; else state.settings.coupons.push(cp);
    const { error } = await saveCouponsToSettings();
    if (error) { if (existing) state.settings.coupons[editingCouponIndex] = existing; else state.settings.coupons.pop(); return toast(state.currentLang === 'fr' ? 'Impossible d’enregistrer le coupon sur le serveur.' : 'تعذر حفظ الكوبون عبر الخادم.', 'error'); }
    editingCouponIndex = -1; document.getElementById('coupon-save-btn').textContent = 'إضافة / حفظ البرومو';
    ['new-coupon-code','new-coupon-phone','new-coupon-expiry'].forEach(id => document.getElementById(id).value = '');
    document.getElementById('new-coupon-discount').value = '10'; document.getElementById('new-coupon-max-uses').value = '5';
    await renderCouponsList(); toast('✓ تم حفظ البرومو');
}
window.addCoupon = addCoupon;
async function renderCouponsList() {
    const container = document.getElementById('coupons-list'); if (!container) return;
    let usage = {};
    try {
        const result = await callAdminWorker('adminCouponUsage');
        if (result.usage && typeof result.usage === 'object') usage = result.usage;
    } catch (error) { console.warn('Coupon usage stats unavailable:', error.message || error); }
    container.innerHTML = (state.settings.coupons || []).map((cp, i) => {
        const used = Number(usage[String(cp.code).toUpperCase()] || 0), max = Math.max(1, Number(cp.maxUses || 1)), remaining = Math.max(0, max - used);
        const expired = cp.expiresAt && new Date(cp.expiresAt).getTime() < Date.now();
        const active = cp.active !== false && !expired && remaining > 0;
        return `<div style="display:block;background:var(--bg-light);padding:12px;border-radius:8px;margin-bottom:8px;border:1px solid var(--border);"><div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap"><strong>${esc(cp.code)} — ${Number(cp.discount)}%</strong><span style="font-weight:bold;color:${active?'#059669':'#dc2626'}">${active?'نشط':'متوقف / منتهي'}</span></div><div style="font-size:.88rem;margin:6px 0;line-height:1.8">الهاتف: <b>${esc(cp.phone || '—')}</b><br>الطلبيات: ${used} / ${max} — المتبقي: ${remaining}<br>الانتهاء: ${cp.expiresAt ? new Date(cp.expiresAt).toLocaleDateString() : 'بدون تاريخ'}</div><div style="display:flex;gap:6px;flex-wrap:wrap"><button class="btn-secondary" onclick="editCoupon(${i})" style="padding:5px 9px">تعديل / تجديد</button><button class="btn-secondary" onclick="toggleCoupon(${i})" style="padding:5px 9px">${cp.active === false ? 'تفعيل' : 'إيقاف'}</button><button class="btn-danger" onclick="removeCoupon(${i})" style="padding:5px 9px">${i18n[state.currentLang].delete}</button></div></div>`;
    }).join('') || '<p style="padding:10px">لا توجد أكواد برومو بعد.</p>';
}
window.renderCouponsList = renderCouponsList;

function editCoupon(index) {
    const cp = state.settings.coupons[index]; if (!cp) return;
    editingCouponIndex = index;
    document.getElementById('new-coupon-code').value = cp.code || '';
    document.getElementById('new-coupon-phone').value = cp.phone || '';
    document.getElementById('new-coupon-discount').value = cp.discount || 10;
    document.getElementById('new-coupon-max-uses').value = cp.maxUses || 5;
    document.getElementById('new-coupon-expiry').value = cp.expiresAt ? new Date(cp.expiresAt).toISOString().slice(0,10) : '';
    document.getElementById('coupon-save-btn').textContent = 'حفظ التعديلات / Enregistrer';
    document.getElementById('new-coupon-code').scrollIntoView({ behavior: 'smooth', block: 'center' });
}
window.editCoupon = editCoupon;
async function toggleCoupon(index) { const cp = state.settings.coupons[index]; if (!cp) return; cp.active = cp.active === false; const { error } = await saveCouponsToSettings(); if (error) { cp.active = !cp.active; return toast('تعذر حفظ الحالة', 'error'); } await renderCouponsList(); }
window.toggleCoupon = toggleCoupon;
async function removeCoupon(index) { if (!confirm('هل تريد حذف كود البرومو؟')) return; const old = state.settings.coupons.splice(index, 1)[0]; const { error } = await saveCouponsToSettings(); if (error) { state.settings.coupons.splice(index,0,old); return toast('تعذر حذف الكود', 'error'); } if (editingCouponIndex === index) editingCouponIndex = -1; await renderCouponsList(); }
window.removeCoupon = removeCoupon;

function updateAdminBadges() {
    const newOrders = state.orders.filter(o => normalizeOrderStatus(o.status) === 'new').length; const unreadMsgs = state.messages.filter(m => !m.reply).length; const pendingReqs = state.requests.filter(r => r.status === 'pending').length;
    const debtOrders = state.orders.filter(o => { const customer = state.customers.find(cust => cust.phone === o.customerPhone || cust.id === o.customerId); return getOrderRemainingDebt(o) > 0 && o.status !== 'cancelled' && customer && customer.isVip; });
    const debtCustomers = new Set(debtOrders.map(o => o.customerPhone)).size;
    const setBadge = (id, count) => { const el = document.getElementById(id); if (el) { el.textContent = count; el.style.display = count > 0 ? 'inline-block' : 'none'; } };
    setBadge('badge-orders', newOrders); setBadge('badge-messages', unreadMsgs); setBadge('badge-requests', pendingReqs); setBadge('badge-debts', debtCustomers);
}
window.updateAdminBadges = updateAdminBadges;

window.convertRequestToProduct = function(reqId) {
    const req = state.requests.find(r => r.id === reqId); if (!req) return;
    window.pendingRequestId = reqId; document.getElementById('pf-title').textContent = i18n[state.currentLang].add_product; document.getElementById('pf-id').value = ''; document.getElementById('pf-name').value = req.productName; document.getElementById('pf-desc').value = req.details || ''; document.getElementById('pf-qty').value = req.qty || 1; document.getElementById('pf-price').value = ''; document.getElementById('pf-cost').value = ''; document.getElementById('pf-category').value = ''; tempUploadedImages = []; renderImagePreviews(); openModal('m-product-form');
};

async function rejectRequest(reqId) {
    if (!confirm(i18n[state.currentLang].reject_request_confirm)) return;
    const request = state.requests.find(r => String(r.id) === String(reqId)); if (!request) return;
    try {
        await callAdminWorker('adminSetRequestStatus', { id: reqId, status: 'rejected' });
        request.status = 'rejected'; save(K.requests, state.requests); renderAdminRequests(); toast('✓');
    } catch (error) { toast(error.message || i18n[state.currentLang].save_failed, 'error'); }
}
window.rejectRequest = rejectRequest;


async function deleteRequest(reqId) {
    if (!confirm(i18n[state.currentLang].delete_request_confirm)) return;
    try {
        await callAdminWorker('adminDeleteRequest', { id: reqId });
        state.requests = state.requests.filter(r => String(r.id) !== String(reqId));
        save(K.requests, state.requests); renderAdminRequests(); toast('✓');
    } catch (error) { toast(error.message || i18n[state.currentLang].save_failed, 'error'); }
}
window.deleteRequest = deleteRequest;


async function notifyCustomerProductAvailable(req) {
    if (!req) return;
    try {
        const result = await callAdminWorker('adminNotifyCustomerProductAvailable', { requestId: req.id });
        if (result.message) { state.messages.unshift(result.message); save(K.messages, state.messages); }
    } catch (error) { console.error('Customer availability notification failed:', error); toast(error.message || i18n[state.currentLang].save_failed, 'error'); }
}
window.notifyCustomerProductAvailable = notifyCustomerProductAvailable;


// Missing HTML handlers restored for product requests and exports.
function openProductRequestModal() {
    if (!state.session || state.session.role !== 'customer') return toast(i18n[state.currentLang].login_first, 'error');
    const cust = state.customers.find(x => String(x.id) === String(state.session.id));
    if (!cust) return toast(i18n[state.currentLang].login_first, 'error');
    document.getElementById('req-name').value = '';
    document.getElementById('req-qty').value = '1';
    document.getElementById('req-desc').value = '';
    openModal('m-product-request');
}
window.openProductRequestModal = openProductRequestModal;

async function submitProductRequest() {
    const cust = state.session && state.session.role === 'customer' && state.customers.find(x => String(x.id) === String(state.session.id));
    if (!cust) return toast(i18n[state.currentLang].login_first, 'error');
    const productName = document.getElementById('req-name').value.trim();
    const qty = Math.max(1, Number(document.getElementById('req-qty').value) || 1);
    const details = document.getElementById('req-desc').value.trim();
    if (!productName) return toast(state.currentLang === 'fr' ? 'Indiquez le nom du produit.' : 'أدخل اسم المنتج المطلوب.', 'error');
    try {
        const result = await callCustomerWorker('customerCreateRequest', { productName, qty, details });
        if (result.request) state.requests.unshift(result.request);
        save(K.requests, state.requests);
        closeModal('m-product-request');
        toast(state.currentLang === 'fr' ? 'Demande envoyée.' : 'تم إرسال طلب المنتج بنجاح.');
        renderMyRequests();
    } catch (error) {
        console.error('submitProductRequest failed:', error);
        toast((state.currentLang === 'fr' ? 'Envoi impossible: ' : 'تعذر إرسال الطلب: ') + (error.message || String(error)), 'error');
    }
}
window.submitProductRequest = submitProductRequest;


function csvCell(value) {
    const str = value == null ? '' : String(value);
    return '"' + str.replace(/"/g, '""') + '"';
}
function exportCSV(type) {
    const isOrders = type === 'orders';
    const rows = isOrders ? state.orders : state.customers;
    if (!rows || !rows.length) return toast(state.currentLang === 'fr' ? 'Aucune donnée à exporter.' : 'لا توجد بيانات للتصدير.', 'error');
    const fields = isOrders
        ? [['رقم الطلب','id'],['الزبون','customerName'],['الهاتف','customerPhone'],['الولاية','wilaya'],['البلدية','commune'],['العنوان','address'],['المبلغ','total'],['الحالة','status'],['التاريخ','createdAt']]
        : [['الاسم','name'],['الهاتف','phone'],['نقاط','points'],['VIP','isVip'],['محظور','isBlocked']];
    const csv = '\ufeff' + [fields.map(f => csvCell(f[0])).join(','), ...rows.map(row => fields.map(([,key]) => csvCell(row[key])).join(','))].join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob); const a = document.createElement('a');
    a.href = url; a.download = isOrders ? 'thier-decor-orders.csv' : 'thier-decor-customers.csv';
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
window.exportCSV = exportCSV;

function openExportModal() {
    const tbody = document.getElementById('export-table-body'); if (!tbody) return;
    const orders = state.orders.filter(o => String(o.courier || '').toLowerCase().includes('noest'));
    tbody.innerHTML = orders.map((o, index) => {
        const productNames = (o.items || []).map(i => `${i.name || ''} x${i.qty || 1}`).join(' / ');
        const weight = o.weight || '';
        const station = o.stationName || '';
        return `<tr data-order-id="${esc(o.id)}"><td>${esc(o.id)}</td><td><input data-field="customerName" value="${esc(o.customerName)}"></td><td><input data-field="customerPhone" value="${esc(o.customerPhone)}"></td><td><input data-field="phone2" value="${esc(o.phone2 || '')}"></td><td><input data-field="address" value="${esc(o.address || '')}"></td><td><input data-field="commune" value="${esc(o.commune || '')}"></td><td><input data-field="total" type="number" value="${Number(o.total)||0}"></td><td><input data-field="wilaya" value="${esc(o.wilaya || '')}"></td><td><input data-field="productNames" value="${esc(productNames)}"></td><td><input data-field="weight" value="${esc(weight)}"></td><td><input data-field="stopDesk" type="checkbox" ${o.deliveryType === 'stopdesk' ? 'checked' : ''}></td><td><input data-field="station" value="${esc(station)}"></td><td><button type="button" onclick="this.closest('tr').remove(); updateExportCount();">✕</button></td></tr>`;
    }).join('');
    const count = document.getElementById('export-count'); if (count) count.textContent = String(tbody.querySelectorAll('tr').length);
    openModal('m-export-orders');
}
window.openExportModal = openExportModal;
window.updateExportCount = function updateExportCount() { const count = document.getElementById('export-count'); const body = document.getElementById('export-table-body'); if (count && body) count.textContent = String(body.querySelectorAll('tr').length); };
function downloadExportFile() {
    const tbody = document.getElementById('export-table-body'); if (!tbody) return;
    const headers = ['Reference','Client','Tél','Tél 2','Adresse','Commune','Montant','Wilaya','Produit','Poids','Stop Desk','Station'];
    const rows = [...tbody.querySelectorAll('tr')].map(tr => {
        const get = key => { const el = tr.querySelector(`[data-field="${key}"]`); return el ? (el.type === 'checkbox' ? (el.checked ? 'Oui' : 'Non') : el.value) : ''; };
        return [tr.cells[0]?.textContent || '', get('customerName'), get('customerPhone'), get('phone2'), get('address'), get('commune'), get('total'), get('wilaya'), get('productNames'), get('weight'), get('stopDesk'), get('station')];
    });
    const csv = '\ufeff' + [headers, ...rows].map(row => row.map(csvCell).join(';')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' }); const url = URL.createObjectURL(blob); const a = document.createElement('a');
    a.href = url; a.download = 'thier-decor-noest-export.csv'; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
window.downloadExportFile = downloadExportFile;

function renderAdminRequests() {
    const c = document.getElementById('a-requests-list'); if (!c) return;
    if (state.requests.length === 0) { c.innerHTML = `<div style="text-align:center;padding:20px;">${i18n[state.currentLang].no_requests}</div>`; return; }
    c.innerHTML = state.requests.map(r => {
        const isFulfilled = r.status === 'fulfilled'; const isRejected = r.status === 'rejected';
        const statusBadge = isFulfilled ? `<span style="background:#d1fae5; color:#059669; padding:4px 10px; border-radius:20px; font-size:0.8rem; font-weight:bold;">✅ ${i18n[state.currentLang].status_fulfilled}</span>` : isRejected ? `<span style="background:#fee2e2; color:#dc2626; padding:4px 10px; border-radius:20px; font-size:0.8rem; font-weight:bold;">❌ ${i18n[state.currentLang].status_rejected}</span>` : `<span style="background:#fef3c7; color:#d97706; padding:4px 10px; border-radius:20px; font-size:0.8rem; font-weight:bold;">⏳ ${i18n[state.currentLang].status_pending}</span>`;
        const borderColor = isFulfilled ? 'var(--success)' : (isRejected ? 'var(--danger)' : '#f59e0b'); const crown = r.isTopCustomer ? '<span title="VIP">👑</span>' : '';
        return `<div class="admin-card" style="border-right: 4px solid ${borderColor}; flex-direction: column; align-items: stretch; gap:10px;"><div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;"><div><strong style="color:var(--primary); font-size:1.1rem;">${crown} ${esc(r.productName)} (x${r.qty})</strong> ${statusBadge}<br><small>👤 ${esc(r.customerName)} <a href="tel:${esc(r.customerPhone)}" style="color:green;">(${esc(r.customerPhone)})</a></small> ${r.details ? `<br><small style="color:var(--text-mid);">📝 ${esc(r.details)}</small>` : ''}<br><small style="color:var(--text-mid); font-size:0.7rem;">📅 ${new Date(r.date).toLocaleString(state.currentLang === 'ar' ? 'ar-DZ' : 'fr-FR')}</small></div><div class="admin-card-actions">${!isFulfilled && !isRejected ? `<button onclick="convertRequestToProduct(${r.id})" class="btn-icon" style="background:#d1fae5; color:#059669;" title="Provide"><i class="fas fa-check-circle"></i></button><button onclick="rejectRequest(${r.id})" class="btn-icon" style="background:#fee2e2; color:#dc2626;" title="Reject"><i class="fas fa-times-circle"></i></button>` : `<button onclick="deleteRequest(${r.id})" class="btn-icon" title="Delete"><i class="fas fa-trash"></i></button>`}</div></div></div>`;
    }).join('');
}
window.renderAdminRequests = renderAdminRequests;
// Discard uncommitted order-edit drafts if the editor is closed without saving.
(function(){
 const originalCloseModal=window.closeModal;
 if(typeof originalCloseModal==='function') window.closeModal=function(id,...args){
   if(id==='m-edit-order' && window.pendingStockDelta){window.pendingStockDelta.clear(); if(editingOrderOriginal && window.editingOrderId!=null){const idx=state.orders.findIndex(x=>String(x.id)===String(window.editingOrderId));if(idx>=0)state.orders[idx]=editingOrderOriginal;} editingOrderOriginal=null;}
   return originalCloseModal.call(this,id,...args);
 };
})();


/* Mobile category strip, compact bottom navigation and scroll-aware header. */
(function initMobileStoreNavigation() {
    const setup = () => {
        const header = document.querySelector('#screen-shop .store-header');
        if (!header) return;
        let bar = document.getElementById('mobile-category-bar');
        if (!bar) {
            bar = document.createElement('div');
            bar.id = 'mobile-category-bar';
            bar.setAttribute('aria-label', state.currentLang === 'fr' ? 'Catégories' : 'أصناف المنتجات');
            header.appendChild(bar);
        }

        // The current storefront markup may not contain the category host.
        // Create it before rendering so the customer category tab has real buttons to show.
        let categories = document.getElementById('store-categories');
        if (!categories) {
            categories = document.createElement('div');
            categories.id = 'store-categories';
            categories.className = 'category-list category-text-list';
            bar.appendChild(categories);
            if (typeof window.renderCategories === 'function') window.renderCategories();
        }

        const aside = categories.closest('.shop-categories');
        if (window.matchMedia('(max-width: 680px)').matches) {
            if (categories.parentElement !== bar) bar.appendChild(categories);
        } else if (aside && categories.parentElement !== aside) {
            aside.appendChild(categories);
        }
    };
    let lastY = window.scrollY || 0;
    let ticking = false;
    const onScroll = () => {
        if (ticking) return;
        ticking = true;
        window.requestAnimationFrame(() => {
            const header = document.querySelector('#screen-shop .store-header');
            const y = window.scrollY || 0;
            if (header && window.matchMedia('(max-width: 680px)').matches) {
                const delta = y - lastY;
                if (y < 70 || delta < -7) header.classList.remove('mobile-header-hidden');
                else if (delta > 5 && y > 110) header.classList.add('mobile-header-hidden');
            } else if (header) header.classList.remove('mobile-header-hidden');
            lastY = y;
            ticking = false;
        });
    };
    const updateNav = () => {
        const active = document.querySelector('#screen-shop .page.active');
        const page = active?.id?.replace('s-', '') || 'shop';
        document.querySelectorAll('.mobile-nav-item').forEach(item => {
            const key = item.dataset.mobilePage;
            item.classList.toggle('active', key === page || (key === 'categories' && page === 'shop'));
        });
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', setup, { passive: true });
    document.addEventListener('click', event => {
        if (event.target.closest('.mobile-nav-item')) setTimeout(updateNav, 0);
    });
    window.toggleMobileCategories = function () {
        const shop = document.getElementById('screen-shop');
        const button = document.querySelector('#mobile-bottom-nav [data-mobile-page="categories"]');
        if (!shop || !state.session || state.session.role !== 'customer') return;

        // Rebuild the category strip on demand in case the initial mobile setup ran too early.
        setup();
        shop.classList.add('customer-session-active');

        const activePage = shop.querySelector('.page.active');
        if (activePage && activePage.id !== 's-shop' && typeof window.shopGo === 'function') {
            window.shopGo('shop');
        }

        const bar = document.getElementById('mobile-category-bar');
        if (!bar || !button) return;

        const opening = !shop.classList.contains('mobile-categories-open');
        shop.classList.toggle('mobile-categories-open', opening);
        button.setAttribute('aria-expanded', opening ? 'true' : 'false');
        if (opening) {
            bar.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            const firstCategory = bar.querySelector('.category-text-item, .category-icon-item');
            if (firstCategory) firstCategory.focus({ preventScroll: true });
        }
    };
    // Category navigation is invoked directly by the tab's inline click handler.
    const cartBadge = document.getElementById('cart-badge');
    const wishBadge = document.getElementById('wishlist-badge');
    const syncBadges = () => {
        const cb = document.getElementById('mobile-cart-badge');
        const wb = document.getElementById('mobile-wishlist-badge');
        if (cb && cartBadge) { cb.textContent = cartBadge.textContent; cb.style.display = cartBadge.style.display === 'none' ? 'none' : 'block'; }
        if (wb && wishBadge) { wb.textContent = wishBadge.textContent; wb.style.display = wishBadge.style.display === 'none' ? 'none' : 'block'; }
    };
    const observer = new MutationObserver(syncBadges);
    [cartBadge, wishBadge].forEach(el => { if (el) observer.observe(el, { childList:true, attributes:true, characterData:true, subtree:true }); });
    setup(); syncBadges(); updateNav();
    window.addEventListener('load', setup, { once:true });
})();


/* Android/mobile browser back-button behavior for the customer storefront. */
(function initMobileBackNavigation() {
    if (window.__tdMobileBackNavigationInitialized) return;
    window.__tdMobileBackNavigationInitialized = true;

    const shopScreen = document.getElementById('screen-shop');
    if (!shopScreen) return;

    let handlingPopState = false;
    const activePage = () => {
        const page = document.querySelector('#screen-shop .page.active');
        return page && page.id.startsWith('s-') ? page.id.slice(2) : 'shop';
    };
    const activeModal = () => {
        if (!shopScreen.classList.contains('active')) return null;
        const modals = document.querySelectorAll('.modal-overlay.active');
        return modals.length ? modals[modals.length - 1] : null;
    };

    const originalShopGo = shopGo;
    shopGo = function mobileAwareShopGo(id, ...args) {
        const previousPage = activePage();
        const result = originalShopGo.call(this, id, ...args);
        const nextPage = activePage();
        if (!handlingPopState && shopScreen.classList.contains('active') && nextPage !== previousPage) {
            history.pushState({ tdStoreNavigation: true, tdStorePage: nextPage }, '', location.href);
        }
        return result;
    };
    window.shopGo = shopGo;

    if (!history.state || history.state.tdStoreNavigation !== true) {
        history.pushState({
            tdStoreNavigation: true,
            tdStorePage: activePage(),
            tdStoreGuard: true
        }, '', location.href);
    }

    window.addEventListener('popstate', event => {
        if (!shopScreen.classList.contains('active')) return;
        const modal = activeModal();
        if (modal) {
            modal.classList.remove('active');
            history.pushState({
                tdStoreNavigation: true,
                tdStorePage: activePage()
            }, '', location.href);
            return;
        }

        if (event.state && event.state.tdStoreNavigation === true) {
            const targetPage = event.state.tdStorePage || 'shop';
            if (targetPage !== activePage()) {
                handlingPopState = true;
                originalShopGo(targetPage);
                handlingPopState = false;
            }
            return;
        }

        if (activePage() === 'shop') {
            const message = state.currentLang === 'fr'
                ? 'Voulez-vous quitter la boutique et vous déconnecter ?'
                : 'هل تريد الخروج من المتجر وتسجيل الخروج؟';

            if (window.confirm(message)) {
                if (state.session && state.session.role === 'customer') {
                    handlingPopState = true;
                    logoutCustomer();
                    handlingPopState = false;
                }
                return;
            }

            history.pushState({
                tdStoreNavigation: true,
                tdStorePage: 'shop',
                tdStoreGuard: true
            }, '', location.href);
            return;
        }

        handlingPopState = true;
        originalShopGo('shop');
        handlingPopState = false;
        history.pushState({
            tdStoreNavigation: true,
            tdStorePage: 'shop',
            tdStoreGuard: true
        }, '', location.href);
    });
})();
