import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { timingSafeEqual } from "crypto";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";
import cors from "cors";
import helmet from "helmet";
import { initializeApp as initAdminApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { getAuth } from 'firebase-admin/auth';
import { handleWebhook } from './src/lib/whatsappWebhook';

dotenv.config();

// Client connects to a custom Firestore database (see src/lib/firebase.ts)
const FIRESTORE_DATABASE_ID = 'ai-studio-83caa59a-5170-443b-82b8-5354c3a71e8b';
function adminDb() {
  return getFirestore(getApps()[0]!, FIRESTORE_DATABASE_ID);
}

// Initialize Firebase Admin SDK for push notifications
let firebaseAdminInitialized = false;
const serviceAccountKey = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
if (serviceAccountKey) {
  try {
    const serviceAccount = JSON.parse(Buffer.from(serviceAccountKey, 'base64').toString('utf-8'));
    initAdminApp({ credential: cert(serviceAccount) });
    firebaseAdminInitialized = true;
    console.log('Firebase Admin SDK initialized for push notifications');
  } catch (e) {
    console.warn('Failed to initialize Firebase Admin SDK:', e);
  }
} else {
  console.log('FIREBASE_SERVICE_ACCOUNT_KEY not set â€” push notifications disabled');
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

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Confiar em 1 proxy reverso (Vercel/Nginx) para obter IP real em rate limiting.
  app.set('trust proxy', 1);

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // Sem 'unsafe-inline' em script-src: nÃ£o hÃ¡ <script> inline; 'script-src-attr none' bloqueia handlers inline.
        scriptSrc: ["'self'", "https://www.gstatic.com", "https://www.googleapis.com", "https://js.sentry-cdn.com"],
        scriptSrcAttr: ["'none'"],
        // workerSrc: libera workers do Sentry (blob:) e service workers sem cair em script-src.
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
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key'],
  }));
  app.use(express.json({ limit: '1mb' }));

  // Simple in-memory rate limiter with periodic cleanup
  const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
  const CLEANUP_INTERVAL = 5 * 60 * 1000; // 5 minutes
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

  app.use('/api', rateLimit(30, 60000));

  // API key authentication for AI/costly endpoints
  // ComparaÃ§Ã£o em tempo constante + chave dedicada (nÃ£o reutiliza GEMINI_API_KEY).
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
    // NÃ£o faz downgrade silencioso para API key: sem Firebase Admin nÃ£o hÃ¡ como verificar o token.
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

  // Initialize Gemini
  const ai = new GoogleGenAI({ 
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      }
    }
  });

  // API Routes
  app.get("/api/health", (req, res) => {
    // NÃ£o expor quais variÃ¡veis de ambiente/secrets estÃ£o configuradas.
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
    });
  });

  // Blog e newsletter sao publicos por design: as paginas publicas os consomem
  // direto do navegador, sem API key. O controle real aqui e rate limit dedicado
  // (ver rotas abaixo) + cache, nao requireApiKey.

  // Input sanitization helpers
  const MAX_STRING_LEN = 500;
  function sanitizeString(input: unknown, maxLen = MAX_STRING_LEN): string {
    if (typeof input !== 'string') return '';
    return input.trim().slice(0, maxLen);
  }
  const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'];
  function isAllowedMimeType(mt: string): boolean {
    return ALLOWED_MIME_TYPES.includes(mt);
  }

  /**
   * AI Menu Document Parser
   * Uses Gemini 2.5 Flash Lite to extract categories and products from an uploaded image or PDF
   */
  app.post("/api/ai/parse-menu", requireAuth, async (req, res) => {
    const { fileData, mimeType } = req.body;
    if (!fileData || !mimeType) {
      return res.status(400).json({ error: "fileData and mimeType are required" });
    }
    if (!isAllowedMimeType(mimeType)) {
      return res.status(400).json({ error: "Invalid mimeType" });
    }

    try {
      const filePart = {
        inlineData: {
          mimeType: mimeType,
          data: sanitizeString(fileData, 2000000),
        }
      };

      const promptPart = {
        text: "Analyze the attached menu document (image or PDF document). Extract all main categories and the list of individual products under each category. For each product, extract the name, price containing decimal numeric value (without currency symbol, e.g. 15.90), and categorize it with the corresponding category name. Create category names that are clear and concise. Return the categories and products lists matching the requested schema."
      };

      const response = await ai.models.generateContent({
        model: "gemini-3.1-flash-lite",
        contents: { parts: [filePart, promptPart] },
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              categories: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: "Array of distinct menu categories found"
              },
              products: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    name: { type: Type.STRING, description: "Name of the item" },
                    price: { type: Type.NUMBER, description: "Floating point price of the item" },
                    category: { type: Type.STRING, description: "Category name this product belongs to" }
                  },
                  required: ["name", "price", "category"]
                },
                description: "List of products extracted"
              }
            },
            required: ["categories", "products"]
          }
        }
      });

      const resultText = response.text || "{}";
      const parsedData = JSON.parse(resultText);

      res.json({
        success: true,
        data: parsedData
      });
    } catch (error: any) {
      console.error("AI Menu parsing error:", error);
      res.status(500).json({ error: "Failed to parse menu using AI" });
    }
  });

  /**
   * AI Menu Generator
   * Generates a full menu with categories and items based on cuisine type
   */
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
      console.error("AI Menu generation error:", error);
      res.status(500).json({ error: "Failed to generate menu using AI" });
    }
  });

  /**
   * AI Product Generator
   * Generates a single product/plate for a given category
   */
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
      console.error("AI Product generation error:", error);
      res.status(500).json({ error: "Failed to generate product using AI" });
    }
  });

  /**
   * Blog News Aggregation API
   * Fetches news from provided URLs and summarizes them using Gemini
   */
  // Cache de 10 min: o endpoint chama o Gemini (custo + latencia) e e publico.
  let blogCache: { data: any; expiresAt: number } | null = null;
  const BLOG_CACHE_TTL_MS = 10 * 60 * 1000;
  app.get("/api/blog/news", rateLimit(10, 60000, 'blog'), async (req, res) => {
    try {
      if (blogCache && Date.now() < blogCache.expiresAt) {
        return res.json(blogCache.data);
      }
      const urls = [
        "https://sp.abrasel.com.br/noticias/",
        "https://anrbrasil.org.br/noticias/",
        "https://mercadoeconsumo.com.br/category/foodservice/"
      ];

      // Using Gemini with URL context is the best approach here as per SKILL.md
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
              news: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    title: { type: Type.STRING },
                    summary: { type: Type.STRING },
                    url: { type: Type.STRING },
                    source: { type: Type.STRING },
                    imageUrl: { type: Type.STRING }
                  }
                }
              }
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

  /**
   * Newsletter subscription (publico por design; grava via Admin SDK)
   */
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
   */
  app.delete("/api/account/data", requireAuth, async (req, res) => {
    if (!firebaseAdminInitialized) {
      return res.status(503).json({ error: "Service unavailable" });
    }
    try {
      const uid = (req as express.Request & { auth?: { uid: string } }).auth!.uid;
      const db = adminDb();

      const userRef = db.collection('users').doc(uid);

      // Firestore batch limit is 500 ops — commit in chunks.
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
   * Re-engagement Push Notification
   * Sends push notifications to users inactive for 7+ days
   * Requires FIREBASE_SERVICE_ACCOUNT_KEY env var + FCM tokens registered on user docs
   * Intended to be called by an external cron service (e.g., cron-job.org) once daily
   */
  app.post("/api/notifications/reengage", requireApiKey, async (req, res) => {
    if (!firebaseAdminInitialized) {
      return res.status(503).json({ error: "Firebase Admin not configured â€” set FIREBASE_SERVICE_ACCOUNT_KEY" });
    }

    try {
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

      const db = adminDb();
      const snapshot = await db.collection('users')
        .where('fcmToken', '!=', null)
        .where('lastActiveAt', '<', sevenDaysAgo.toISOString())
        .limit(500)
        .get();

      const messaging = getMessaging();
      let sent = 0;
      let failed = 0;

      const promises = snapshot.docs.map(async (userDoc) => {
        const data = userDoc.data();
        const token = data.fcmToken;
        if (!token) return;

        try {
          await messaging.send({
            token,
            notification: {
              title: 'Saudades! ðŸ³',
              body: 'JÃ¡ passou mais de uma semana! Que tal pedir sua comida favorita hoje?',
            },
            webpush: {
              fcmOptions: { link: process.env.APP_URL || 'https://meu-ovo-pi.vercel.app/busca' },
            },
          });
          sent++;
        } catch {
          // Token might be invalid â€” could clean up here
          failed++;
        }
      });

      await Promise.allSettled(promises);

      res.json({
        success: true,
        notified: sent,
        failed,
        totalQueried: snapshot.docs.length,
      });
    } catch (error: any) {
      console.error('Re-engagement push error:', error);
      res.status(500).json({ error: 'Failed to send re-engagement notifications' });
    }
  });

  /**
   * WhatsApp AI Webhook
   * Receives incoming WhatsApp messages from provider (Evolution API, Twilio, etc.)
   * Processes with Gemini AI and sends response back
   */
  app.post("/api/whatsapp/webhook", async (req, res) => {
    try {
      // Verify webhook authenticity â€” WEBHOOK_SECRET is required
      const webhookSecret = process.env.WEBHOOK_SECRET;
      if (!webhookSecret) {
        console.error('[WhatsApp Webhook] WEBHOOK_SECRET not configured');
        return res.status(500).json({ success: false, message: "Server not configured" });
      }
      const authHeader = (req.headers['x-webhook-secret'] as string) || (req.headers['x-hub-signature-256'] as string) || '';
      if (!safeEqual(authHeader, webhookSecret)) {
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

  // Unknown /api/* -> 404 JSON (nao cair no SPA fallback / servir index.html).
  app.use('/api', (req, res) => { res.status(404).json({ error: 'Not found' }); });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    // NÃ£o servir o bundle do servidor nem dotfiles por engano.
    app.use((req, res, next) => {
      if (/(^|\/)server\.cjs$/i.test(req.path) || /(^|\/)\.[^/]+/.test(req.path)) {
        return res.status(404).end();
      }
      next();
    });
    app.use(express.static(distPath, { dotfiles: 'deny', index: 'index.html' }));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Handler de erro global: nÃ£o vazar stack traces / informaÃ§Ã£o interna.
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    void next;
    console.error('[Error]', err?.message || err);
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (res.headersSent) return;
    res.status(status).json({ error: status >= 500 ? 'Internal server error' : (err?.message || 'Bad Request') });
  });

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
