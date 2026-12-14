import express from "express";
import path from "path";
import dotenv from "dotenv";
import cors from "cors";
import helmet from "helmet";
import { timingSafeEqual } from "crypto";

dotenv.config();

import { GoogleGenAI, Type } from "@google/genai";
import { initializeApp as initAdminApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore, FieldValue, type DocumentReference, type Firestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { handleWebhook } from '../src/lib/whatsappWebhook.ts';

// O client usa o Firestore NAO-DEFAULT (ver src/lib/firebase.ts). No
// firebase-admin o databaseId e o TERCEIRO argumento de getFirestore â€” nao
// faz parte das settings. Passar nas settings e silenciosamente ignorado.
const FIRESTORE_DATABASE_ID = 'ai-studio-83caa59a-5170-443b-82b8-5354c3a71e8b';
function adminDb() {
  return getFirestore(getApps()[0]!, FIRESTORE_DATABASE_ID);
}

// Initialize Firebase Admin SDK
let firebaseAdminInitialized = false;
const serviceAccountKey = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
if (serviceAccountKey) {
  try {
    const serviceAccount = JSON.parse(Buffer.from(serviceAccountKey, 'base64').toString('utf-8'));
    initAdminApp({ credential: cert(serviceAccount) });
    firebaseAdminInitialized = true;
    console.log('[Vercel API] Firebase Admin SDK initialized');
  } catch (e) {
    console.warn('[Vercel API] Failed to initialize Firebase Admin SDK:', e);
  }
} else {
  console.log('[Vercel API] FIREBASE_SERVICE_ACCOUNT_KEY not set');
}

// â”€â”€â”€ Env Validation â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const requiredEnv = ['GEMINI_API_KEY', 'APP_URL'];
const optionalEnv = ['API_SECRET_KEY', 'WEBHOOK_SECRET', 'FIREBASE_SERVICE_ACCOUNT_KEY', 'VITE_PLATFORM_PIX_KEY', 'VITE_SENTRY_DSN'];
const missingRequired = requiredEnv.filter(v => !process.env[v]);
const missingOptional = optionalEnv.filter(v => !process.env[v]);
if (missingRequired.length > 0) {
  console.error(`[ENV] CRITICAL: Missing required vars: ${missingRequired.join(', ')}`);
}
if (missingOptional.length > 0) {
  console.warn(`[ENV] Optional vars not set: ${missingOptional.join(', ')}`);
}
if (missingRequired.length === 0) {
  console.log('[ENV] All required variables loaded');
}

const app = express();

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
      formAction: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));
app.use(cors({
  origin: process.env.APP_URL || 'http://localhost:3000',
  methods: ['GET', 'POST', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key'],
}));
app.use(express.json({ limit: '1mb' }));

// Simple in-memory rate limiter with periodic cleanup
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const CLEANUP_INTERVAL = 5 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitMap.entries()) {
    if (now > entry.resetAt) rateLimitMap.delete(key);
  }
}, CLEANUP_INTERVAL);
function rateLimit(maxRequests: number, windowMs: number, scope = 'global') {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const rawIp = req.ip || req.socket.remoteAddress || 'unknown';
    const key = scope + ':' + rawIp.replace(/^::ffff:/, '');
    const now = Date.now();
    const entry = rateLimitMap.get(key);
    if (!entry || now > entry.resetAt) {
      rateLimitMap.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (entry.count >= maxRequests) {
      return res.status(429).json({ error: 'Too many requests. Try again later.' });
    }
    entry.count++;
    next();
  };
}

// API key authentication for AI/costly endpoints
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
function requireApiKey(req: express.Request, res: express.Response, next: express.NextFunction) {
  const apiKey = (req.headers['x-api-key'] as string) || '';
  const validKey = process.env.API_SECRET_KEY;
  if (!validKey) {
    return res.status(500).json({ error: 'Server misconfigured' });
  }
  if (!safeEqual(apiKey, validKey)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// Firebase ID token authentication for protected endpoints
async function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (!firebaseAdminInitialized) {
    return res.status(503).json({ error: 'Service unavailable: authentication not configured' });
  }
  try {
    const decoded = await getAuth().verifyIdToken(token);
    (req as express.Request & { auth?: { uid: string } }).auth = { uid: decoded.uid };
    next();
  } catch (error) {
    console.error('[Auth] Invalid token:', error);
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// Health check (no rate limit) â€” verifies real DB connectivity
app.get('/api/health', async (_req, res) => {
  const base = {
    timestamp: new Date().toISOString(),
  };
  if (!firebaseAdminInitialized) {
    return res.status(503).json({ ...base, status: 'degraded', db: 'not_initialized' });
  }
  try {
    await adminDb().collection('restaurants').limit(1).get();
    res.json({ ...base, status: 'ok', db: 'ok' });
  } catch (error) {
    console.error('[Health] DB check failed:', error);
    res.status(503).json({ ...base, status: 'degraded', db: 'error' });
  }
});

// Scheduled self-check (Vercel Cron). No rate limit.
// Vercel envia `Authorization: Bearer <CRON_SECRET>` automaticamente.
app.get('/api/cron/health', async (req, res) => {
  const expected = process.env.CRON_SECRET || process.env.API_SECRET_KEY;
  const provided = req.headers.authorization || '';
  if (!expected || !safeEqual(provided, `Bearer ${expected}`)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  try {
    if (!firebaseAdminInitialized) {
      return res.status(503).json({ status: 'degraded', db: 'not_initialized' });
    }
    const db = adminDb();
    let ok = true;
    try {
      await db.collection('restaurants').limit(1).get();
    } catch (e) {
      ok = false;
      console.error('[Cron] DB check failed:', e);
    }
    const status = ok ? 'ok' : 'down';
    const now = new Date().toISOString();
    const currentRef = db.collection('system_health').doc('current');
    let previous: string | null = null;
    try {
      previous = ((await currentRef.get()).data() as { status?: string } | undefined)?.status ?? null;
    } catch { /* first run */ }
    await currentRef.set({ status, ts: now });
    if (!ok || previous !== status) {
      await db.collection('system_checks').add({
        status,
        ts: now,
        env: process.env.VERCEL_ENV || 'development',
        region: process.env.VERCEL_REGION || undefined,
      });
    }
    res.json({ ok, status, ts: now });
  } catch (error) {
    console.error('[Cron] Error:', error);
    res.status(500).json({ status: 'error' });
  }
});

// Apply rate limiting to all /api routes
app.use('/api', rateLimit(30, 60000)); // 30 requests per minute per IP

// Input sanitization helpers
const MAX_STRING_LEN = 500;
function sanitizeString(input: unknown, maxLen = MAX_STRING_LEN): string {
  if (typeof input !== 'string') return '';
  return input.trim().slice(0, maxLen);
}
// Usado para ids que viram nome de documento/coleÃ§Ã£o: nao aceita '.', '/'
// nem string vazia, senao o cliente apontaria para outro documento.
function sanitizeId(input: unknown, maxLen = 64): string | null {
  if (typeof input !== 'string') return null;
  const v = input.trim().slice(0, maxLen);
  return v && !v.includes('/') && !v.includes('.') ? v : null;
}
const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'];
function isAllowedMimeType(mt: string): boolean {
  return ALLOWED_MIME_TYPES.includes(mt);
}

// Validate redirect URLs to prevent open redirects
function isSafeRedirect(url: string): boolean {
  if (!url) return false;
  return url.startsWith('/') && !url.startsWith('//') && !url.includes('://');
}

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
});

// Blog and newsletter are now public (requireApiKey removed to match frontend behavior)

app.post("/api/ai/parse-menu", requireAuth, async (req, res) => {
  const { fileData, mimeType } = req.body;
  if (!fileData || !mimeType) {
    return res.status(400).json({ error: "fileData and mimeType are required" });
  }
  if (!isAllowedMimeType(mimeType)) {
    return res.status(400).json({ error: "Invalid mimeType" });
  }
  try {
    const filePart = { inlineData: { mimeType, data: sanitizeString(fileData, 2000000) } };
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
  } catch (error: any) {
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
    const prompt = `VocÃª Ã© um especialista em gastronomia e consultor de restaurantes. Gere um cardÃ¡pio digital profissional para um restaurante de culinÃ¡ria "${cuisine}" chamado "${restaurantName}"${slogan ? ` com o slogan "${slogan}"` : ''}.
O cardÃ¡pio deve conter 3 a 4 categorias lÃ³gicas (ex: Entradas, Pratos Principais, Bebidas, Sobremesas).
Cada categoria deve ter de 3 a 5 produtos realistas e atraentes.
As descriÃ§Ãµes devem ser curtas e vender bem o prato.
Os preÃ§os devem ser em Reais (BRL), condizentes com o tipo de culinÃ¡ria.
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
  } catch (error: any) {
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
    const systemInstruction = `VocÃª Ã© um chef de cozinha profissional e criativo. Gere um novo produto inovador e realista para a categoria de cardÃ¡pio "${categoryName}" de um estabelecimento gourmet.
${userPrompt ? `O usuÃ¡rio sugeriu como base: "${userPrompt}"` : 'Crie um prato especial delicioso, premium e popular que se destaque no cardÃ¡pio.'}
O preÃ§o deve ser um valor numÃ©rico realista em Reais (BRL), sem o sÃ­mbolo R$, exemplo: 35.90.
O tempo de preparo deve ser um nÃºmero inteiro em minutos correspondente Ã  preparaÃ§Ã£o realista do item, exemplo: 15.
A descriÃ§Ã£o deve ser muito apetitosa, curta e atraente para o cliente final.
Selecione ou crie tambÃ©m uma URL de imagem pÃºblica real (Unsplash ou Pexels) condizente com este prato especÃ­fico e categoria. Ex: Se for uma sobremesa, que seja uma foto de sobremesa do Unsplash.`;

    const response = await ai.models.generateContent({
      model: "gemini-3.1-flash-lite",
      contents: "Gere um prato/produto para o cardÃ¡pio.",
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
  } catch (error: any) {
    console.error("AI Product generation error:", error?.message || error);
    res.status(500).json({ error: "AI generation failed" });
  }
});

let blogCache: { data: any; expiresAt: number } | null = null;
const BLOG_CACHE_TTL_MS = 10 * 60 * 1000;
app.get("/api/blog/news", rateLimit(10, 60000, 'blog'), async (req, res) => {
  try {
    if (blogCache && Date.now() < blogCache.expiresAt) {
      return res.json(blogCache.data);
    }
    const response = await ai.models.generateContent({
      model: "gemini-3.1-flash-lite",
      contents: "Resuma as 3 Ãºltimas notÃ­cias de cada um destes sites para um blog de foodservice. Foque no que Ã© relevante para donos de restaurantes. Extraia tÃ­tulos, um breve resumo, links (estimados se nÃ£o puder ler) e tente descrever uma imagem que acompanharia a notÃ­cia.\n\nSites:\n1. https://sp.abrasel.com.br/noticias/\n2. https://anrbrasil.org.br/noticias/\n3. https://mercadoeconsumo.com.br/category/foodservice/",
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

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
// CRIAÃ‡ÃƒO DE PEDIDO AUTORITATIVA
// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
// O pedido NÃƒO pode ser escrito direto pelo cliente: se o `total` e os
// `unitPrice` viessem do navegador, um pedido de total 0 seria aceito e o
// restaurante veria isso no painel e no WhatsApp. Aqui o servidor:
//   - lÃª o preÃ§o real de cada produto no catÃ¡logo (ignora o que o cliente mandou)
//   - confere o cupom contra a coleÃ§Ã£o coupons
//   - confere e debita o saldo de fidelidade
//   - recalcula o total e grava com o Admin SDK
//
// Guest checkout continua funcionando (o app nÃ£o exige login), porque preÃ§o
// autoritativo Ã© outra coisa que autenticaÃ§Ã£o.

type IncomingItem = {
  productId?: unknown;
  quantity?: unknown;
  selectedOptions?: unknown;
};

function normalizePhone(v: unknown): string {
  return typeof v === 'string' ? v.replace(/\D/g, '') : '';
}

function toNumber(v: unknown): number {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

const STREAK_MILESTONES = [3, 7, 14, 30];

// Mesmo calendario do cliente (America/Sao_Paulo), nao o UTC do servidor.
function brazilDate(offsetDays = 0): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' })
    .format(new Date(Date.now() + offsetDays * 86_400_000));
}

type LoyaltyOrderInput = {
  orderId: string;
  total: number;
  donationAmount: number;
  paymentMethod: string;
};

function computeAchievementIds(stats: {
  orderCount: number;
  streakDays: number;
  totalDonated: number;
  totalSpent: number;
  favoriteCount: number;
  hasPix: boolean;
}): string[] {
  const ids: string[] = [];
  if (stats.orderCount >= 1) ids.push('first_order');
  if (stats.orderCount >= 5) ids.push('five_orders');
  if (stats.orderCount >= 10) ids.push('ten_orders');
  if (stats.streakDays >= 3) ids.push('streak_3');
  if (stats.streakDays >= 7) ids.push('streak_7');
  if (stats.totalDonated > 0) ids.push('donation');
  if (stats.totalDonated >= 50) ids.push('big_donor');
  if (stats.hasPix) ids.push('pix_payment');
  if (stats.favoriteCount >= 5) ids.push('favorites_5');
  if (stats.totalSpent >= 500) ids.push('big_spender');
  return ids;
}

/**
 * Concede streak + achievements no servidor (Admin SDK), depois do pedido.
 * Nunca confia em stats enviados pelo navegador. Idempotente por orderId.
 */
async function awardLoyaltyAfterOrder(
  db: Firestore,
  uid: string,
  order: LoyaltyOrderInput,
): Promise<{ currentStreak: number; milestoneDays: number; newAchievements: string[] }> {
  const streakRef = db.collection('streaks').doc(uid);
  const today = brazilDate();
  const yesterday = brazilDate(-1);
  let currentStreak = 0;
  let milestoneDays = 0;

  await db.runTransaction(async (t) => {
    const snap = await t.get(streakRef);
    const s = (snap.data() || {}) as Record<string, unknown>;
    const last = typeof s.lastOrderDate === 'string' ? s.lastOrderDate : '';
    currentStreak = toNumber(s.currentStreak);
    if (last !== today) {
      currentStreak = last === yesterday ? currentStreak + 1 : 1;
      const longest = Math.max(currentStreak, toNumber(s.longestStreak));
      const history = Array.isArray(s.streakHistory)
        ? (s.streakHistory as unknown[]).filter((d): d is string => typeof d === 'string')
        : [];
      t.set(streakRef, {
        currentStreak,
        longestStreak: longest,
        lastOrderDate: today,
        streakHistory: [...history.filter((d) => d !== today), today].slice(-90),
      }, { merge: true });
      // So avisa milestone quando a sequencia realmente avancou hoje.
      if (STREAK_MILESTONES.includes(currentStreak)) milestoneDays = currentStreak;
    }
  });

  const statsRef = db.collection('user_stats').doc(uid);
  const achievementsRef = db.collection('achievements').doc(uid);
  const userSnap = await db.collection('users').doc(uid).get();
  const userFavorites = (userSnap.data() || {}).favorites;
  const favoriteCount = Array.isArray(userFavorites) ? userFavorites.length : 0;
  let newAchievements: string[] = [];

  await db.runTransaction(async (t) => {
    const statsSnap = await t.get(statsRef);
    const achievementsSnap = await t.get(achievementsRef);
    const stats = (statsSnap.data() || {}) as Record<string, unknown>;
    const processed = Array.isArray(stats.processedOrderIds)
      ? (stats.processedOrderIds as unknown[]).filter((id): id is string => typeof id === 'string')
      : [];

    // Idempotencia: um pedido so conta uma vez, mesmo com retry.
    if (processed.includes(order.orderId)) return;

    const nextStats = {
      orderCount: toNumber(stats.orderCount) + 1,
      streakDays: currentStreak,
      totalDonated: toNumber(stats.totalDonated) + order.donationAmount,
      totalSpent: toNumber(stats.totalSpent) + order.total,
      favoriteCount,
      hasPix: stats.hasPix === true || order.paymentMethod === 'pix',
    };
    const prevUnlockedRaw = (achievementsSnap.data() || {}).unlocked;
    const prevUnlocked = Array.isArray(prevUnlockedRaw)
      ? (prevUnlockedRaw as unknown[]).filter((id): id is string => typeof id === 'string')
      : [];
    newAchievements = computeAchievementIds(nextStats).filter((id) => !prevUnlocked.includes(id));

    t.set(statsRef, {
      ...nextStats,
      processedOrderIds: [...processed, order.orderId].slice(-200),
      updatedAt: new Date().toISOString(),
    }, { merge: true });
    t.set(achievementsRef, {
      unlocked: [...prevUnlocked, ...newAchievements],
      lastChecked: new Date().toISOString(),
    }, { merge: true });
  });

  return { currentStreak, milestoneDays, newAchievements };
}

// Rate limit simples por IP (o endpoint Ã© pÃºblico por causa do guest checkout).
const orderHits = new Map<string, number[]>();
const ORDER_WINDOW_MS = 60_000;
const ORDER_MAX_PER_WINDOW = 12;

function orderRateLimited(ip: string): boolean {
  const now = Date.now();
  const hits = (orderHits.get(ip) || []).filter((t) => now - t < ORDER_WINDOW_MS);
  hits.push(now);
  orderHits.set(ip, hits);
  if (orderHits.size > 5000) orderHits.clear(); // evita crescimento sem limite
  return hits.length > ORDER_MAX_PER_WINDOW;
}

app.post('/api/orders', async (req, res) => {
  if (!firebaseAdminInitialized) {
    return res.status(503).json({ error: 'Service unavailable' });
  }

  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  if (orderRateLimited(ip)) {
    return res.status(429).json({ error: 'too_many_orders', message: 'Muitos pedidos seguidos. Tente de novo em instantes.' });
  }

  // Guest checkout continua permitido, mas se houver Bearer token ele Ã© verificado
  // e o pedido fica vinculado ao usuÃ¡rio (userId) â€” sem confiar em id vindo do body.
  let authedUid: string | null = null;
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ') && authHeader.slice(7)) {
    try {
      const decoded = await getAuth().verifyIdToken(authHeader.slice(7));
      authedUid = decoded.uid;
      (req as express.Request & { auth?: { uid: string } }).auth = { uid: decoded.uid };
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
  }

  try {
    const body = req.body || {};
    const restaurantIdClean = sanitizeId(body.restaurantId, 64);
    const customerName = sanitizeString(body.customerName, 100);
    const customerPhone = normalizePhone(body.customerPhone);
    const type = ['delivery', 'pickup', 'table', 'dine-in'].includes(String(body.type)) ? String(body.type) : 'pickup';
    const paymentMethod = ['pix', 'cash', 'card-on-delivery', 'on-site', 'credit', 'debit', 'voucher']
      .includes(String(body.paymentMethod)) ? String(body.paymentMethod) : 'pix';

    if (!restaurantIdClean) return res.status(400).json({ error: 'restaurantId invalido' });
    if (!customerName) return res.status(400).json({ error: 'nome obrigatorio' });
    if (customerPhone.length < 8 && customerPhone !== 'N/A') {
      return res.status(400).json({ error: 'telefone invalido' });
    }

    const rawItems = Array.isArray(body.items) ? (body.items as IncomingItem[]) : [];
    if (rawItems.length === 0 || rawItems.length > 40) {
      return res.status(400).json({ error: 'carrinho invalido' });
    }

    const db = adminDb();

    // â”€â”€ Restaurante â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const restSnap = await db.collection('restaurants').doc(restaurantIdClean).get();
    if (!restSnap.exists) return res.status(404).json({ error: 'restaurante nao encontrado' });
    const restaurant = restSnap.data() || {};

    // â”€â”€ PreÃ§o real: busca cada produto no catÃ¡logo â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const ids = [...new Set(rawItems
      .map((i) => sanitizeId(i.productId, 64))
      .filter((x): x is string => !!x))];
    if (ids.length !== rawItems.length) {
      return res.status(400).json({ error: 'item invalido' });
    }

    const prodSnaps = await Promise.all(ids.map((id) => db.collection('products').doc(id).get()));
    const priceById = new Map<string, number>();
    for (let i = 0; i < ids.length; i++) {
      const s = prodSnaps[i];
      if (!s.exists) return res.status(400).json({ error: 'produto inexistente' });
      const p = s.data() || {};
      if (p.restaurantId !== restaurantIdClean) {
        return res.status(400).json({ error: 'produto de outro restaurante' });
      }
      if (p.isActive === false || p.isAvailable === false) {
        return res.status(400).json({ error: 'produto indisponivel' });
      }
      // Mesmo criterio do client: promocao tem precedencia.
      const unit = p.onPromotion && p.promotionPrice ? toNumber(p.promotionPrice) : toNumber(p.price);
      if (unit <= 0) return res.status(400).json({ error: 'produto sem preco valido' });
      priceById.set(ids[i], unit);
    }

    // â”€â”€ Monta os itens com preÃ§o do servidor â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const items: Record<string, unknown>[] = [];
    let subtotal = 0;
    for (const raw of rawItems) {
      const pid = sanitizeId(raw.productId, 64)!;
      const qty = Math.floor(toNumber(raw.quantity));
      if (qty < 1 || qty > 99) return res.status(400).json({ error: 'quantidade invalida' });
      const unit = priceById.get(pid)!;
      const total = unit * qty;
      subtotal += total;
      const prod = (prodSnaps[ids.indexOf(pid)].data() || {}) as Record<string, unknown>;
      const options = Array.isArray(raw.selectedOptions)
        ? (raw.selectedOptions as Record<string, unknown>[])
            .slice(0, 20)
            .map((o) => ({
              optionId: sanitizeId(o.optionId, 64) || '',
              name: sanitizeString(o.name, 80),
              price: toNumber(o.price),
            }))
        : [];
      items.push({
        productId: pid,
        productName: String(prod.name || 'Item'),
        quantity: qty,
        unitPrice: unit,
        additionals: options,
        observations: sanitizeString((raw as Record<string, unknown>).observations, 200),
        total,
      });
    }
    if (subtotal <= 0) return res.status(400).json({ error: 'carrinho zerado' });

    // â”€â”€ Cupom: confere na coleÃ§Ã£o, nao confia no cliente â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    let couponDiscount = 0;
    let appliedCoupon: Record<string, unknown> | null = null;
    const couponCode = sanitizeString(body.couponCode, 20).toUpperCase();
    if (couponCode) {
      const cSnap = await db.collection('coupons').where('code', '==', couponCode).limit(1).get();
      if (cSnap.empty) return res.status(400).json({ error: 'cupom nao encontrado' });
      const c = cSnap.docs[0].data() as Record<string, unknown>;
      if (c.restaurantId !== restaurantIdClean || c.isActive !== true) {
        return res.status(400).json({ error: 'cupom invalido' });
      }
      const used = toNumber(c.usageCount);
      const limit = c.usageLimit == null ? Infinity : toNumber(c.usageLimit);
      if (used >= limit) return res.status(400).json({ error: 'cupom esgotado' });
      const minOrder = toNumber(c.minOrderValue);
      if (subtotal < minOrder) return res.status(400).json({ error: 'cupom exige valor minimo' });

      couponDiscount = c.type === 'percent' ? (subtotal * toNumber(c.value)) / 100 : toNumber(c.value);
      if (couponDiscount > subtotal) couponDiscount = subtotal;
      if (couponDiscount < 0) couponDiscount = 0;
      appliedCoupon = { id: cSnap.docs[0].id, code: couponCode, discount: couponDiscount };
    }

    // â”€â”€ Fidelidade: confere saldo (dÃ©bito + pedido sÃ£o atÃ´micos abaixo) â”€â”€â”€â”€
    let rewardDiscount = 0;
    let appliedReward: Record<string, unknown> | null = null;
    let rewardProfRef: DocumentReference | null = null;
    let rewardRequired = 0;
    let rewardDesc = '';
    const rewardId = sanitizeId(body.rewardId, 64);
    // SeguranÃ§a: resgate de fidelidade exige usuÃ¡rio autenticado e usa APENAS o
    // prÃ³prio perfil (uid verificado). NÃ£o aceita customerId/customerPhone do body.
    if (rewardId && !authedUid) {
      return res.status(401).json({ error: 'Autenticacao necessaria para resgatar fidelidade' });
    }
    if (rewardId) {
      const rulesSnap = await db.collection('loyalty_rules').where('restaurantId', '==', restaurantIdClean).get();
      const rule = rulesSnap.docs.map((d) => d.data() as Record<string, unknown>)
        .find((r) => r.id === rewardId || r.description === rewardId);
      if (!rule) return res.status(400).json({ error: 'recompensa invalida' });

      rewardRequired = toNumber(rule.pointsRequired);
      rewardDesc = String(rule.description || '');

      const loyaltyCol = db.collection('loyalty_profiles');
      const customerId = authedUid!;
      const profSnap = await loyaltyCol.where('restaurantId', '==', restaurantIdClean).where('customerId', '==', customerId).limit(1).get();

      const balance = profSnap && !profSnap.empty
        ? toNumber((profSnap.docs[0].data() as Record<string, unknown>).pointsBalance)
        : 0;
      if (balance < rewardRequired) {
        return res.status(400).json({ error: 'pontos insuficientes', balance, required: rewardRequired });
      }

      if (rule.type === 'discount_percent') {
        rewardDiscount = (subtotal * toNumber(rule.value)) / 100;
      } else if (rule.type === 'free_product') {
        const pSnap = await db.collection('products').doc(sanitizeId(rule.value, 64)!).get();
        if (!pSnap.exists) return res.status(400).json({ error: 'recompensa invalida' });
        rewardDiscount = toNumber((pSnap.data() as Record<string, unknown>).price);
        // Da o produto de graÃ§a zerando o preco do item.
        for (const it of items) {
          if (it.productId === sanitizeId(rule.value, 64)) it.unitPrice = 0;
        }
        const newSubtotal = items.reduce((s, it) => s + (it.unitPrice as number) * (it.quantity as number), 0);
        subtotal = newSubtotal;
      }
      if (rewardDiscount > subtotal) rewardDiscount = subtotal;
      if (rewardDiscount < 0) rewardDiscount = 0;
      appliedReward = { id: rewardId, pointsRequired: rewardRequired, pointsDebited: rewardRequired };
      rewardProfRef = profSnap && !profSnap.empty ? profSnap.docs[0].ref : null;
      // NOTA: dÃ©bito de pontos NÃƒO Ã© feito aqui; Ã© aplicado atomicamente com o pedido.
    }

    // â”€â”€ Taxas e total â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    // Valores monetários extras: clamp de sanidade (evita payload absurdo).
    // Taxa de entrega: o servidor recalcula pela configuracao do restaurante,
    // nunca confia no valor enviado pelo cliente. Mesma regra do CheckoutPage:
    // bairro cadastrado -> taxa do bairro; senao -> taxa base da loja.
    type FeeConfig = { fee: number; feeByNeighborhood: { neighborhood: string; fee: number }[] };
    const parseFeeConfig = (raw: unknown): FeeConfig | null => {
      if (!raw || typeof raw !== 'object') return null;
      const obj = raw as Record<string, unknown>;
      const byHood = Array.isArray(obj.feeByNeighborhood)
        ? (obj.feeByNeighborhood as Record<string, unknown>[])
            .map((n) => ({ neighborhood: sanitizeString(n.neighborhood, 80), fee: toNumber(n.fee) }))
            .filter((n) => !!n.neighborhood)
        : [];
      return { fee: toNumber(obj.fee), feeByNeighborhood: byHood };
    };

    let feeConfig = parseFeeConfig((restaurant as Record<string, unknown>).deliverySettings);
    if (!feeConfig) {
      const dsSnap = await db.collection('deliverySettings').doc(restaurantIdClean).get();
      if (dsSnap.exists) feeConfig = parseFeeConfig(dsSnap.data());
    }

    let deliveryFee = 0;
    if (type === 'delivery') {
      const requestedNeighborhood = sanitizeString(body.neighborhood, 80);
      const matched = feeConfig?.feeByNeighborhood.find((n) => n.neighborhood === requestedNeighborhood);
      deliveryFee = matched ? matched.fee : (feeConfig ? feeConfig.fee : toNumber(body.deliveryFee));
      deliveryFee = Math.min(Math.max(deliveryFee, 0), 500);
    }

    const tip = Math.min(toNumber(body.tip), 500);
    const caixinha = Math.min(toNumber(body.meuOvoCaixinha), 500);
    const donationAmount = Math.min(toNumber(body.donationAmount), 1000);

    const total = Math.max(0, Math.max(0, subtotal - rewardDiscount - couponDiscount) + deliveryFee + tip + caixinha + donationAmount);

    // â”€â”€ Grava com Admin SDK (regras do cliente nao se aplicam) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const uid = authedUid;
    const orderRef = db.collection('orders').doc();
    const orderDoc: Record<string, unknown> = {
      restaurantId: restaurantIdClean,
      userId: uid,
      customerName,
      customerPhone: customerPhone || 'N/A',
      type,
      address: type === 'delivery' ? (sanitizeString(body.deliveryAddress, 200) || null) : null,
      neighborhood: type === 'delivery' ? (sanitizeString(body.neighborhood, 80) || null) : null,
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
      status: 'received',
      paymentMethod,
      paymentStatus: 'pending',
      observations: sanitizeString(body.observations, 300),
      createdAt: new Date().toISOString(),
      createdBy: 'api',
    };
    if (couponCode) orderDoc.couponCode = couponCode;
    // O Admin SDK nao aceita undefined; null e o valor de "nao informado".
    for (const k of Object.keys(orderDoc)) {
      if (orderDoc[k] === undefined) orderDoc[k] = null;
    }

    // â”€â”€ Escrita ATÃ”MICA (Firestore transaction) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    // Re-verifica cupom + re-lÃª saldo + dÃ©bito + cria pedido + incrementa
    // numa Ãºnica transaÃ§Ã£o: sem TOCTOU, sem pontos perdidos, sem corrida.
    const couponRef = appliedCoupon ? db.collection('coupons').doc(appliedCoupon.id as string) : null;
    const plRef = authedUid ? db.collection('platform_loyalty').doc(authedUid) : null;
    await db.runTransaction(async (t) => {
      // Firestore exige TODAS as leituras antes de qualquer escrita.
      // 1) Leituras
      const cSnap = couponRef ? await t.get(couponRef) : null;
      const pSnap = appliedReward && rewardProfRef ? await t.get(rewardProfRef) : null;
      const plSnap = plRef ? await t.get(plRef) : null;

      // 2) Validacoes (sem escrever)
      // Re-verifica cupom + incrementa atomicamente (anti-TOCTOU / anti-corrida).
      if (couponRef && cSnap) {
        if (!cSnap.exists) throw new Error('cupom nao encontrado');
        const c = (cSnap.data() || {}) as Record<string, unknown>;
        const used = toNumber(c.usageCount);
        const limit = c.usageLimit == null ? Infinity : toNumber(c.usageLimit);
        if (c.isActive !== true || used >= limit) throw new Error('cupom esgotado');
        t.set(couponRef, { usageCount: FieldValue.increment(1) }, { merge: true });
      }

      // Re-lÃª saldo + debita atomicamente; pedido sÃ³ Ã© criado se houver pontos.
      if (appliedReward && rewardProfRef && pSnap) {
        const cur = pSnap.exists ? toNumber((pSnap.data() || {}).pointsBalance) : 0;
        if (cur < rewardRequired) throw new Error('pontos insuficientes');
        t.set(rewardProfRef, {
          pointsBalance: cur - rewardRequired,
          history: FieldValue.arrayUnion({
            type: 'redeem',
            points: -rewardRequired,
            description: `Resgate: ${rewardDesc}`,
            createdAt: new Date().toISOString(),
          }),
        }, { merge: true });
      }

      t.set(orderRef, orderDoc);

      // â”€â”€ Ovos de Ouro (platform_loyalty) server-side, atomico, idempotente â”€â”€
      // Pontos NAO sao setados pelo cliente; base = orderDoc.total calculado no servidor.
      // POINTS_PER_REAL=1. Nao premiar duas vezes pelo mesmo pedido (orderId).
      if (plRef && plSnap) {
        const pts = Math.floor(toNumber(orderDoc.total));
        if (pts > 0) {
          const d = plSnap.data() || {};
          const hist = Array.isArray((d as Record<string, unknown>).pointsHistory)
            ? ((d as Record<string, unknown>).pointsHistory as Array<Record<string, unknown>>)
            : [];
          const alreadyAwarded = hist.some((h) => h && h.orderId === orderRef.id);
          if (!alreadyAwarded) {
            const curTotal = toNumber((d as Record<string, unknown>).totalPoints);
            const curLifetime = toNumber((d as Record<string, unknown>).lifetimePoints);
            const orderTotalNum = typeof orderDoc.total === 'number' ? orderDoc.total : 0;
            t.set(plRef, {
              userId: authedUid,
              totalPoints: curTotal + pts,
              lifetimePoints: curLifetime + pts,
              pointsHistory: [
                ...hist,
                { amount: pts, type: 'earn', description: `Pedido de R$ ${orderTotalNum.toFixed(2)}`, createdAt: new Date().toISOString(), orderId: orderRef.id },
              ].slice(-100),
              updatedAt: new Date().toISOString(),
            }, { merge: true });
          }
        }
      }
    });

    // Streak + achievements: derivados no servidor a partir do pedido real.
    // Best-effort: falha aqui nao pode derrubar um pedido ja criado.
    let loyalty: { currentStreak: number; milestoneDays: number; newAchievements: string[] } | null = null;
    if (authedUid) {
      try {
        loyalty = await awardLoyaltyAfterOrder(db, authedUid, {
          orderId: orderRef.id,
          total,
          donationAmount,
          paymentMethod,
        });
      } catch (e) {
        console.error('[Orders] Loyalty award failed:', e);
      }
    }

    res.status(201).json({
      id: orderRef.id,
      total,
      subtotal,
      rewardDiscount,
      couponDiscount,
      deliveryFee,
      loyalty,
    });
  } catch (error: any) {
    console.error('[Orders] Error:', error);
    res.status(500).json({ error: 'Internal error' });
  }
});

app.post("/api/newsletter/subscribe", rateLimit(5, 60000, 'newsletter'), async (req, res) => {
  const email = sanitizeString(req.body.email, 254);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "Valid email is required" });
  }
  try {
    if (firebaseAdminInitialized) {
      const db = adminDb();
      const subRef = db.collection('newsletter_subscribers').doc(email.toLowerCase());
      const existing = await subRef.get();
      if (!existing.exists) {
        await subRef.set({
          email: email.toLowerCase(),
          subscribedAt: new Date().toISOString(),
        });
      }
    }
    res.json({ success: true, message: "Subscribed successfully!" });
  } catch (error) {
    console.error("Newsletter error:", error);
    res.status(500).json({ error: "Subscription failed" });
  }
});

/**
 * LGPD â€” Export user data (access/portability rights)
 */
app.get("/api/account/export", requireAuth, async (req, res) => {
  if (!firebaseAdminInitialized) {
    return res.status(503).json({ error: "Service unavailable" });
  }
  try {
    const uid = (req as express.Request & { auth?: { uid: string } }).auth!.uid;
    const db = adminDb();

    const userDoc = await db.collection('users').doc(uid).get();

    const ordersSnapshot = await db.collection('orders')
      .where('userId', '==', uid)
      .limit(500)
      .get();
    const orders = ordersSnapshot.docs.map(d => ({ id: d.id, ...d.data() }));

    const loyaltySnapshot = await db.collection('loyalty_profiles')
      .where('customerId', '==', uid)
      .limit(100)
      .get();
    const loyalty = loyaltySnapshot.docs.map(d => ({ id: d.id, ...d.data() }));

    const [streakDoc, achievementsDoc, platformLoyaltyDoc, userStatsDoc] = await Promise.all([
      db.collection('streaks').doc(uid).get(),
      db.collection('achievements').doc(uid).get(),
      db.collection('platform_loyalty').doc(uid).get(),
      db.collection('user_stats').doc(uid).get(),
    ]);

    const data = {
      exportedAt: new Date().toISOString(),
      profile: userDoc.exists ? userDoc.data() : null,
      orders,
      loyalty,
      streak: streakDoc.exists ? streakDoc.data() : null,
      achievements: achievementsDoc.exists ? achievementsDoc.data() : null,
      platformLoyalty: platformLoyaltyDoc.exists ? platformLoyaltyDoc.data() : null,
      loyaltyStats: userStatsDoc.exists ? userStatsDoc.data() : null,
    };
    res.setHeader('Content-Disposition', 'attachment; filename="meu-ovo-dados.json"');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.json(data);
  } catch (error: any) {
    console.error("[Account Export] Error:", error);
    res.status(500).json({ error: "Failed to export data" });
  }
});

/**
 * LGPD â€” Delete account data (erasure right). Requires fresh ID token.
 * Uses the Admin SDK so it can wipe documents across collections that
 * client rules intentionally lock (orders by customer, loyalty profiles, etc).
 */
app.delete("/api/account/data", requireAuth, async (req, res) => {
  if (!firebaseAdminInitialized) {
    return res.status(503).json({ error: "Service unavailable" });
  }
  try {
    const uid = (req as express.Request & { auth?: { uid: string } }).auth!.uid;
    const db = adminDb();

    const userRef = db.collection('users').doc(uid);

    // Firestore batch limit is 500 ops â€” commit in chunks.
    let batch = db.batch();
    let batchCount = 0;
    const commitBatch = async () => {
      if (batchCount === 0) return;
      await batch.commit();
      batch = db.batch();
      batchCount = 0;
    };
    const queueDelete = async (ref: FirebaseFirestore.DocumentReference) => {
      batch.delete(ref);
      batchCount++;
      if (batchCount >= 450) await commitBatch();
    };

    await queueDelete(userRef);

    const deleteWhere = async (collectionName: string, field: string, limit = 200) => {
      let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
      for (;;) {
        let q: FirebaseFirestore.Query = db.collection(collectionName).where(field, '==', uid).limit(limit);
        if (cursor) q = q.startAfter(cursor);
        const snap = await q.get();
        if (snap.empty) break;
        for (const d of snap.docs) {
          await queueDelete(d.ref);
        }
        cursor = snap.docs[snap.docs.length - 1] as FirebaseFirestore.QueryDocumentSnapshot;
        if (snap.docs.length < limit) break;
      }
    };

    await deleteWhere('orders', 'userId');
    await deleteWhere('loyalty_profiles', 'customerId');
    await deleteWhere('dish_ratings', 'userId');
    await deleteWhere('ovos_de_ouro_votes', 'userId');

    // Singleton per-user collections (document ID == uid)
    for (const collectionName of ['platform_loyalty', 'streaks', 'achievements', 'user_stats']) {
      await queueDelete(db.collection(collectionName).doc(uid));
    }

    await commitBatch();

    // Delete the Firebase Auth account (last step: if this fails, docs already gone)
    try {
      await getAuth().deleteUser(uid);
    } catch (authErr: any) {
      if (!authErr?.errorInfo?.code?.includes('auth/user-not-found')) {
        console.error("[Account Delete] deleteUser error:", authErr);
      }
    }

    res.json({ success: true, message: "Account data deleted" });
  } catch (error: any) {
    console.error("[Account Delete] Error:", error);
    res.status(500).json({ error: "Failed to delete account data" });
  }
});

/**
 * WhatsApp AI Webhook â€” requires x-webhook-secret header or Evolution API signature
 */
app.post("/api/whatsapp/webhook", async (req, res) => {
  try {
    if (!firebaseAdminInitialized) {
      return res.status(503).json({ success: false, message: "Service unavailable" });
    }
    // Verify webhook authenticity â€” WEBHOOK_SECRET is required
    const webhookSecret = process.env.WEBHOOK_SECRET;
    if (!webhookSecret) {
      console.error('[WhatsApp Webhook] WEBHOOK_SECRET not configured');
      return res.status(500).json({ success: false, message: "Server not configured" });
    }
    const authHeader = req.headers['x-webhook-secret'] as string || req.headers['x-hub-signature-256'] as string || '';
    if (!authHeader || !safeEqual(authHeader, webhookSecret)) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    const db = adminDb();
    const result = await handleWebhook(ai, db, req.body);
    res.json(result);
  } catch (error: any) {
    console.error("[WhatsApp Webhook] Error:", error);
    res.status(500).json({ success: false, message: "Internal error" });
  }
});

/**
 * Public tracking status for an order (PII-safe: no name, phone, or address).
 * This is what keeps the WhatsApp status link working for guest checkouts,
 * which the Firestore web rules intentionally deny (guests can't read orders back).
 */
app.get("/api/order/:id/status", async (req, res) => {
  try {
    if (!firebaseAdminInitialized) {
      return res.status(503).json({ error: "Service unavailable" });
    }
    const { id } = req.params as { id: string };
    if (!id || id.length < 8 || id.length > 64) {
      return res.status(400).json({ error: "invalid_order_id" });
    }
    const db = adminDb();
    const orderDoc = await db.collection('orders').doc(id).get();
    if (!orderDoc.exists) {
      return res.status(404).json({ error: "order_not_found" });
    }
    const o = orderDoc.data();
    res.json({
      id,
      status: o?.status || 'received',
      createdAt: o?.createdAt || null,
      updatedAt: o?.updatedAt || null,
      type: (o?.type === 'delivery' || o?.type === 'pickup') ? o.type : 'pickup',
      paymentMethod: typeof o?.paymentMethod === 'string' ? o.paymentMethod : 'pix',
      total: typeof o?.total === 'number' ? o.total : 0,
      items: Array.isArray(o?.items)
        ? o!.items.map((item: any) => ({
            productName: item?.productName || item?.name || '',
            quantity: typeof item?.quantity === 'number' ? item.quantity : 0,
            unitPrice: typeof item?.unitPrice === 'number' ? item.unitPrice : 0,
            additionals: Array.isArray(item?.additionals)
              ? item.additionals.filter((a: any) => a).map((a: any) => typeof a === 'string' ? a : (a.name || ''))
              : [],
          }))
        : [],
    });
  } catch (error: any) {
    console.error("[Order Status] Error:", error);
    res.status(500).json({ error: "Internal error" });
  }
});

// â”€â”€ Ovos de Ouro (platform_loyalty) resgate server-side, atomico â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// `redeemPlatformPoints` no cliente foi substituido por este endpoint.
// Nao confia no cliente; verifica saldo dentro da transacao. REDEMPTION_RATE=20.
app.post("/api/platform-loyalty/redeem", requireAuth, async (req, res) => {
  if (!firebaseAdminInitialized) {
    return res.status(503).json({ error: 'Service unavailable' });
  }
  const uid = (req as express.Request & { auth?: { uid: string } }).auth!.uid;
  const pts = Math.floor(toNumber((req.body || {}).pointsToRedeem));
  if (pts < 100) return res.status(400).json({ error: 'Minimo 100 pontos' });
  try {
    const db = adminDb();
    const ref = db.collection('platform_loyalty').doc(uid);
    await db.runTransaction(async (t) => {
      const s = await t.get(ref);
      const d = (s.data() || {}) as Record<string, unknown>;
      const cur = toNumber(d.totalPoints);
      if (cur < pts) throw new Error('pontos insuficientes');
      const hist = Array.isArray(d.pointsHistory) ? (d.pointsHistory as Array<Record<string, unknown>>) : [];
      t.set(ref, {
        totalPoints: cur - pts,
        pointsHistory: [
          ...hist,
          { amount: -pts, type: 'redeem', description: `Resgate: R$ ${(Math.floor(pts / 20) / 100).toFixed(2)} de desconto`, createdAt: new Date().toISOString() },
        ].slice(-100),
        updatedAt: new Date().toISOString(),
      }, { merge: true });
    });
    res.json({ pointsUsed: pts, discount: Math.floor(pts / 20) });
  } catch (e: any) {
    const insufficient = e?.message === 'pontos insuficientes';
    res.status(insufficient ? 400 : 500).json({ error: insufficient ? 'pontos insuficientes' : 'Failed to redeem' });
  }
});

/**
 * Customer confirms they paid (PIX/cash/online). Customers are not allowed to
 * set paymentStatus via Firestore rules, so this runs with the Admin SDK and
 * only flips 'pending' -> 'awaiting_confirmation'. The restaurant must then
 * approve and the admin flow sets it to 'paid'.
 */
app.post("/api/order/:id/payment-confirm", requireAuth, async (req, res) => {
  try {
    if (!firebaseAdminInitialized) {
      return res.status(503).json({ error: "Service unavailable" });
    }
    const { id } = req.params as { id: string };
    if (!id || id.length < 8 || id.length > 64) {
      return res.status(400).json({ error: "invalid_order_id" });
    }
    const uid = (req as express.Request & { auth?: { uid: string } }).auth!.uid;
    const db = adminDb();
    const orderRef = db.collection('orders').doc(id);
    const orderDoc = await orderRef.get();
    if (!orderDoc.exists) {
      return res.status(404).json({ error: "order_not_found" });
    }
    const data = orderDoc.data() || {};
    if (data.userId !== uid) {
      return res.status(403).json({ error: "Forbidden" });
    }
    if (data.paymentStatus === 'paid' || data.paymentStatus === 'awaiting_confirmation') {
      return res.json({ ok: true, paymentStatus: data.paymentStatus });
    }
    await orderRef.update({
      paymentStatus: 'awaiting_confirmation',
      paymentConfirmedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    res.json({ ok: true, paymentStatus: 'awaiting_confirmation' });
  } catch (error: any) {
    console.error("[Payment Confirm] Error:", error);
    res.status(500).json({ error: "Internal error" });
  }
});

const distPath = path.join(process.cwd(), 'dist');
// Nao servir bundle do servidor, sourcemaps nem dotfiles por engano.
// Mesmo guard do server.ts: sem isso, /server.cjs (gerado pelo build local)
// era baixado como application/octet-stream pelo artefato serverless.
app.use((req, res, next) => {
  if (
    /(^|\/)(server\.cjs|api\/index\.js)$/i.test(req.path) ||
    /\.(cjs|map)$/i.test(req.path) ||
    /(^|\/)\.[^/]+/.test(req.path)
  ) {
    return res.status(404).end();
  }
  next();
});
app.use(express.static(distPath, { dotfiles: 'deny', index: 'index.html' }));
app.get('*', (req, res) => {
  res.sendFile(path.join(distPath, 'index.html'));
});

// Handler de erro global: nao vazar stack traces / HTML de erro do Express.
// Sem isso, JSON malformado caia no error handler default (HTML + stack).
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  void next;
  console.error('[API Error]', err?.message || err);
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (res.headersSent) return;
  res.status(status).json({ error: status >= 500 ? 'Internal server error' : 'Invalid request' });
});

export default app;
