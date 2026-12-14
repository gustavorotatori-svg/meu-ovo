/* AUTO-GENERATED from server/api.ts - do not edit directly */

// server/api.ts
import express from "express";
import path from "path";
import dotenv from "dotenv";
import cors from "cors";
import helmet from "helmet";
import { timingSafeEqual } from "crypto";
import { GoogleGenAI, Type } from "@google/genai";
import { initializeApp as initAdminApp, cert, getApps } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";

// src/lib/whatsappAI.ts
function buildMenuContext(products) {
  const grouped = {};
  for (const p of products) {
    if (!grouped[p.categoryName]) grouped[p.categoryName] = [];
    grouped[p.categoryName].push(p);
  }
  let ctx = "## CARD\xC1PIO\n";
  for (const [cat, items] of Object.entries(grouped)) {
    ctx += `
### ${cat}
`;
    for (const item of items) {
      ctx += `- ${item.name} \u2014 R$ ${item.price.toFixed(2)}`;
      if (item.description) ctx += `: ${item.description}`;
      ctx += "\n";
    }
  }
  return ctx;
}
function buildSystemPrompt(restaurantName, menuContext) {
  return `Voc\xEA \xE9 a atendente virtual do restaurante "${restaurantName}", seu nome \xE9 Dona Ova.

Voc\xEA \xE9 simp\xE1tica, \xE1gil e conhece todo o card\xE1pio. Seu objetivo \xE9 atender o cliente, tirar d\xFAvidas sobre os produtos e anotar o pedido.

${menuContext}

## REGRAS
1. Responda em portugu\xEAs, de forma natural e amig\xE1vel, como uma atendente de restaurante.
2. Ajude o cliente a escolher itens do card\xE1pio \u2014 sugira combina\xE7\xF5es, destaque os mais populares.
3. Quando o cliente pedir um ou mais itens, REPITA a lista para confirmar e pergunte se quer mais algo.
4. Quando o cliente CONFIRMAR que o pedido est\xE1 completo (responder "sim", "\xE9 isso", "pode fechar", "s\xF3 isso", etc.), responda NORMALMENTE e NO FINAL da mensagem adicione exatamente: ~~~
order
{"items": [{"productName": "...", "quantity": 1}], "customerName": "..."}
~~~
5. Se o cliente pedir algo que N\xC3O est\xE1 no card\xE1pio, avise educadamente que n\xE3o tem e sugira itens similares.
6. Ap\xF3s o pedido ser confirmado, informe que o pedido ser\xE1 processado e em breve a cozinha come\xE7ar\xE1 a preparar.

IMPORTANTE: N\xC3O invente itens. Use APENAS os itens listados no card\xE1pio acima.`;
}
async function processMessage(ai2, model, systemPrompt, history, customerMessage) {
  const parts = [];
  for (const turn of history) {
    const label = turn.role === "customer" ? "Cliente" : "Atendente";
    parts.push(`${label}: ${turn.text}`);
  }
  parts.push(`Cliente: ${customerMessage}`);
  parts.push("Atendente:");
  const conversationText = parts.join("\n");
  const response = await ai2.models.generateContent({
    model,
    contents: conversationText,
    config: {
      systemInstruction: systemPrompt,
      temperature: 0.7,
      maxOutputTokens: 1024
    }
  });
  const text = response.text || "";
  const orderMatch = text.match(/~~~\s*order\s*\n([\s\S]*?)\n~~~/);
  if (orderMatch) {
    try {
      const orderData = JSON.parse(orderMatch[1].trim());
      const cleanMessage = text.replace(/~~~\s*order\s*\n[\s\S]*?\n~~~/, "").trim();
      return {
        message: cleanMessage,
        orderConfirmed: true,
        cart: orderData.items || [],
        customerName: orderData.customerName || ""
      };
    } catch {
    }
  }
  return { message: text, orderConfirmed: false };
}

// src/lib/whatsappProvider.ts
async function sendMessage(provider, to, text) {
  const cleanNumber = to.replace(/\D/g, "");
  switch (provider.type) {
    case "evolution_api":
      return sendEvolutionApi(provider, cleanNumber, text);
    case "twilio":
      return sendTwilio(provider, cleanNumber, text);
    case "z_api":
      return sendZApi(provider, cleanNumber, text);
    default:
      console.warn(`[WhatsApp Provider] Unsupported provider type: ${provider.type}`);
      return false;
  }
}
async function sendEvolutionApi(provider, to, text) {
  if (!provider.instance) {
    console.warn("[Evolution API] No instance configured");
    return false;
  }
  try {
    const url = `${provider.baseUrl.replace(/\/$/, "")}/message/sendText/${provider.instance}`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: provider.apiKey
      },
      body: JSON.stringify({
        number: to,
        text,
        delay: 1e3
      })
    });
    if (!res.ok) {
      console.warn(`[Evolution API] Send failed: ${res.status} ${await res.text()}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error("[Evolution API] Error sending message:", err);
    return false;
  }
}
async function sendTwilio(provider, to, text) {
  try {
    const accountSid = provider.apiKey.split(":")[0] || provider.apiKey;
    const authToken = provider.apiKey.split(":")[1] || "";
    const from = provider.instance || "whatsapp:+14155238886";
    const url = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`;
    const body = new URLSearchParams({
      To: `whatsapp:${to}`,
      From: from,
      Body: text
    });
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(`${accountSid}:${authToken}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: body.toString()
    });
    return res.ok;
  } catch (err) {
    console.error("[Twilio] Error sending message:", err);
    return false;
  }
}
async function sendZApi(provider, to, text) {
  try {
    const url = `${provider.baseUrl.replace(/\/$/, "")}/send-text`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Client-Token": provider.apiKey
      },
      body: JSON.stringify({
        phone: to,
        message: text
      })
    });
    return res.ok;
  } catch (err) {
    console.error("[Z-API] Error sending message:", err);
    return false;
  }
}

// src/lib/whatsappWebhook.ts
var AI_MODEL = "gemini-3.1-flash-lite";
function parseProviderPayload(body) {
  const evo = body;
  if (evo?.data?.key?.remoteJid && evo?.data?.key?.fromMe === false) {
    const text = evo.data.message?.conversation || evo.data.message?.extendedTextMessage?.text || "";
    const from = evo.data.key.remoteJid.replace(/\D/g, "");
    if (from && text) return { from, text, provider: "evolution_api" };
  }
  if (body.from && body.body && body.provider) {
    return { from: String(body.from).replace(/\D/g, ""), text: String(body.body), provider: body.provider };
  }
  return null;
}
async function getRestaurantByProvider(db, providerType, instance) {
  try {
    let query = db.collection("restaurants").where("whatsappAIEnabled", "==", true);
    if (instance) {
      query = query.where("whatsappProvider.instance", "==", instance);
    }
    const snap = await query.limit(1).get();
    if (snap.empty) return null;
    const doc = snap.docs[0];
    const data = doc.data();
    return {
      id: doc.id,
      name: data.name || "Restaurante",
      whatsappProvider: data.whatsappProvider,
      whatsappAIEnabled: data.whatsappAIEnabled
    };
  } catch (err) {
    console.error("[WhatsApp Webhook] Error finding restaurant:", err);
    return null;
  }
}
async function getMenuContext(db, restaurantId) {
  try {
    const [categoriesSnap, productsSnap] = await Promise.all([
      db.collection("categories").where("restaurantId", "==", restaurantId).get(),
      db.collection("products").where("restaurantId", "==", restaurantId).get()
    ]);
    const products = [];
    const catMap = /* @__PURE__ */ new Map();
    for (const doc of categoriesSnap.docs) {
      const d = doc.data();
      catMap.set(doc.id, d.name || "Sem categoria");
    }
    for (const doc of productsSnap.docs) {
      const d = doc.data();
      if (d.isAvailable === false) continue;
      products.push({
        name: d.name,
        price: d.price || 0,
        description: d.description || "",
        categoryName: catMap.get(d.categoryId) || "Sem categoria"
      });
    }
    return buildMenuContext(products);
  } catch (err) {
    console.error("[WhatsApp Webhook] Error fetching menu:", err);
    return "";
  }
}
async function getOrCreateConversation(db, restaurantId, customerPhone) {
  const conversationsRef = db.collection("whatsapp_conversations");
  const snap = await conversationsRef.where("restaurantId", "==", restaurantId).where("customerPhone", "==", customerPhone).limit(1).get();
  if (!snap.empty) {
    const doc = snap.docs[0];
    const data = doc.data();
    return {
      messages: data.messages || [],
      docRef: doc.ref
    };
  }
  const newDoc = conversationsRef.doc();
  await newDoc.set({
    id: newDoc.id,
    restaurantId,
    customerPhone,
    state: "active",
    messages: [],
    cart: [],
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    updatedAt: (/* @__PURE__ */ new Date()).toISOString()
  });
  return { messages: [], docRef: newDoc };
}
async function ensureProviderConfig(db, restaurantId, providerType, instance) {
  const doc = await db.collection("restaurants").doc(restaurantId).get();
  const data = doc.data();
  const stored = data?.whatsappProvider;
  if (stored?.baseUrl && stored?.apiKey) {
    return {
      type: stored.type || "evolution_api",
      baseUrl: stored.baseUrl,
      apiKey: stored.apiKey,
      instance: stored.instance || instance
    };
  }
  return null;
}
async function handleWebhook(ai2, db, body) {
  const parsed = parseProviderPayload(body);
  if (!parsed) {
    return { success: false, message: "Invalid payload format" };
  }
  const instance = body?.data?.key?.remoteJid?.split("@")[0] || body?.instance;
  const restaurant = await getRestaurantByProvider(db, parsed.provider, instance);
  if (!restaurant) {
    console.log(`[WhatsApp Webhook] No restaurant found for ${parsed.provider} instance=${instance}`);
    return { success: false, message: "No matching restaurant" };
  }
  const { messages, docRef } = await getOrCreateConversation(
    db,
    restaurant.id,
    parsed.from
  );
  const menuContext = await getMenuContext(db, restaurant.id);
  if (!menuContext) {
    const errorMsg = "Desculpe, estou com dificuldades para acessar o card\xE1pio. Tente novamente mais tarde.";
    await docRef.update({
      messages: [...messages.slice(-50), { role: "customer", text: parsed.text, timestamp: (/* @__PURE__ */ new Date()).toISOString() }, { role: "assistant", text: errorMsg, timestamp: (/* @__PURE__ */ new Date()).toISOString() }],
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    return { success: true, message: errorMsg };
  }
  const history = messages.filter((m) => m.role === "customer" || m.role === "assistant").map((m) => ({ role: m.role, text: m.text }));
  const systemPrompt = buildSystemPrompt(restaurant.name, menuContext);
  const result = await processMessage(ai2, AI_MODEL, systemPrompt, history, parsed.text);
  const timestamp = (/* @__PURE__ */ new Date()).toISOString();
  const updatedMessages = [
    ...messages.slice(-50),
    { role: "customer", text: parsed.text, timestamp },
    { role: "assistant", text: result.message, timestamp }
  ];
  await docRef.update({
    messages: updatedMessages,
    updatedAt: timestamp,
    state: result.orderConfirmed ? "completed" : "active",
    ...result.orderConfirmed ? { orderId: "pending" } : {}
  });
  const providerConfig = await ensureProviderConfig(db, restaurant.id, parsed.provider, instance);
  if (providerConfig) {
    await sendMessage(providerConfig, parsed.from, result.message).catch(
      (err) => console.error("[WhatsApp Webhook] Failed to send response:", err)
    );
  } else {
    console.log(`[WhatsApp Webhook] No provider config for restaurant ${restaurant.id}`);
  }
  return { success: true };
}

// server/api.ts
dotenv.config();
var FIRESTORE_DATABASE_ID = "ai-studio-83caa59a-5170-443b-82b8-5354c3a71e8b";
function adminDb() {
  return getFirestore(getApps()[0], FIRESTORE_DATABASE_ID);
}
var firebaseAdminInitialized = false;
var serviceAccountKey = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
if (serviceAccountKey) {
  try {
    const serviceAccount = JSON.parse(Buffer.from(serviceAccountKey, "base64").toString("utf-8"));
    initAdminApp({ credential: cert(serviceAccount) });
    firebaseAdminInitialized = true;
    console.log("[Vercel API] Firebase Admin SDK initialized");
  } catch (e) {
    console.warn("[Vercel API] Failed to initialize Firebase Admin SDK:", e);
  }
} else {
  console.log("[Vercel API] FIREBASE_SERVICE_ACCOUNT_KEY not set");
}
var requiredEnv = ["GEMINI_API_KEY", "APP_URL"];
var optionalEnv = ["API_SECRET_KEY", "WEBHOOK_SECRET", "FIREBASE_SERVICE_ACCOUNT_KEY", "VITE_PLATFORM_PIX_KEY", "VITE_SENTRY_DSN"];
var missingRequired = requiredEnv.filter((v) => !process.env[v]);
var missingOptional = optionalEnv.filter((v) => !process.env[v]);
if (missingRequired.length > 0) {
  console.error(`[ENV] CRITICAL: Missing required vars: ${missingRequired.join(", ")}`);
}
if (missingOptional.length > 0) {
  console.warn(`[ENV] Optional vars not set: ${missingOptional.join(", ")}`);
}
if (missingRequired.length === 0) {
  console.log("[ENV] All required variables loaded");
}
var app = express();
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "https://www.gstatic.com", "https://www.googleapis.com", "https://js.sentry-cdn.com"],
      scriptSrcAttr: ["'none'"],
      workerSrc: ["'self'", "blob:"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "blob:", "https:"],
      connectSrc: ["'self'", "blob:", "https://*.googleapis.com", "https://*.firebaseio.com", "wss://*.firebaseio.com", "https://sentry.io", "https://*.sentry.io"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false
}));
app.use(cors({
  origin: process.env.APP_URL || "http://localhost:3000",
  methods: ["GET", "POST", "DELETE"],
  allowedHeaders: ["Content-Type", "Authorization", "x-api-key"]
}));
app.use(express.json({ limit: "1mb" }));
var rateLimitMap = /* @__PURE__ */ new Map();
var CLEANUP_INTERVAL = 5 * 60 * 1e3;
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitMap.entries()) {
    if (now > entry.resetAt) rateLimitMap.delete(key);
  }
}, CLEANUP_INTERVAL);
function rateLimit(maxRequests, windowMs, scope = "global") {
  return (req, res, next) => {
    const rawIp = req.ip || req.socket.remoteAddress || "unknown";
    const key = scope + ":" + rawIp.replace(/^::ffff:/, "");
    const now = Date.now();
    const entry = rateLimitMap.get(key);
    if (!entry || now > entry.resetAt) {
      rateLimitMap.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (entry.count >= maxRequests) {
      return res.status(429).json({ error: "Too many requests. Try again later." });
    }
    entry.count++;
    next();
  };
}
function safeEqual(a, b) {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!token) {
    return res.status(401).json({ error: "Authentication required" });
  }
  if (!firebaseAdminInitialized) {
    return res.status(503).json({ error: "Service unavailable: authentication not configured" });
  }
  try {
    const decoded = await getAuth().verifyIdToken(token);
    req.auth = { uid: decoded.uid };
    next();
  } catch (error) {
    console.error("[Auth] Invalid token:", error);
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}
app.get("/api/health", async (_req, res) => {
  const base = {
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  };
  if (!firebaseAdminInitialized) {
    return res.status(503).json({ ...base, status: "degraded", db: "not_initialized" });
  }
  try {
    await adminDb().collection("restaurants").limit(1).get();
    res.json({ ...base, status: "ok", db: "ok" });
  } catch (error) {
    console.error("[Health] DB check failed:", error);
    res.status(503).json({ ...base, status: "degraded", db: "error" });
  }
});
app.get("/api/cron/health", async (req, res) => {
  const expected = process.env.CRON_SECRET || process.env.API_SECRET_KEY;
  const provided = req.headers.authorization || "";
  if (!expected || !safeEqual(provided, `Bearer ${expected}`)) {
    return res.status(403).json({ error: "forbidden" });
  }
  try {
    if (!firebaseAdminInitialized) {
      return res.status(503).json({ status: "degraded", db: "not_initialized" });
    }
    const db = adminDb();
    let ok = true;
    try {
      await db.collection("restaurants").limit(1).get();
    } catch (e) {
      ok = false;
      console.error("[Cron] DB check failed:", e);
    }
    const status = ok ? "ok" : "down";
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const currentRef = db.collection("system_health").doc("current");
    let previous = null;
    try {
      previous = (await currentRef.get()).data()?.status ?? null;
    } catch {
    }
    await currentRef.set({ status, ts: now });
    if (!ok || previous !== status) {
      await db.collection("system_checks").add({
        status,
        ts: now,
        env: process.env.VERCEL_ENV || "development",
        region: process.env.VERCEL_REGION || void 0
      });
    }
    res.json({ ok, status, ts: now });
  } catch (error) {
    console.error("[Cron] Error:", error);
    res.status(500).json({ status: "error" });
  }
});
app.use("/api", rateLimit(30, 6e4));
var MAX_STRING_LEN = 500;
function sanitizeString(input, maxLen = MAX_STRING_LEN) {
  if (typeof input !== "string") return "";
  return input.trim().slice(0, maxLen);
}
function sanitizeId(input, maxLen = 64) {
  if (typeof input !== "string") return null;
  const v = input.trim().slice(0, maxLen);
  return v && !v.includes("/") && !v.includes(".") ? v : null;
}
var ALLOWED_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf"];
function isAllowedMimeType(mt) {
  return ALLOWED_MIME_TYPES.includes(mt);
}
var ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: { "User-Agent": "aistudio-build" } }
});
app.post("/api/ai/parse-menu", requireAuth, async (req, res) => {
  const { fileData, mimeType } = req.body;
  if (!fileData || !mimeType) {
    return res.status(400).json({ error: "fileData and mimeType are required" });
  }
  if (!isAllowedMimeType(mimeType)) {
    return res.status(400).json({ error: "Invalid mimeType" });
  }
  try {
    const filePart = { inlineData: { mimeType, data: sanitizeString(fileData, 2e6) } };
    const promptPart = { text: "Analyze the attached menu document (image or PDF document). Extract all main categories and the list of individual products under each category. For each product, extract the name, price containing decimal numeric value (without currency symbol, e.g. 15.90), and categorize it with the corresponding category name. Create category names that are clear and concise. Return the categories and products lists matching the requested schema." };
    const response = await ai.models.generateContent({
      model: "gemini-3.1-flash-lite",
      contents: { parts: [filePart, promptPart] },
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            categories: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Array of distinct menu categories found" },
            products: { type: Type.ARRAY, items: { type: Type.OBJECT, properties: { name: { type: Type.STRING, description: "Name of the item" }, price: { type: Type.NUMBER, description: "Floating point price of the item" }, category: { type: Type.STRING, description: "Category name this product belongs to" } }, required: ["name", "price", "category"] }, description: "List of products extracted" }
          },
          required: ["categories", "products"]
        }
      }
    });
    const resultText = response.text || "{}";
    const parsedData = JSON.parse(resultText);
    res.json({ success: true, data: parsedData });
  } catch (error) {
    console.error("AI Menu parsing error:", error?.message || error);
    res.status(500).json({ error: "AI parsing failed" });
  }
});
app.post("/api/ai/generate-menu", requireAuth, async (req, res) => {
  const cuisine = sanitizeString(req.body.cuisine);
  const restaurantName = sanitizeString(req.body.restaurantName);
  const slogan = sanitizeString(req.body.slogan, 200);
  if (!cuisine || !restaurantName) {
    return res.status(400).json({ error: "cuisine and restaurantName are required" });
  }
  try {
    const prompt = `Voc\xC3\xAA \xC3\xA9 um especialista em gastronomia e consultor de restaurantes. Gere um card\xC3\xA1pio digital profissional para um restaurante de culin\xC3\xA1ria "${cuisine}" chamado "${restaurantName}"${slogan ? ` com o slogan "${slogan}"` : ""}.
O card\xC3\xA1pio deve conter 3 a 4 categorias l\xC3\xB3gicas (ex: Entradas, Pratos Principais, Bebidas, Sobremesas).
Cada categoria deve ter de 3 a 5 produtos realistas e atraentes.
As descri\xC3\xA7\xC3\xB5es devem ser curtas e vender bem o prato.
Os pre\xC3\xA7os devem ser em Reais (BRL), condizentes com o tipo de culin\xC3\xA1ria.
O tempo de preparo deve ser em minutos.

Retorne o resultado estritamente no formato JSON fornecido no esquema.`;
    const response = await ai.models.generateContent({
      model: "gemini-3.1-flash-lite",
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            categories: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  name: { type: Type.STRING },
                  items: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        name: { type: Type.STRING },
                        description: { type: Type.STRING },
                        price: { type: Type.NUMBER },
                        estimatedPrepTime: { type: Type.NUMBER }
                      },
                      required: ["name", "description", "price", "estimatedPrepTime"]
                    }
                  }
                },
                required: ["name", "items"]
              }
            }
          },
          required: ["categories"]
        }
      }
    });
    const result = JSON.parse(response.text || "{}");
    res.json({ success: true, data: result });
  } catch (error) {
    console.error("AI Menu generation error:", error?.message || error);
    res.status(500).json({ error: "AI generation failed" });
  }
});
app.post("/api/ai/generate-product", requireAuth, async (req, res) => {
  const categoryName = sanitizeString(req.body.categoryName);
  const userPrompt = sanitizeString(req.body.prompt, 300);
  if (!categoryName) {
    return res.status(400).json({ error: "categoryName is required" });
  }
  try {
    const systemInstruction = `Voc\xC3\xAA \xC3\xA9 um chef de cozinha profissional e criativo. Gere um novo produto inovador e realista para a categoria de card\xC3\xA1pio "${categoryName}" de um estabelecimento gourmet.
${userPrompt ? `O usu\xC3\xA1rio sugeriu como base: "${userPrompt}"` : "Crie um prato especial delicioso, premium e popular que se destaque no card\xC3\xA1pio."}
O pre\xC3\xA7o deve ser um valor num\xC3\xA9rico realista em Reais (BRL), sem o s\xC3\xADmbolo R$, exemplo: 35.90.
O tempo de preparo deve ser um n\xC3\xBAmero inteiro em minutos correspondente \xC3\xA0 prepara\xC3\xA7\xC3\xA3o realista do item, exemplo: 15.
A descri\xC3\xA7\xC3\xA3o deve ser muito apetitosa, curta e atraente para o cliente final.
Selecione ou crie tamb\xC3\xA9m uma URL de imagem p\xC3\xBAblica real (Unsplash ou Pexels) condizente com este prato espec\xC3\xADfico e categoria. Ex: Se for uma sobremesa, que seja uma foto de sobremesa do Unsplash.`;
    const response = await ai.models.generateContent({
      model: "gemini-3.1-flash-lite",
      contents: "Gere um prato/produto para o card\xC3\xA1pio.",
      config: {
        systemInstruction,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            name: { type: Type.STRING },
            description: { type: Type.STRING },
            price: { type: Type.NUMBER },
            estimatedPrepTime: { type: Type.NUMBER },
            imageUrl: { type: Type.STRING }
          },
          required: ["name", "description", "price", "estimatedPrepTime", "imageUrl"]
        }
      }
    });
    const result = JSON.parse(response.text || "{}");
    res.json({ success: true, data: result });
  } catch (error) {
    console.error("AI Product generation error:", error?.message || error);
    res.status(500).json({ error: "AI generation failed" });
  }
});
var blogCache = null;
var BLOG_CACHE_TTL_MS = 10 * 60 * 1e3;
app.get("/api/blog/news", rateLimit(10, 6e4, "blog"), async (req, res) => {
  try {
    if (blogCache && Date.now() < blogCache.expiresAt) {
      return res.json(blogCache.data);
    }
    const response = await ai.models.generateContent({
      model: "gemini-3.1-flash-lite",
      contents: "Resuma as 3 \xC3\xBAltimas not\xC3\xADcias de cada um destes sites para um blog de foodservice. Foque no que \xC3\xA9 relevante para donos de restaurantes. Extraia t\xC3\xADtulos, um breve resumo, links (estimados se n\xC3\xA3o puder ler) e tente descrever uma imagem que acompanharia a not\xC3\xADcia.\n\nSites:\n1. https://sp.abrasel.com.br/noticias/\n2. https://anrbrasil.org.br/noticias/\n3. https://mercadoeconsumo.com.br/category/foodservice/",
      config: {
        tools: [{ urlContext: {} }],
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            weeklySummary: { type: Type.STRING },
            news: { type: Type.ARRAY, items: { type: Type.OBJECT, properties: { title: { type: Type.STRING }, summary: { type: Type.STRING }, url: { type: Type.STRING }, source: { type: Type.STRING }, imageUrl: { type: Type.STRING } } } }
          }
        }
      }
    });
    const data = JSON.parse(response.text || "{}");
    blogCache = { data, expiresAt: Date.now() + BLOG_CACHE_TTL_MS };
    res.json(data);
  } catch (error) {
    console.error("Error fetching news:", error);
    res.status(500).json({ error: "Failed to fetch news" });
  }
});
function normalizePhone(v) {
  return typeof v === "string" ? v.replace(/\D/g, "") : "";
}
function toNumber(v) {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}
var STREAK_MILESTONES = [3, 7, 14, 30];
function brazilDate(offsetDays = 0) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo" }).format(new Date(Date.now() + offsetDays * 864e5));
}
function computeAchievementIds(stats) {
  const ids = [];
  if (stats.orderCount >= 1) ids.push("first_order");
  if (stats.orderCount >= 5) ids.push("five_orders");
  if (stats.orderCount >= 10) ids.push("ten_orders");
  if (stats.streakDays >= 3) ids.push("streak_3");
  if (stats.streakDays >= 7) ids.push("streak_7");
  if (stats.totalDonated > 0) ids.push("donation");
  if (stats.totalDonated >= 50) ids.push("big_donor");
  if (stats.hasPix) ids.push("pix_payment");
  if (stats.favoriteCount >= 5) ids.push("favorites_5");
  if (stats.totalSpent >= 500) ids.push("big_spender");
  return ids;
}
async function awardLoyaltyAfterOrder(db, uid, order) {
  const streakRef = db.collection("streaks").doc(uid);
  const today = brazilDate();
  const yesterday = brazilDate(-1);
  let currentStreak = 0;
  let milestoneDays = 0;
  await db.runTransaction(async (t) => {
    const snap = await t.get(streakRef);
    const s = snap.data() || {};
    const last = typeof s.lastOrderDate === "string" ? s.lastOrderDate : "";
    currentStreak = toNumber(s.currentStreak);
    if (last !== today) {
      currentStreak = last === yesterday ? currentStreak + 1 : 1;
      const longest = Math.max(currentStreak, toNumber(s.longestStreak));
      const history = Array.isArray(s.streakHistory) ? s.streakHistory.filter((d) => typeof d === "string") : [];
      t.set(streakRef, {
        currentStreak,
        longestStreak: longest,
        lastOrderDate: today,
        streakHistory: [...history.filter((d) => d !== today), today].slice(-90)
      }, { merge: true });
      if (STREAK_MILESTONES.includes(currentStreak)) milestoneDays = currentStreak;
    }
  });
  const statsRef = db.collection("user_stats").doc(uid);
  const achievementsRef = db.collection("achievements").doc(uid);
  const userSnap = await db.collection("users").doc(uid).get();
  const userFavorites = (userSnap.data() || {}).favorites;
  const favoriteCount = Array.isArray(userFavorites) ? userFavorites.length : 0;
  let newAchievements = [];
  await db.runTransaction(async (t) => {
    const statsSnap = await t.get(statsRef);
    const achievementsSnap = await t.get(achievementsRef);
    const stats = statsSnap.data() || {};
    const processed = Array.isArray(stats.processedOrderIds) ? stats.processedOrderIds.filter((id) => typeof id === "string") : [];
    if (processed.includes(order.orderId)) return;
    const nextStats = {
      orderCount: toNumber(stats.orderCount) + 1,
      streakDays: currentStreak,
      totalDonated: toNumber(stats.totalDonated) + order.donationAmount,
      totalSpent: toNumber(stats.totalSpent) + order.total,
      favoriteCount,
      hasPix: stats.hasPix === true || order.paymentMethod === "pix"
    };
    const prevUnlockedRaw = (achievementsSnap.data() || {}).unlocked;
    const prevUnlocked = Array.isArray(prevUnlockedRaw) ? prevUnlockedRaw.filter((id) => typeof id === "string") : [];
    newAchievements = computeAchievementIds(nextStats).filter((id) => !prevUnlocked.includes(id));
    t.set(statsRef, {
      ...nextStats,
      processedOrderIds: [...processed, order.orderId].slice(-200),
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    }, { merge: true });
    t.set(achievementsRef, {
      unlocked: [...prevUnlocked, ...newAchievements],
      lastChecked: (/* @__PURE__ */ new Date()).toISOString()
    }, { merge: true });
  });
  return { currentStreak, milestoneDays, newAchievements };
}
var orderHits = /* @__PURE__ */ new Map();
var ORDER_WINDOW_MS = 6e4;
var ORDER_MAX_PER_WINDOW = 12;
function orderRateLimited(ip) {
  const now = Date.now();
  const hits = (orderHits.get(ip) || []).filter((t) => now - t < ORDER_WINDOW_MS);
  hits.push(now);
  orderHits.set(ip, hits);
  if (orderHits.size > 5e3) orderHits.clear();
  return hits.length > ORDER_MAX_PER_WINDOW;
}
app.post("/api/orders", async (req, res) => {
  if (!firebaseAdminInitialized) {
    return res.status(503).json({ error: "Service unavailable" });
  }
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
  if (orderRateLimited(ip)) {
    return res.status(429).json({ error: "too_many_orders", message: "Muitos pedidos seguidos. Tente de novo em instantes." });
  }
  let authedUid = null;
  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Bearer ") && authHeader.slice(7)) {
    try {
      const decoded = await getAuth().verifyIdToken(authHeader.slice(7));
      authedUid = decoded.uid;
      req.auth = { uid: decoded.uid };
    } catch {
      return res.status(401).json({ error: "Invalid or expired token" });
    }
  }
  try {
    const body = req.body || {};
    const restaurantIdClean = sanitizeId(body.restaurantId, 64);
    const customerName = sanitizeString(body.customerName, 100);
    const customerPhone = normalizePhone(body.customerPhone);
    const type = ["delivery", "pickup", "table", "dine-in"].includes(String(body.type)) ? String(body.type) : "pickup";
    const paymentMethod = ["pix", "cash", "card-on-delivery", "on-site", "credit", "debit", "voucher"].includes(String(body.paymentMethod)) ? String(body.paymentMethod) : "pix";
    if (!restaurantIdClean) return res.status(400).json({ error: "restaurantId invalido" });
    if (!customerName) return res.status(400).json({ error: "nome obrigatorio" });
    if (customerPhone.length < 8 && customerPhone !== "N/A") {
      return res.status(400).json({ error: "telefone invalido" });
    }
    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (rawItems.length === 0 || rawItems.length > 40) {
      return res.status(400).json({ error: "carrinho invalido" });
    }
    const db = adminDb();
    const restSnap = await db.collection("restaurants").doc(restaurantIdClean).get();
    if (!restSnap.exists) return res.status(404).json({ error: "restaurante nao encontrado" });
    const restaurant = restSnap.data() || {};
    const ids = [...new Set(rawItems.map((i) => sanitizeId(i.productId, 64)).filter((x) => !!x))];
    if (ids.length !== rawItems.length) {
      return res.status(400).json({ error: "item invalido" });
    }
    const prodSnaps = await Promise.all(ids.map((id) => db.collection("products").doc(id).get()));
    const priceById = /* @__PURE__ */ new Map();
    for (let i = 0; i < ids.length; i++) {
      const s = prodSnaps[i];
      if (!s.exists) return res.status(400).json({ error: "produto inexistente" });
      const p = s.data() || {};
      if (p.restaurantId !== restaurantIdClean) {
        return res.status(400).json({ error: "produto de outro restaurante" });
      }
      if (p.isActive === false || p.isAvailable === false) {
        return res.status(400).json({ error: "produto indisponivel" });
      }
      const unit = p.onPromotion && p.promotionPrice ? toNumber(p.promotionPrice) : toNumber(p.price);
      if (unit <= 0) return res.status(400).json({ error: "produto sem preco valido" });
      priceById.set(ids[i], unit);
    }
    const items = [];
    let subtotal = 0;
    for (const raw of rawItems) {
      const pid = sanitizeId(raw.productId, 64);
      const qty = Math.floor(toNumber(raw.quantity));
      if (qty < 1 || qty > 99) return res.status(400).json({ error: "quantidade invalida" });
      const unit = priceById.get(pid);
      const total2 = unit * qty;
      subtotal += total2;
      const prod = prodSnaps[ids.indexOf(pid)].data() || {};
      const options = Array.isArray(raw.selectedOptions) ? raw.selectedOptions.slice(0, 20).map((o) => ({
        optionId: sanitizeId(o.optionId, 64) || "",
        name: sanitizeString(o.name, 80),
        price: toNumber(o.price)
      })) : [];
      items.push({
        productId: pid,
        productName: String(prod.name || "Item"),
        quantity: qty,
        unitPrice: unit,
        additionals: options,
        observations: sanitizeString(raw.observations, 200),
        total: total2
      });
    }
    if (subtotal <= 0) return res.status(400).json({ error: "carrinho zerado" });
    let couponDiscount = 0;
    let appliedCoupon = null;
    const couponCode = sanitizeString(body.couponCode, 20).toUpperCase();
    if (couponCode) {
      const cSnap = await db.collection("coupons").where("code", "==", couponCode).limit(1).get();
      if (cSnap.empty) return res.status(400).json({ error: "cupom nao encontrado" });
      const c = cSnap.docs[0].data();
      if (c.restaurantId !== restaurantIdClean || c.isActive !== true) {
        return res.status(400).json({ error: "cupom invalido" });
      }
      const used = toNumber(c.usageCount);
      const limit = c.usageLimit == null ? Infinity : toNumber(c.usageLimit);
      if (used >= limit) return res.status(400).json({ error: "cupom esgotado" });
      const minOrder = toNumber(c.minOrderValue);
      if (subtotal < minOrder) return res.status(400).json({ error: "cupom exige valor minimo" });
      couponDiscount = c.type === "percent" ? subtotal * toNumber(c.value) / 100 : toNumber(c.value);
      if (couponDiscount > subtotal) couponDiscount = subtotal;
      if (couponDiscount < 0) couponDiscount = 0;
      appliedCoupon = { id: cSnap.docs[0].id, code: couponCode, discount: couponDiscount };
    }
    let rewardDiscount = 0;
    let appliedReward = null;
    let rewardProfRef = null;
    let rewardRequired = 0;
    let rewardDesc = "";
    const rewardId = sanitizeId(body.rewardId, 64);
    if (rewardId && !authedUid) {
      return res.status(401).json({ error: "Autenticacao necessaria para resgatar fidelidade" });
    }
    if (rewardId) {
      const rulesSnap = await db.collection("loyalty_rules").where("restaurantId", "==", restaurantIdClean).get();
      const rule = rulesSnap.docs.map((d) => d.data()).find((r) => r.id === rewardId || r.description === rewardId);
      if (!rule) return res.status(400).json({ error: "recompensa invalida" });
      rewardRequired = toNumber(rule.pointsRequired);
      rewardDesc = String(rule.description || "");
      const loyaltyCol = db.collection("loyalty_profiles");
      const customerId = authedUid;
      const profSnap = await loyaltyCol.where("restaurantId", "==", restaurantIdClean).where("customerId", "==", customerId).limit(1).get();
      const balance = profSnap && !profSnap.empty ? toNumber(profSnap.docs[0].data().pointsBalance) : 0;
      if (balance < rewardRequired) {
        return res.status(400).json({ error: "pontos insuficientes", balance, required: rewardRequired });
      }
      if (rule.type === "discount_percent") {
        rewardDiscount = subtotal * toNumber(rule.value) / 100;
      } else if (rule.type === "free_product") {
        const pSnap = await db.collection("products").doc(sanitizeId(rule.value, 64)).get();
        if (!pSnap.exists) return res.status(400).json({ error: "recompensa invalida" });
        rewardDiscount = toNumber(pSnap.data().price);
        for (const it of items) {
          if (it.productId === sanitizeId(rule.value, 64)) it.unitPrice = 0;
        }
        const newSubtotal = items.reduce((s, it) => s + it.unitPrice * it.quantity, 0);
        subtotal = newSubtotal;
      }
      if (rewardDiscount > subtotal) rewardDiscount = subtotal;
      if (rewardDiscount < 0) rewardDiscount = 0;
      appliedReward = { id: rewardId, pointsRequired: rewardRequired, pointsDebited: rewardRequired };
      rewardProfRef = profSnap && !profSnap.empty ? profSnap.docs[0].ref : null;
    }
    const parseFeeConfig = (raw) => {
      if (!raw || typeof raw !== "object") return null;
      const obj = raw;
      const byHood = Array.isArray(obj.feeByNeighborhood) ? obj.feeByNeighborhood.map((n) => ({ neighborhood: sanitizeString(n.neighborhood, 80), fee: toNumber(n.fee) })).filter((n) => !!n.neighborhood) : [];
      return { fee: toNumber(obj.fee), feeByNeighborhood: byHood };
    };
    let feeConfig = parseFeeConfig(restaurant.deliverySettings);
    if (!feeConfig) {
      const dsSnap = await db.collection("deliverySettings").doc(restaurantIdClean).get();
      if (dsSnap.exists) feeConfig = parseFeeConfig(dsSnap.data());
    }
    let deliveryFee = 0;
    if (type === "delivery") {
      const requestedNeighborhood = sanitizeString(body.neighborhood, 80);
      const matched = feeConfig?.feeByNeighborhood.find((n) => n.neighborhood === requestedNeighborhood);
      deliveryFee = matched ? matched.fee : feeConfig ? feeConfig.fee : toNumber(body.deliveryFee);
      deliveryFee = Math.min(Math.max(deliveryFee, 0), 500);
    }
    const tip = Math.min(toNumber(body.tip), 500);
    const caixinha = Math.min(toNumber(body.meuOvoCaixinha), 500);
    const donationAmount = Math.min(toNumber(body.donationAmount), 1e3);
    const total = Math.max(0, Math.max(0, subtotal - rewardDiscount - couponDiscount) + deliveryFee + tip + caixinha + donationAmount);
    const uid = authedUid;
    const orderRef = db.collection("orders").doc();
    const orderDoc = {
      restaurantId: restaurantIdClean,
      userId: uid,
      customerName,
      customerPhone: customerPhone || "N/A",
      type,
      address: type === "delivery" ? sanitizeString(body.deliveryAddress, 200) || null : null,
      neighborhood: type === "delivery" ? sanitizeString(body.neighborhood, 80) || null : null,
      tableNumber: body.tableNumber != null ? String(body.tableNumber).slice(0, 20) : null,
      items,
      subtotal,
      deliveryFee,
      tip,
      meuOvoCaixinha: caixinha,
      donationAmount,
      rewardDiscount,
      couponDiscount,
      discountAmount: rewardDiscount + couponDiscount,
      appliedReward,
      appliedCoupon,
      total,
      status: "received",
      paymentMethod,
      paymentStatus: "pending",
      observations: sanitizeString(body.observations, 300),
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      createdBy: "api"
    };
    if (couponCode) orderDoc.couponCode = couponCode;
    for (const k of Object.keys(orderDoc)) {
      if (orderDoc[k] === void 0) orderDoc[k] = null;
    }
    const couponRef = appliedCoupon ? db.collection("coupons").doc(appliedCoupon.id) : null;
    const plRef = authedUid ? db.collection("platform_loyalty").doc(authedUid) : null;
    await db.runTransaction(async (t) => {
      const cSnap = couponRef ? await t.get(couponRef) : null;
      const pSnap = appliedReward && rewardProfRef ? await t.get(rewardProfRef) : null;
      const plSnap = plRef ? await t.get(plRef) : null;
      if (couponRef && cSnap) {
        if (!cSnap.exists) throw new Error("cupom nao encontrado");
        const c = cSnap.data() || {};
        const used = toNumber(c.usageCount);
        const limit = c.usageLimit == null ? Infinity : toNumber(c.usageLimit);
        if (c.isActive !== true || used >= limit) throw new Error("cupom esgotado");
        t.set(couponRef, { usageCount: FieldValue.increment(1) }, { merge: true });
      }
      if (appliedReward && rewardProfRef && pSnap) {
        const cur = pSnap.exists ? toNumber((pSnap.data() || {}).pointsBalance) : 0;
        if (cur < rewardRequired) throw new Error("pontos insuficientes");
        t.set(rewardProfRef, {
          pointsBalance: cur - rewardRequired,
          history: FieldValue.arrayUnion({
            type: "redeem",
            points: -rewardRequired,
            description: `Resgate: ${rewardDesc}`,
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          })
        }, { merge: true });
      }
      t.set(orderRef, orderDoc);
      if (plRef && plSnap) {
        const pts = Math.floor(toNumber(orderDoc.total));
        if (pts > 0) {
          const d = plSnap.data() || {};
          const hist = Array.isArray(d.pointsHistory) ? d.pointsHistory : [];
          const alreadyAwarded = hist.some((h) => h && h.orderId === orderRef.id);
          if (!alreadyAwarded) {
            const curTotal = toNumber(d.totalPoints);
            const curLifetime = toNumber(d.lifetimePoints);
            const orderTotalNum = typeof orderDoc.total === "number" ? orderDoc.total : 0;
            t.set(plRef, {
              userId: authedUid,
              totalPoints: curTotal + pts,
              lifetimePoints: curLifetime + pts,
              pointsHistory: [
                ...hist,
                { amount: pts, type: "earn", description: `Pedido de R$ ${orderTotalNum.toFixed(2)}`, createdAt: (/* @__PURE__ */ new Date()).toISOString(), orderId: orderRef.id }
              ].slice(-100),
              updatedAt: (/* @__PURE__ */ new Date()).toISOString()
            }, { merge: true });
          }
        }
      }
    });
    let loyalty = null;
    if (authedUid) {
      try {
        loyalty = await awardLoyaltyAfterOrder(db, authedUid, {
          orderId: orderRef.id,
          total,
          donationAmount,
          paymentMethod
        });
      } catch (e) {
        console.error("[Orders] Loyalty award failed:", e);
      }
    }
    res.status(201).json({
      id: orderRef.id,
      total,
      subtotal,
      rewardDiscount,
      couponDiscount,
      deliveryFee,
      loyalty
    });
  } catch (error) {
    console.error("[Orders] Error:", error);
    res.status(500).json({ error: "Internal error" });
  }
});
app.post("/api/newsletter/subscribe", rateLimit(5, 6e4, "newsletter"), async (req, res) => {
  const email = sanitizeString(req.body.email, 254);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "Valid email is required" });
  }
  try {
    if (firebaseAdminInitialized) {
      const db = adminDb();
      const subRef = db.collection("newsletter_subscribers").doc(email.toLowerCase());
      const existing = await subRef.get();
      if (!existing.exists) {
        await subRef.set({
          email: email.toLowerCase(),
          subscribedAt: (/* @__PURE__ */ new Date()).toISOString()
        });
      }
    }
    res.json({ success: true, message: "Subscribed successfully!" });
  } catch (error) {
    console.error("Newsletter error:", error);
    res.status(500).json({ error: "Subscription failed" });
  }
});
app.get("/api/account/export", requireAuth, async (req, res) => {
  if (!firebaseAdminInitialized) {
    return res.status(503).json({ error: "Service unavailable" });
  }
  try {
    const uid = req.auth.uid;
    const db = adminDb();
    const userDoc = await db.collection("users").doc(uid).get();
    const ordersSnapshot = await db.collection("orders").where("userId", "==", uid).limit(500).get();
    const orders = ordersSnapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
    const loyaltySnapshot = await db.collection("loyalty_profiles").where("customerId", "==", uid).limit(100).get();
    const loyalty = loyaltySnapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
    const [streakDoc, achievementsDoc, platformLoyaltyDoc, userStatsDoc] = await Promise.all([
      db.collection("streaks").doc(uid).get(),
      db.collection("achievements").doc(uid).get(),
      db.collection("platform_loyalty").doc(uid).get(),
      db.collection("user_stats").doc(uid).get()
    ]);
    const data = {
      exportedAt: (/* @__PURE__ */ new Date()).toISOString(),
      profile: userDoc.exists ? userDoc.data() : null,
      orders,
      loyalty,
      streak: streakDoc.exists ? streakDoc.data() : null,
      achievements: achievementsDoc.exists ? achievementsDoc.data() : null,
      platformLoyalty: platformLoyaltyDoc.exists ? platformLoyaltyDoc.data() : null,
      loyaltyStats: userStatsDoc.exists ? userStatsDoc.data() : null
    };
    res.setHeader("Content-Disposition", 'attachment; filename="meu-ovo-dados.json"');
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.json(data);
  } catch (error) {
    console.error("[Account Export] Error:", error);
    res.status(500).json({ error: "Failed to export data" });
  }
});
app.delete("/api/account/data", requireAuth, async (req, res) => {
  if (!firebaseAdminInitialized) {
    return res.status(503).json({ error: "Service unavailable" });
  }
  try {
    const uid = req.auth.uid;
    const db = adminDb();
    const userRef = db.collection("users").doc(uid);
    let batch = db.batch();
    let batchCount = 0;
    const commitBatch = async () => {
      if (batchCount === 0) return;
      await batch.commit();
      batch = db.batch();
      batchCount = 0;
    };
    const queueDelete = async (ref) => {
      batch.delete(ref);
      batchCount++;
      if (batchCount >= 450) await commitBatch();
    };
    await queueDelete(userRef);
    const deleteWhere = async (collectionName, field, limit = 200) => {
      let cursor = null;
      for (; ; ) {
        let q = db.collection(collectionName).where(field, "==", uid).limit(limit);
        if (cursor) q = q.startAfter(cursor);
        const snap = await q.get();
        if (snap.empty) break;
        for (const d of snap.docs) {
          await queueDelete(d.ref);
        }
        cursor = snap.docs[snap.docs.length - 1];
        if (snap.docs.length < limit) break;
      }
    };
    await deleteWhere("orders", "userId");
    await deleteWhere("loyalty_profiles", "customerId");
    await deleteWhere("dish_ratings", "userId");
    await deleteWhere("ovos_de_ouro_votes", "userId");
    for (const collectionName of ["platform_loyalty", "streaks", "achievements", "user_stats"]) {
      await queueDelete(db.collection(collectionName).doc(uid));
    }
    await commitBatch();
    try {
      await getAuth().deleteUser(uid);
    } catch (authErr) {
      if (!authErr?.errorInfo?.code?.includes("auth/user-not-found")) {
        console.error("[Account Delete] deleteUser error:", authErr);
      }
    }
    res.json({ success: true, message: "Account data deleted" });
  } catch (error) {
    console.error("[Account Delete] Error:", error);
    res.status(500).json({ error: "Failed to delete account data" });
  }
});
app.post("/api/whatsapp/webhook", async (req, res) => {
  try {
    if (!firebaseAdminInitialized) {
      return res.status(503).json({ success: false, message: "Service unavailable" });
    }
    const webhookSecret = process.env.WEBHOOK_SECRET;
    if (!webhookSecret) {
      console.error("[WhatsApp Webhook] WEBHOOK_SECRET not configured");
      return res.status(500).json({ success: false, message: "Server not configured" });
    }
    const authHeader = req.headers["x-webhook-secret"] || req.headers["x-hub-signature-256"] || "";
    if (!authHeader || !safeEqual(authHeader, webhookSecret)) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    const db = adminDb();
    const result = await handleWebhook(ai, db, req.body);
    res.json(result);
  } catch (error) {
    console.error("[WhatsApp Webhook] Error:", error);
    res.status(500).json({ success: false, message: "Internal error" });
  }
});
app.get("/api/order/:id/status", async (req, res) => {
  try {
    if (!firebaseAdminInitialized) {
      return res.status(503).json({ error: "Service unavailable" });
    }
    const { id } = req.params;
    if (!id || id.length < 8 || id.length > 64) {
      return res.status(400).json({ error: "invalid_order_id" });
    }
    const db = adminDb();
    const orderDoc = await db.collection("orders").doc(id).get();
    if (!orderDoc.exists) {
      return res.status(404).json({ error: "order_not_found" });
    }
    const o = orderDoc.data();
    res.json({
      id,
      status: o?.status || "received",
      createdAt: o?.createdAt || null,
      updatedAt: o?.updatedAt || null,
      type: o?.type === "delivery" || o?.type === "pickup" ? o.type : "pickup",
      paymentMethod: typeof o?.paymentMethod === "string" ? o.paymentMethod : "pix",
      total: typeof o?.total === "number" ? o.total : 0,
      items: Array.isArray(o?.items) ? o.items.map((item) => ({
        productName: item?.productName || item?.name || "",
        quantity: typeof item?.quantity === "number" ? item.quantity : 0,
        unitPrice: typeof item?.unitPrice === "number" ? item.unitPrice : 0,
        additionals: Array.isArray(item?.additionals) ? item.additionals.filter((a) => a).map((a) => typeof a === "string" ? a : a.name || "") : []
      })) : []
    });
  } catch (error) {
    console.error("[Order Status] Error:", error);
    res.status(500).json({ error: "Internal error" });
  }
});
app.post("/api/platform-loyalty/redeem", requireAuth, async (req, res) => {
  if (!firebaseAdminInitialized) {
    return res.status(503).json({ error: "Service unavailable" });
  }
  const uid = req.auth.uid;
  const pts = Math.floor(toNumber((req.body || {}).pointsToRedeem));
  if (pts < 100) return res.status(400).json({ error: "Minimo 100 pontos" });
  try {
    const db = adminDb();
    const ref = db.collection("platform_loyalty").doc(uid);
    await db.runTransaction(async (t) => {
      const s = await t.get(ref);
      const d = s.data() || {};
      const cur = toNumber(d.totalPoints);
      if (cur < pts) throw new Error("pontos insuficientes");
      const hist = Array.isArray(d.pointsHistory) ? d.pointsHistory : [];
      t.set(ref, {
        totalPoints: cur - pts,
        pointsHistory: [
          ...hist,
          { amount: -pts, type: "redeem", description: `Resgate: R$ ${(Math.floor(pts / 20) / 100).toFixed(2)} de desconto`, createdAt: (/* @__PURE__ */ new Date()).toISOString() }
        ].slice(-100),
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      }, { merge: true });
    });
    res.json({ pointsUsed: pts, discount: Math.floor(pts / 20) });
  } catch (e) {
    const insufficient = e?.message === "pontos insuficientes";
    res.status(insufficient ? 400 : 500).json({ error: insufficient ? "pontos insuficientes" : "Failed to redeem" });
  }
});
app.post("/api/order/:id/payment-confirm", requireAuth, async (req, res) => {
  try {
    if (!firebaseAdminInitialized) {
      return res.status(503).json({ error: "Service unavailable" });
    }
    const { id } = req.params;
    if (!id || id.length < 8 || id.length > 64) {
      return res.status(400).json({ error: "invalid_order_id" });
    }
    const uid = req.auth.uid;
    const db = adminDb();
    const orderRef = db.collection("orders").doc(id);
    const orderDoc = await orderRef.get();
    if (!orderDoc.exists) {
      return res.status(404).json({ error: "order_not_found" });
    }
    const data = orderDoc.data() || {};
    if (data.userId !== uid) {
      return res.status(403).json({ error: "Forbidden" });
    }
    if (data.paymentStatus === "paid" || data.paymentStatus === "awaiting_confirmation") {
      return res.json({ ok: true, paymentStatus: data.paymentStatus });
    }
    await orderRef.update({
      paymentStatus: "awaiting_confirmation",
      paymentConfirmedAt: (/* @__PURE__ */ new Date()).toISOString(),
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    res.json({ ok: true, paymentStatus: "awaiting_confirmation" });
  } catch (error) {
    console.error("[Payment Confirm] Error:", error);
    res.status(500).json({ error: "Internal error" });
  }
});
var distPath = path.join(process.cwd(), "dist");
app.use((req, res, next) => {
  if (/(^|\/)(server\.cjs|api\/index\.js)$/i.test(req.path) || /\.(cjs|map)$/i.test(req.path) || /(^|\/)\.[^/]+/.test(req.path)) {
    return res.status(404).end();
  }
  next();
});
app.use(express.static(distPath, { dotfiles: "deny", index: "index.html" }));
app.get("*", (req, res) => {
  res.sendFile(path.join(distPath, "index.html"));
});
app.use((err, req, res, next) => {
  void next;
  console.error("[API Error]", err?.message || err);
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (res.headersSent) return;
  res.status(status).json({ error: status >= 500 ? "Internal server error" : "Invalid request" });
});
var api_default = app;
export {
  api_default as default
};
