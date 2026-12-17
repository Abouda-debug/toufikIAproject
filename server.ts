import express from "express";
import path from "path";
import dotenv from "dotenv";
import cors from "cors";
import { GoogleGenAI, Type } from "@google/genai";
import { createServer as createViteServer } from "vite";

dotenv.config();

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

// CORS : nécessaire pour que l'app mobile packagée (Capacitor, origine
// capacitor://localhost ou https://localhost) puisse appeler ce backend
// une fois déployé séparément (ex: Render).
const allowedOrigin = process.env.ALLOWED_ORIGIN;
app.use(
  cors({
    origin: allowedOrigin ? allowedOrigin.split(",") : true,
  })
);

// ---------------------------------------------------------------------------
// Protection anti-abus de l'API (étape 0) : taille des requêtes, limite par IP,
// plafond global quotidien. Compteurs en mémoire : remis à zéro au redémarrage.
// LIMITS_MODE=observe : rien n'est bloqué, on journalise seulement (vérification).
// ---------------------------------------------------------------------------

// Caddy (même réseau Docker privé nowaste_net) est le seul à pouvoir joindre ce
// conteneur ; il remplace X-Forwarded-For par la vraie IP du client. On ne fait
// confiance qu'aux adresses privées (loopback + 10/8, 172.16/12, 192.168/16).
app.set("trust proxy", "loopback, uniquelocal");

const LIMITS_MODE = process.env.LIMITS_MODE === "observe" ? "observe" : "enforce";
const envInt = (name: string, fallback: number) => {
  const v = parseInt(process.env[name] || "", 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
const FIFTEEN_MIN = 15 * 60 * 1000;
const ONE_DAY = 24 * 60 * 60 * 1000;

type Bucket = { count: number; resetAt: number };
const buckets = new Map<string, Bucket>();
const globalDay: Record<string, { day: string; count: number }> = {};

function hit(key: string, windowMs: number, now: number): Bucket {
  let b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    b = { count: 0, resetAt: now + windowMs };
    buckets.set(key, b);
  }
  return b;
}

// Nettoyage des compteurs expirés (et garde-fou mémoire)
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
  if (buckets.size > 100_000) buckets.clear();
}, 10 * 60 * 1000).unref();

function maskIp(ip: string): string {
  if (ip.includes(".")) return ip.split(".").slice(0, 3).join(".") + ".x";
  return ip.split(":").slice(0, 3).join(":") + ":…";
}

function rateLimit(route: "scan" | "recipe", perIp15: number, perIpDay: number, globalMax: number) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const now = Date.now();
    const ip = req.ip || "inconnue";
    const today = new Date(now).toISOString().slice(0, 10);
    if (!globalDay[route] || globalDay[route].day !== today) globalDay[route] = { day: today, count: 0 };

    const b15 = hit(`${route}:15:${ip}`, FIFTEEN_MIN, now);
    const bDay = hit(`${route}:day:${ip}`, ONE_DAY, now);
    const g = globalDay[route];

    let reason: string | null = null;
    let retryAfterMs = 0;
    if (g.count >= globalMax) {
      reason = "plafond-global";
      retryAfterMs = Date.parse(today + "T00:00:00Z") + ONE_DAY - now;
    } else if (bDay.count >= perIpDay) {
      reason = "ip-jour";
      retryAfterMs = bDay.resetAt - now;
    } else if (b15.count >= perIp15) {
      reason = "ip-15min";
      retryAfterMs = b15.resetAt - now;
    }

    if (LIMITS_MODE === "observe") {
      console.log(
        `[limites:observe] ${route} ip=${ip} xff=${req.headers["x-forwarded-for"] || "-"} ` +
          `taille=${req.headers["content-length"] || "?"}o ip15=${b15.count}/${perIp15} ipJour=${bDay.count}/${perIpDay} ` +
          `global=${g.count}/${globalMax}${reason ? " AURAIT-BLOQUÉ=" + reason : ""}`
      );
    } else if (reason) {
      console.warn(`[limites] ${route} refusé (${reason}) ip=${maskIp(ip)}`);
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
      return res.status(429).json({
        success: false,
        error:
          reason === "plafond-global"
            ? "Service d'analyse saturé pour aujourd'hui. Saisissez la date manuellement. / Analysis service busy today, please enter the date manually."
            : "Trop de demandes depuis votre réseau. Réessayez plus tard ou saisissez la date manuellement. / Too many requests from your network, try again later or enter the date manually.",
      });
    }

    // Seules les requêtes acceptées sont comptées
    b15.count += 1;
    bDay.count += 1;
    g.count += 1;
    next();
  };
}

// Taille maximale des requêtes. 25 Mo auparavant.
// Scan : l'appli Android publiée envoie la photo native en pleine résolution
// (CapacitorCamera.getPhoto sans largeur max), d'où une limite plus large que 2 Mo.
const SCAN_MAX_BODY = process.env.SCAN_MAX_BODY || "8mb";
const RECIPE_MAX_BODY = "50kb";

const scanGuard = [
  rateLimit("scan", envInt("SCAN_PER_IP_15MIN", 40), envInt("SCAN_PER_IP_DAY", 200), envInt("SCAN_GLOBAL_DAY", 500)),
  express.json({ limit: SCAN_MAX_BODY }),
];
const recipeGuard = [
  rateLimit("recipe", envInt("RECIPE_PER_IP_15MIN", 15), envInt("RECIPE_PER_IP_DAY", 60), envInt("RECIPE_GLOBAL_DAY", 200)),
  express.json({ limit: RECIPE_MAX_BODY }),
];

// Lazy Gemini client helper
let aiClient: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("La clé d'API GEMINI_API_KEY n'est pas configurée dans l'environnement.");
    }
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
  }
  return aiClient;
}

// Health check endpoint
app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
    app: "nowaste",
    hasApiKey: !!process.env.GEMINI_API_KEY,
    timestamp: new Date().toISOString(),
  });
});

// Endpoint: Extraction de date de péremption et informations produit via Gemini Vision
app.post("/api/scan-product", ...scanGuard, async (req: express.Request, res: express.Response) => {
  try {
    const { imageBase64, mimeType = "image/jpeg" } = req.body;

    if (!imageBase64) {
      return res.status(400).json({
        success: false,
        error: "Aucune image fournie pour l'analyse.",
      });
    }

    // Clean base64 string if it contains data URI prefix
    const cleanBase64 = imageBase64.replace(/^data:image\/[a-zA-Z0-9+]+;base64,/, "");

    const ai = getGeminiClient();

    const systemPrompt = `Tu es un systeme d'extraction d'informations produit a partir d'une photo d'emballage alimentaire.
Analyse l'image fournie et extrais :
1. Le nom du produit (marque + type)
2. La date de peremption (DLC, DLUO ou DDM)
3. La categorie : "frais", "sec", "surgele", "boisson", ou "autre"
4. Un score de confiance entre 0 et 1
Regles :
- Formats de date possibles : JJ/MM/AAAA, JJ.MM.AAAA, JJ/MM/AA, MM/AAAA
- Si l'annee est sur 2 chiffres, considere une annee entre l'annee
actuelle et +10 ans
- Si aucune date lisible, retourne "date_peremption": null et confiance a 0
- Ne confonds jamais la date de peremption avec un numero de lot,
code-barres, ou date de fabrication
- Privilegie la date precedee de "DLC", "a consommer avant/jusqu'au",
"date de peremption", ou "best before"
- Si l'image est floue ou ne montre pas un emballage alimentaire,
indique-le dans "erreur"
Reponds UNIQUEMENT en JSON, format exact :
{
"nom_produit": "string ou null",
"date_peremption": "AAAA-MM-JJ ou null",
"categorie": "frais|sec|surgele|boisson|autre",
"confiance": 0.0,
"erreur": null
}`;

    const promptText = "Analyse cette photo d'emballage alimentaire selon le prompt système fourni.";

    // Modèle principal optimisé pour la rapidité et quota élevé : gemini-3.1-flash-lite
    // Modèles de secours si indisponibilité : gemini-3.8-flash, gemini-flash-latest
    const candidateModels = ["gemini-3.1-flash-lite", "gemini-3.8-flash", "gemini-flash-latest"];
    let response: any = null;
    let lastError: any = null;

    for (const modelName of candidateModels) {
      try {
        response = await ai.models.generateContent({
          model: modelName,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: mimeType || "image/jpeg",
                  data: cleanBase64,
                },
              },
              {
                text: promptText,
              },
            ],
          },
          config: {
            systemInstruction: systemPrompt,
            temperature: 0.1,
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                nom_produit: {
                  type: Type.STRING,
                  nullable: true,
                  description: "Nom du produit (marque + type) ou null",
                },
                date_peremption: {
                  type: Type.STRING,
                  nullable: true,
                  description: "Date de péremption AAAA-MM-JJ ou null",
                },
                categorie: {
                  type: Type.STRING,
                  enum: ["frais", "sec", "surgele", "boisson", "autre"],
                  description: "Catégorie : frais, sec, surgele, boisson, ou autre",
                },
                confiance: {
                  type: Type.NUMBER,
                  description: "Score de confiance entre 0 et 1",
                },
                erreur: {
                  type: Type.STRING,
                  nullable: true,
                  description: "Message d'erreur si flou ou non alimentaire, sinon null",
                },
              },
              required: ["nom_produit", "date_peremption", "categorie", "confiance", "erreur"],
            },
          },
        });

        if (response && response.text) {
          break;
        }
      } catch (err: any) {
        lastError = err;
        const errMsg = err?.message || String(err);
        const isQuota = errMsg.includes("429") || errMsg.includes("RESOURCE_EXHAUSTED") || errMsg.includes("quota");
        console.warn(`Modèle ${modelName} ${isQuota ? "quota atteint (429)" : "indisponible (503)"}, bascule sur secours. Détail: ${errMsg}`);
        if (!isQuota) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
    }

    if (!response || !response.text) {
      console.warn("Tous les modèles Gemini sont occupés ou quota atteint. Repli assisté sans bloquer.");
      return res.json({
        success: true,
        data: {
          nom_produit: null,
          date_peremption: null,
          categorie: "autre",
          confiance: 0.0,
          erreur: "Quota temporairement limité. Confirmez la date à l'aide de votre photo ci-dessous.",
        },
      });
    }

    const outputText = response.text ? response.text.trim() : "{}";
    let parsedData: any = {};
    try {
      parsedData = JSON.parse(outputText);
    } catch {
      parsedData = {
        nom_produit: null,
        date_peremption: null,
        categorie: "autre",
        confiance: 0.0,
        erreur: "Impossible d'analyser l'image fournie.",
      };
    }

    return res.json({
      success: true,
      data: parsedData,
    });
  } catch (error: any) {
    console.error("Erreur scan produit Gemini:", error);
    return res.status(500).json({
      success: false,
      error: error.message || "Erreur de communication avec le service Gemini.",
    });
  }
});

// Endpoint: Suggestion de recette à partir des produits qui périment bientôt
app.post("/api/suggest-recipe", ...recipeGuard, async (req: express.Request, res: express.Response) => {
  try {
    const { productNames, lang = "fr" } = req.body;

    if (!Array.isArray(productNames) || productNames.length === 0) {
      return res.status(400).json({
        success: false,
        error: "Aucun produit fourni pour la suggestion de recette.",
      });
    }

    const ai = getGeminiClient();
    const items = productNames.slice(0, 8).join(", ");

    const systemPrompt =
      lang === "en"
        ? `You are a friendly home-cooking assistant helping reduce food waste. Given a list of ingredients about to expire, suggest ONE simple, quick recipe idea using as many of them as possible. Assume basic pantry staples (salt, oil, pasta, etc.) are available. Respond in English, in JSON format exactly: {"titre": "dish name", "recette": "3 to 5 short steps, one paragraph"}`
        : `Tu es un assistant culinaire sympathique qui aide à réduire le gaspillage alimentaire. À partir d'une liste d'ingrédients qui périment bientôt, propose UNE idée de recette simple et rapide utilisant un maximum de ces ingrédients. Suppose que les basiques de placard (sel, huile, pâtes, etc.) sont disponibles. Réponds en français, au format JSON exact : {"titre": "nom du plat", "recette": "3 à 5 étapes courtes, en un paragraphe"}`;

    const promptText =
      lang === "en"
        ? `Ingredients about to expire: ${items}`
        : `Ingrédients qui périment bientôt : ${items}`;

    const candidateModels = ["gemini-3.1-flash-lite", "gemini-3.8-flash", "gemini-flash-latest"];
    let response: any = null;
    let lastError: any = null;

    for (const modelName of candidateModels) {
      try {
        response = await ai.models.generateContent({
          model: modelName,
          contents: {
            parts: [{ text: promptText }],
          },
          config: {
            systemInstruction: systemPrompt,
            temperature: 0.6,
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                titre: {
                  type: Type.STRING,
                  description: "Nom du plat suggéré",
                },
                recette: {
                  type: Type.STRING,
                  description: "Étapes courtes de préparation, en un paragraphe",
                },
              },
              required: ["titre", "recette"],
            },
          },
        });

        if (response && response.text) {
          break;
        }
      } catch (err: any) {
        lastError = err;
        console.warn(`[suggest-recipe] Modèle ${modelName} indisponible: ${err?.message || err}`);
      }
    }

    if (!response || !response.text) {
      return res.status(503).json({
        success: false,
        error: lastError?.message || "Service de suggestion temporairement indisponible.",
      });
    }

    const parsed = JSON.parse(response.text.trim());
    return res.json({
      success: true,
      data: {
        title: parsed.titre,
        recipe: parsed.recette,
      },
    });
  } catch (error: any) {
    console.error("Erreur suggestion recette Gemini:", error);
    return res.status(500).json({
      success: false,
      error: error.message || "Erreur de communication avec le service Gemini.",
    });
  }
});

// Erreurs de lecture du corps (trop volumineux, JSON invalide) : réponse JSON
// lisible par l'appli au lieu de la page HTML d'erreur par défaut d'Express.
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err?.type === "entity.too.large") {
    console.warn(`[limites] ${req.path} refusé : corps trop volumineux (${err.length ?? "?"} octets)`);
    return res.status(413).json({
      success: false,
      error: "Requête trop volumineuse (photo trop lourde). / Request too large (photo too big).",
    });
  }
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ success: false, error: "Requête invalide. / Invalid request." });
  }
  return next(err);
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Serveur nowaste actif sur le port ${PORT}`);
  });
}

startServer();
