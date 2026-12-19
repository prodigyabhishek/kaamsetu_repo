import 'dotenv/config';
import crypto from 'crypto';
import http from 'http';
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Modality, type LiveServerMessage } from '@google/genai';
import { WebSocketServer, type WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

// Ephemeral per-boot HMAC secret for minting short-lived voice session tokens
const VOICE_TOKEN_SECRET = process.env.VOICE_SESSION_SECRET || crypto.randomBytes(32).toString('hex');

interface BackendScheme {
  id: string;
  name: string;
  shortName: string;
  level: string;
  stateCode: string;
  stateLabel: string;
  sector: string;
  summary: string;
  portalLabel: string;
  [key: string]: unknown;
}

// Load canonical scheme catalog strictly on the backend (43 Central + 28 States + 8 UTs)
const SCHEMES_PATH = path.resolve(__dirname, 'backend-data', 'schemes.json');
const BACKEND_SCHEMES: BackendScheme[] = JSON.parse(fs.readFileSync(SCHEMES_PATH, 'utf-8')) as BackendScheme[];

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

// Dedicated v1beta clients for Gemini 3.8 TTS, Gemini 3.5 Transcribe, and Gemini 4 Live
const audioAi =
  process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
    ? new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        apiVersion: 'v1beta',
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      })
    : null;

const liveAi = audioAi;

interface VoiceSessionPayload {
  sid: string;
  schemeName: string;
  schemePortal: string;
  languageName: string;
  checklistSummary: string;
  exp: number;
}

function mintVoiceSessionToken(payload: Omit<VoiceSessionPayload, 'sid' | 'exp'>): {
  token: string;
  sessionId: string;
  expiresAt: string;
} {
  const sid = crypto.randomUUID();
  const exp = Date.now() + 5 * 60 * 1000; // 5-minute ephemeral token
  const full: VoiceSessionPayload = { sid, ...payload, exp };
  const bodyB64 = Buffer.from(JSON.stringify(full)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', VOICE_TOKEN_SECRET)
    .update(bodyB64)
    .digest('base64url');
  return {
    token: `${bodyB64}.${sig}`,
    sessionId: sid,
    expiresAt: new Date(exp).toISOString(),
  };
}

function verifyVoiceSessionToken(token: string): VoiceSessionPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [bodyB64, sig] = parts;
  const expected = crypto
    .createHmac('sha256', VOICE_TOKEN_SECRET)
    .update(bodyB64)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf-8')) as VoiceSessionPayload;
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function redactPII(text: string): string {
  return text
    .replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, '[REDACTED-ID]')
    .replace(/\b\d{11,18}\b/g, '[REDACTED-NUMBER]')
    .replace(/(otp\s*[:=-]?\s*)\d{4,6}/gi, '$1[REDACTED]');
}

function detectPIIWarning(text: string): string | null {
  const cleaned = text.replace(/[\s-]/g, '');
  if (/\b\d{12}\b/.test(cleaned)) {
    return 'Aadhaar-length number was automatically redacted before processing. KaamSetu never stores or needs Aadhaar numbers.';
  }
  if (/\b(otp|one\s*time\s*password)\s*[:=-]?\s*\d{4,6}\b/i.test(text)) {
    return 'OTP digits were automatically redacted. Never share OTPs with any assistant.';
  }
  if (/\b\d{13,18}\b/.test(cleaned)) {
    return 'Bank account-length number was automatically redacted. Share only whether DBT seeding is active.';
  }
  return null;
}

const SYSTEM_BASE = `You are KaamSetu, an independent AI preparation assistant helping citizens in India prepare paperwork for Central and State Government welfare schemes.
Rules you MUST follow strictly:
1. Clearly stay an independent preparation aid — NOT a government website. Never guarantee approval or official eligibility.
2. NEVER ask for Aadhaar numbers, bank account numbers, PAN numbers, IFSC codes, passwords, or OTPs.
3. Keep answers plain, warm, practical, and easy to read aloud (3-5 short sentences max when answering voice questions).
4. Always reference official .gov.in portals when mentioning where to submit.
5. Respond in the requested Indian language (if English is requested, respond in simple English; if Hindi/Marathi/Tamil/Telugu/Bengali/etc., respond naturally in that language and script).`;

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));

  // Optional proxy to the Java 21 Spring Boot backend (backend-springboot/) when SPRING_BOOT_URL is configured
  const rawSpringUrl = (process.env.SPRING_BOOT_URL || '').trim().replace(/\/+$/, '');
  const springBootBase = /^https?:\/\/[^/]+/.test(rawSpringUrl) ? rawSpringUrl : '';

  app.get('/healthz', (_req: Request, res: Response) => {
    res.json({ ok: true, service: 'kaamsetu-frontend', proxyTarget: springBootBase || 'embedded' });
  });

  if (springBootBase) {
    app.use('/api', async (req: Request, res: Response) => {
      try {
        const targetUrl = `${springBootBase}${req.originalUrl}`;
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (req.headers.cookie) headers.cookie = req.headers.cookie;
        if (req.headers.authorization) headers.authorization = req.headers.authorization;
        const uidHeader = req.headers['x-kaamsetu-uid'];
        if (typeof uidHeader === 'string') headers['x-kaamsetu-uid'] = uidHeader;

        const init: RequestInit = {
          method: req.method,
          headers,
        };
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          init.body = JSON.stringify(req.body ?? {});
        }
        const upstream = await fetch(targetUrl, init);
        const setCookie = upstream.headers.get('set-cookie');
        if (setCookie) {
          res.setHeader('set-cookie', setCookie);
        }
        const text = await upstream.text();
        res.status(upstream.status);
        res.type(upstream.headers.get('content-type') || 'application/json');
        res.send(text);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unable to reach Spring Boot backend.';
        res.status(502).json({ error: `Spring Boot backend unreachable: ${message}` });
      }
    });
  }

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      backend: 'express',
      geminiConfigured: Boolean(getGeminiClient()),
      schemeCount: BACKEND_SCHEMES.length,
      liveVoiceEnabled: Boolean(liveAi),
    });
  });

  // Backend Scheme Catalog API (all 43 Central + 28 States + 8 UTs schemes served from server)
  app.get('/api/schemes', (req: Request, res: Response) => {
    const level = typeof req.query.level === 'string' ? req.query.level.toLowerCase() : 'all';
    const state = typeof req.query.state === 'string' ? req.query.state.toLowerCase() : 'all';
    const sector = typeof req.query.sector === 'string' ? req.query.sector : 'All';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

    const filtered = BACKEND_SCHEMES.filter((s) => {
      if (level !== 'all' && s.level !== level) return false;
      if (state !== 'all' && s.level === 'state' && s.stateCode !== state) return false;
      if (sector !== 'All' && s.sector.toLowerCase() !== sector.toLowerCase()) return false;
      if (q) {
        const hay = `${s.name} ${s.shortName} ${s.stateLabel} ${s.sector} ${s.summary} ${s.portalLabel}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    res.json({ count: filtered.length, schemes: filtered });
  });

  app.get('/api/schemes/:id', (req: Request, res: Response) => {
    const scheme = BACKEND_SCHEMES.find((s) => s.id === req.params.id);
    if (!scheme) {
      res.status(404).json({ error: 'Scheme not found.' });
      return;
    }
    res.json(scheme);
  });

  // Live Scheme Discovery & Sync via Gemini + Google Search Grounding
  app.post('/api/schemes/discover', async (req: Request, res: Response) => {
    try {
      const rawQuery = typeof req.body?.query === 'string' ? redactPII(req.body.query.trim()) : '';
      const rawState = typeof req.body?.stateName === 'string' ? redactPII(req.body.stateName.trim()) : '';
      if (!rawQuery || rawQuery.length < 3) {
        res.status(400).json({ error: 'Enter a Central or State scheme name to discover and sync.' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Live scheme discovery requires GEMINI_API_KEY in Settings > Secrets.',
        });
        return;
      }

      // Step 1: Grounded search on official Indian government portals
      const searchPrompt = [
        `Research the official Indian government welfare scheme: "${rawQuery}"${rawState ? ` (State/UT focus: ${rawState})` : ''}.`,
        'Return factual details strictly from official .gov.in or .nic.in sources: full official name, whether it is Central or State level, state name, benefit summary, official portal URL, key eligibility checks (3 questions), and required preparation documents (3-4 documents).',
        'Never ask for or invent Aadhaar, bank account numbers, or personal PII.',
      ].join('\n');

      const grounded = await ai.interactions.create({
        model: 'gemini-helium',
        input: searchPrompt,
        system_instruction: SYSTEM_BASE,
        tools: [{ type: 'google_search' }],
        store: false,
      });

      const sources: Array<{ url: string; title?: string }> = [];
      const seenUrls = new Set<string>();
      for (const step of grounded.steps ?? []) {
        if (step.type === 'model_output') {
          for (const block of step.content ?? []) {
            if (block.type === 'text') {
              for (const ann of block.annotations ?? []) {
                if (ann.type === 'url_citation' && ann.url && !seenUrls.has(ann.url)) {
                  seenUrls.add(ann.url);
                  sources.push({ url: ann.url, title: ann.title });
                }
              }
            }
          }
        }
      }

      const researchNotes = grounded.output_text?.trim() || rawQuery;

      // Step 2: Convert grounded research into a strict SchemeDefinition JSON matching Firestore schema
      const schemeSchema = {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Lowercase slug with underscores only, e.g. pm_surya_ghar' },
          name: { type: 'string' },
          shortName: { type: 'string' },
          level: { type: 'string', enum: ['central', 'state'] },
          stateCode: { type: 'string', description: 'Lowercase 2-letter code like mh, up, od, or "all" for central' },
          stateLabel: { type: 'string', description: '"Central Govt" or Indian State/UT name' },
          sector: { type: 'string', enum: ['Agriculture', 'Health', 'Welfare', 'Housing', 'Education', 'Employment'] },
          summary: { type: 'string' },
          portalUrl: { type: 'string' },
          portalLabel: { type: 'string' },
          benefitLine: { type: 'string' },
          documentHint: { type: 'string' },
          questions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                shortLabel: { type: 'string' },
                title: { type: 'string' },
                subtitle: { type: 'string' },
                why: { type: 'string' },
                linkedChecklistId: { type: 'string' },
                options: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string' },
                      hint: { type: 'string' },
                      effectStatus: { type: 'string', enum: ['ready', 'needs_confirmation', 'missing'] },
                      effectNote: { type: 'string' },
                    },
                    required: ['label', 'hint', 'effectStatus'],
                  },
                },
              },
              required: ['id', 'shortLabel', 'title', 'subtitle', 'why', 'options'],
            },
          },
          checklist: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                description: { type: 'string' },
                defaultStatus: { type: 'string', enum: ['ready', 'needs_confirmation', 'missing', 'not_checked'] },
                nextStepHint: { type: 'string' },
              },
              required: ['id', 'title', 'description', 'defaultStatus', 'nextStepHint'],
            },
          },
        },
        required: [
          'id', 'name', 'shortName', 'level', 'stateCode', 'stateLabel',
          'sector', 'summary', 'portalUrl', 'portalLabel', 'benefitLine',
          'documentHint', 'questions', 'checklist',
        ],
      };

      const structured = await ai.interactions.create({
        model: 'gemini-helium',
        input: [
          `Convert this grounded research about "${rawQuery}" into a clean KaamSetu scheme schema JSON.`,
          'Provide 3 concise intake questions (2-3 options each) and 3-4 document checklist items linked by id.',
          'Prefer official .gov.in URLs found in the research.',
          `Grounded research:\n${researchNotes}`,
          sources.length > 0 ? `Cited URLs:\n${sources.map((s) => s.url).join('\n')}` : '',
        ].join('\n\n'),
        system_instruction: SYSTEM_BASE,
        generation_config: { thinking_level: 'low' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: schemeSchema,
        },
        store: false,
      });

      const parsed = JSON.parse(structured.output_text || '{}') as Record<string, unknown>;
      const validSectors = new Set(['Agriculture', 'Health', 'Welfare', 'Housing', 'Education', 'Employment']);
      const slugBase = String(parsed.id || parsed.shortName || rawQuery)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 56) || `scheme_${Date.now()}`;

      const level = parsed.level === 'state' ? 'state' : 'central';
      const stateCodeRaw = String(parsed.stateCode || (level === 'central' ? 'all' : 'in'))
        .toLowerCase()
        .replace(/[^a-z]/g, '')
        .slice(0, 12);
      const stateCode = stateCodeRaw.length >= 2 ? stateCodeRaw : level === 'central' ? 'all' : 'in';

      const rawPortalUrl = String(parsed.portalUrl || sources[0]?.url || 'https://www.myscheme.gov.in').trim();
      const safePortalUrl = /^https?:\/\//i.test(rawPortalUrl)
        ? rawPortalUrl.slice(0, 290)
        : `https://${rawPortalUrl}`.slice(0, 290);
      const portalLabel = String(parsed.portalLabel || safePortalUrl.replace(/^https?:\/\/(www\.)?/i, '').split('/')[0] || 'myscheme.gov.in').slice(0, 115);

      const sector = validSectors.has(String(parsed.sector)) ? String(parsed.sector) : 'Welfare';
      const todayLabel = new Date().toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });

      const rawChecklist = Array.isArray(parsed.checklist) && parsed.checklist.length > 0
        ? parsed.checklist.slice(0, 8)
        : [
            {
              id: 'identity_doc',
              title: 'Official Identity & Residence Proof',
              description: 'Confirm your state residence / identity certificate matches your application name.',
              defaultStatus: 'needs_confirmation',
              nextStepHint: 'Keep original proof ready before visiting the official portal or CSC.',
            },
          ];

      const rawQuestions = Array.isArray(parsed.questions) && parsed.questions.length > 0
        ? parsed.questions.slice(0, 6)
        : [
            {
              id: 'eligibility_check',
              shortLabel: 'Eligibility',
              title: `Do you meet the primary eligibility criteria for ${String(parsed.shortName || rawQuery)}?`,
              subtitle: 'Check official guidelines before applying.',
              why: 'Ensures you prepare only applicable documents.',
              linkedChecklistId: String((rawChecklist[0] as Record<string, unknown>)?.id || 'identity_doc'),
              options: [
                { label: 'Yes, confirmed', hint: 'Matches official criteria', effectStatus: 'ready' },
                { label: 'Not sure yet', hint: 'Need to check official portal', effectStatus: 'needs_confirmation' },
              ],
            },
          ];

      const normalizedScheme: BackendScheme = {
        id: slugBase,
        name: String(parsed.name || rawQuery).trim().slice(0, 155),
        shortName: String(parsed.shortName || parsed.name || rawQuery).trim().slice(0, 75),
        level,
        stateCode,
        stateLabel: String(parsed.stateLabel || (level === 'central' ? 'Central Govt' : rawState || 'State Govt')).trim().slice(0, 75),
        sector,
        summary: String(parsed.summary || researchNotes).trim().slice(0, 480),
        portalUrl: safePortalUrl,
        portalLabel,
        verifiedDate: `Synced ${todayLabel}`,
        rulesStatus: 'ready',
        benefitLine: String(parsed.benefitLine || 'Verify official benefit details on portal').trim().slice(0, 230),
        documentHint: String(parsed.documentHint || 'Keep identity, bank DBT seeding, and category/residence papers ready').trim().slice(0, 230),
        questions: rawQuestions,
        checklist: rawChecklist,
        sampleDoc: {
          fileName: `${slugBase}_sample_checklist.pdf`,
          fileSize: '420 KB',
          pages: '1 page',
          excerptTitle: `${String(parsed.shortName || rawQuery).slice(0, 60)} — Sample Verification Paper`,
          excerptLines: [
            `Scheme: ${String(parsed.name || rawQuery).slice(0, 100)}`,
            `Official Portal: ${portalLabel}`,
            'Only non-sensitive preparation fields are extracted (Zero-PII).',
          ],
          fields: [
            {
              id: 'applicant_name',
              label: 'Applicant Name',
              value: 'Sample Citizen',
              confidence: 0.96,
              pageRef: 'Page 1',
            },
            {
              id: 'state_region',
              label: 'State / Region',
              value: String(parsed.stateLabel || 'India').slice(0, 60),
              confidence: 0.95,
              pageRef: 'Page 1',
            },
          ],
        },
      };

      // Upsert into runtime catalog so subsequent GET /api/schemes calls include it
      const existingIdx = BACKEND_SCHEMES.findIndex((s) => s.id === normalizedScheme.id);
      if (existingIdx >= 0) {
        BACKEND_SCHEMES[existingIdx] = normalizedScheme;
      } else {
        BACKEND_SCHEMES.unshift(normalizedScheme);
      }

      res.json({
        scheme: normalizedScheme,
        sources: sources.slice(0, 5),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to discover scheme right now.';
      res.status(502).json({ error: message });
    }
  });

  // Ephemeral Voice Session Token Minting (mirrors Spring Session token minting for Live Voice)
  app.post('/api/voice/session-token', (req: Request, res: Response) => {
    if (!liveAi) {
      res.status(503).json({
        error: 'Live Voice requires GEMINI_API_KEY in Settings > Secrets.',
      });
      return;
    }
    const { schemeName, schemePortal, languageName, checklistSummary } = req.body ?? {};
    const minted = mintVoiceSessionToken({
      schemeName: redactPII(String(schemeName || 'General Central & State Schemes')).slice(0, 160),
      schemePortal: String(schemePortal || 'india.gov.in').slice(0, 120),
      languageName: String(languageName || 'English').slice(0, 40),
      checklistSummary: redactPII(String(checklistSummary || '')).slice(0, 500),
    });

    res.json({
      token: minted.token,
      sessionId: minted.sessionId,
      expiresAt: minted.expiresAt,
      model: 'gemini-4-live',
      wsPath: '/ws/live',
    });
  });

  // Voice & Scheme Q&A endpoint
  app.post('/api/voice-ask', async (req: Request, res: Response) => {
    try {
      const { question, languageName, schemeName, schemePortal, checklistSummary } = req.body ?? {};
      if (!question || typeof question !== 'string' || !question.trim()) {
        res.status(400).json({ error: 'Please provide a question.' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Assistant service is not configured yet. Please check GEMINI_API_KEY in Settings > Secrets.',
        });
        return;
      }

      const privacyWarning = detectPIIWarning(question);
      const safeQuestion = redactPII(question.trim());
      const safeChecklist = typeof checklistSummary === 'string' ? redactPII(checklistSummary) : '';

      const prompt = [
        `Active scheme: ${schemeName || 'General Central & State Schemes'} (${schemePortal || 'india.gov.in'})`,
        `Preferred reply language: ${languageName || 'English'}`,
        safeChecklist ? `Current checklist status: ${safeChecklist}` : '',
        `Citizen question: ${safeQuestion}`,
      ]
        .filter(Boolean)
        .join('\n');

      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        input: prompt,
        system_instruction: `${SYSTEM_BASE}\nReturn a helpful spoken-friendly answer and 2 concise follow-up question suggestions in the requested language.`,
        generation_config: { thinking_level: 'low' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              answer: { type: 'string', description: 'Concise, warm, read-aloud friendly answer in the requested language.' },
              followUps: {
                type: 'array',
                items: { type: 'string' },
                description: 'Two short follow-up questions the citizen can ask next.',
              },
            },
            required: ['answer', 'followUps'],
          },
        },
        store: false,
      });

      const raw = interaction.output_text?.trim() || '{}';
      const parsed = JSON.parse(raw) as { answer?: string; followUps?: string[] };

      res.json({
        answer: parsed.answer || 'Please check the official government portal for exact guidelines.',
        followUps: Array.isArray(parsed.followUps) ? parsed.followUps.slice(0, 2) : [],
        privacyWarning,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to process voice question.';
      res.status(502).json({ error: message });
    }
  });

  // Preparation Workspace multi-turn chat endpoint
  app.post('/api/chat', async (req: Request, res: Response) => {
    try {
      const { message, history, languageName, schemeName, schemePortal, checklistSummary } = req.body ?? {};
      if (!message || typeof message !== 'string' || !message.trim()) {
        res.status(400).json({ error: 'Message cannot be empty.' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Assistant service is not configured yet. Please check GEMINI_API_KEY in Settings > Secrets.',
        });
        return;
      }

      const privacyWarning = detectPIIWarning(message);
      const safeMessage = redactPII(message.trim());
      const safeHistory = Array.isArray(history)
        ? history
            .slice(-6)
            .map((h: { role?: string; text?: string }) => {
              const roleLabel = h.role === 'user' ? 'Citizen' : 'KaamSetu';
              return `${roleLabel}: ${redactPII(String(h.text || ''))}`;
            })
            .join('\n')
        : '';

      const prompt = [
        `Active scheme: ${schemeName || 'General Central & State Schemes'} (${schemePortal || 'india.gov.in'})`,
        `Preferred reply language: ${languageName || 'English'}`,
        checklistSummary ? `Checklist status: ${redactPII(String(checklistSummary))}` : '',
        safeHistory ? `Recent conversation:\n${safeHistory}` : '',
        `Citizen: ${safeMessage}`,
      ]
        .filter(Boolean)
        .join('\n\n');

      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        input: prompt,
        system_instruction: `${SYSTEM_BASE}\nHelp the user prepare paperwork step by step. Use clear plain prose without markdown clutter or raw code.`,
        generation_config: { thinking_level: 'low' },
        store: false,
      });

      const answer = interaction.output_text?.trim() || 'I could not generate a reply. Please verify details on the official portal.';
      res.json({ answer, privacyWarning });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to reach assistant.';
      res.status(502).json({ error: message });
    }
  });

  // Multimodal transient document extraction endpoint
  app.post('/api/extract-document', async (req: Request, res: Response) => {
    try {
      const { base64Data, mimeType, fileName, schemeName, languageName } = req.body ?? {};
      if (!base64Data || typeof base64Data !== 'string' || !mimeType || typeof mimeType !== 'string') {
        res.status(400).json({ error: 'Uploaded file data and MIME type are required.' });
        return;
      }

      const allowedMime = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
      if (!allowedMime.includes(mimeType)) {
        res.status(400).json({ error: 'Please upload a PDF, JPG, PNG, or WEBP document.' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Document reader is not configured yet. Please check GEMINI_API_KEY in Settings > Secrets.',
        });
        return;
      }

      const contentType = mimeType === 'application/pdf' ? 'document' : 'image';
      const prompt = [
        `Inspect this uploaded document (${fileName || 'paper'}) to help a citizen prepare paperwork for: ${schemeName || 'Indian government scheme'}.`,
        `Preferred label/note language: ${languageName || 'English'}.`,
        'Extract ONLY non-sensitive preparation fields (e.g., Applicant/Landholder name, Land area, District & State, Income amount, Card/Certificate type, Issue/Validity date).',
        'CRITICAL PRIVACY RULE: NEVER output Aadhaar numbers, PAN numbers, bank account numbers, phone numbers, or passwords. Mask them if visible.',
        'Provide a short 3-5 line plain-text excerpt summary and realistic confidence scores (0.0 to 1.0) for each extracted field. Mark needsCheck=true if any field is blurry, handwritten, partial, or uncertain.',
      ].join('\n');

      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        input: [
          {
            type: contentType,
            mime_type: mimeType,
            data: base64Data,
          },
          {
            type: 'text',
            text: prompt,
          },
        ],
        system_instruction: SYSTEM_BASE,
        generation_config: { thinking_level: 'low' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              excerptTitle: { type: 'string' },
              excerptLines: {
                type: 'array',
                items: { type: 'string' },
              },
              fields: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    label: { type: 'string' },
                    value: { type: 'string' },
                    confidence: { type: 'number' },
                    pageRef: { type: 'string' },
                    needsCheck: { type: 'boolean' },
                    helperNote: { type: 'string' },
                  },
                  required: ['id', 'label', 'value', 'confidence', 'pageRef', 'needsCheck'],
                },
              },
            },
            required: ['excerptTitle', 'excerptLines', 'fields'],
          },
        },
        store: false,
      });

      const raw = interaction.output_text?.trim() || '{}';
      const parsed = JSON.parse(raw) as {
        excerptTitle?: string;
        excerptLines?: string[];
        fields?: Array<{
          id: string;
          label: string;
          value: string;
          confidence: number;
          pageRef: string;
          needsCheck: boolean;
          helperNote?: string;
        }>;
      };

      const sanitizedLines = (parsed.excerptLines || []).slice(0, 6).map((line) => redactPII(String(line)));
      const sanitizedFields = (parsed.fields || []).slice(0, 6).map((f, idx) => ({
        id: f.id || `field_${idx + 1}`,
        label: redactPII(String(f.label || `Field ${idx + 1}`)),
        value: redactPII(String(f.value || '')),
        confidence: Math.max(0, Math.min(1, Number(f.confidence) || 0.7)),
        pageRef: String(f.pageRef || 'Page 1'),
        needsCheck: Boolean(f.needsCheck || Number(f.confidence) < 0.78),
        helperNote: f.helperNote ? redactPII(String(f.helperNote)) : undefined,
      }));

      res.json({
        excerptTitle: parsed.excerptTitle || 'DOCUMENT EXCERPT',
        excerptLines: sanitizedLines.length > 0 ? sanitizedLines : ['Document scanned transiently (no permanent copy saved).'],
        fields: sanitizedFields,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not read document.';
      res.status(502).json({ error: message });
    }
  });

  // Grounded official portal rule check via Google Search grounding
  app.post('/api/verify-official', async (req: Request, res: Response) => {
    try {
      const { schemeName, portalUrl, languageName } = req.body ?? {};
      if (!schemeName || typeof schemeName !== 'string') {
        res.status(400).json({ error: 'Scheme name is required.' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Official rule search requires GEMINI_API_KEY in Settings > Secrets.',
        });
        return;
      }

      const prompt = [
        `Check the latest official required documents and key eligibility reminders for the Indian government scheme: "${schemeName}" (official portal: ${portalUrl || 'gov.in'}).`,
        `Reply language: ${languageName || 'English'}.`,
        'Summarize in 3 short plain sentences focused strictly on paperwork preparation and recent official updates. Prefer .gov.in sources.',
      ].join('\n');

      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        input: prompt,
        system_instruction: SYSTEM_BASE,
        tools: [{ type: 'google_search' }],
        store: false,
      });

      const sources: Array<{ url: string; title?: string }> = [];
      const seen = new Set<string>();
      for (const step of interaction.steps ?? []) {
        if (step.type === 'model_output') {
          for (const block of step.content ?? []) {
            if (block.type === 'text') {
              for (const ann of block.annotations ?? []) {
                if (ann.type === 'url_citation' && ann.url && !seen.has(ann.url)) {
                  seen.add(ann.url);
                  sources.push({ url: ann.url, title: ann.title });
                }
              }
            }
          }
        }
      }

      res.json({
        summary:
          interaction.output_text?.trim() ||
          'Please verify the latest checklist directly on the official government portal.',
        sources: sources.slice(0, 5),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to verify official rules right now.';
      res.status(502).json({ error: message });
    }
  });

  // Multilingual Text-to-Speech endpoint using Gemini 3.8 Flash Lite TTS (unary WAV)
  app.post('/api/tts', async (req: Request, res: Response) => {
    try {
      const { text, language } = req.body ?? {};
      if (!text || typeof text !== 'string' || !text.trim()) {
        res.status(400).json({ error: 'Text is required for speech generation.' });
        return;
      }

      if (!audioAi) {
        res.status(503).json({ error: 'TTS service not configured.' });
        return;
      }

      const safeText = redactPII(text.trim().slice(0, 1200));
      const langCode = typeof language === 'string' && language.trim() ? language.trim() : 'en-IN';

      const interaction = await audioAi.interactions.create({
        model: 'gemini-3.8-flash-lite-tts',
        input: [
          {
            type: 'text',
            text: safeText,
            annotations: [
              {
                type: 'speech_metadata',
                style: 'Warm, calm, clear civic helpdesk guide speaking slowly for easy understanding',
              },
            ],
          },
        ],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [
            {
              language: langCode,
              voice: 'Kore',
            },
          ],
        },
        store: false,
      });

      const audio = interaction.output_audio;
      if (!audio?.data) {
        res.status(502).json({ error: 'No audio returned by TTS model.' });
        return;
      }

      res.json({
        audioBase64: audio.data,
        mimeType: audio.mime_type || 'audio/wav',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not synthesize audio.';
      res.status(502).json({ error: message });
    }
  });

  // Cross-browser audio transcription endpoint using Gemini 3.5 Transcribe (v1beta)
  app.post('/api/transcribe', async (req: Request, res: Response) => {
    try {
      const { audioBase64, mimeType, languageName } = req.body ?? {};
      if (!audioBase64 || typeof audioBase64 !== 'string') {
        res.status(400).json({ error: 'Recorded audio data is required.' });
        return;
      }

      if (!audioAi) {
        res.status(503).json({
          error: 'Voice transcription requires GEMINI_API_KEY in Settings > Secrets.',
        });
        return;
      }

      const baseMime =
        typeof mimeType === 'string' && mimeType.trim()
          ? mimeType.split(';')[0].trim().toLowerCase()
          : 'audio/webm';
      const allowedAudioMimes = [
        'audio/webm',
        'audio/mp4',
        'audio/m4a',
        'audio/mpeg',
        'audio/mp3',
        'audio/wav',
        'audio/ogg',
        'audio/aac',
      ];
      if (!allowedAudioMimes.includes(baseMime)) {
        res.status(400).json({ error: `Unsupported audio format: ${baseMime}` });
        return;
      }

      const prompt = `Transcribe this spoken citizen question accurately${
        languageName ? ` (expected language: ${languageName})` : ''
      }. Return only the spoken words as plain text with no extra commentary.`;

      const interaction = await audioAi.interactions.create({
        model: 'gemini-3.5-transcribe',
        input: [
          {
            type: 'audio',
            data: audioBase64,
            mime_type: baseMime === 'audio/m4a' ? 'audio/mp4' : baseMime,
          },
          {
            type: 'text',
            text: prompt,
          },
        ],
        store: false,
      });

      const rawText = (interaction.output_text || '').trim();
      if (!rawText) {
        res.status(422).json({ error: 'Could not detect speech in the recording. Please speak clearly and try again.' });
        return;
      }

      const privacyWarning = detectPIIWarning(rawText);
      const transcript = redactPII(rawText);
      res.json({ transcript, privacyWarning });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to transcribe audio.';
      res.status(502).json({ error: message });
    }
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req: Request, res: Response) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  const server = http.createServer(app);

  // Real-time Gemini Live voice bridge (/ws/live) authenticated via minted ephemeral session tokens
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    if (url.pathname !== '/ws/live') {
      socket.destroy();
      return;
    }
    const token = url.searchParams.get('token') || '';
    const verified = verifyVoiceSessionToken(token);
    if (!verified || !liveAi) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, verified);
    });
  });

  wss.on('connection', async (clientWs: WebSocket, sessionMeta: VoiceSessionPayload) => {
    if (!liveAi) {
      clientWs.close(1011, 'Live AI not configured');
      return;
    }

    let liveSession: Awaited<ReturnType<typeof liveAi.live.connect>> | null = null;
    try {
      const instruction = [
        SYSTEM_BASE,
        `Active scheme: ${sessionMeta.schemeName} (${sessionMeta.schemePortal}).`,
        `Speak warmly in ${sessionMeta.languageName}. Keep replies concise (2-4 short sentences).`,
        sessionMeta.checklistSummary ? `Current checklist: ${sessionMeta.checklistSummary}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      liveSession = await liveAi.live.connect({
        model: 'gemini-4-live',
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
          },
          systemInstruction: instruction,
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            if (clientWs.readyState !== 1) return;
            const sc = message.serverContent;
            if (sc?.inputTranscription?.text) {
              clientWs.send(
                JSON.stringify({ inputTranscript: redactPII(sc.inputTranscription.text) })
              );
            }
            if (sc?.outputTranscription?.text) {
              clientWs.send(
                JSON.stringify({ outputTranscript: redactPII(sc.outputTranscription.text) })
              );
            }
            for (const part of sc?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                clientWs.send(JSON.stringify({ audio: part.inlineData.data }));
              }
            }
            if (sc?.interrupted) {
              clientWs.send(JSON.stringify({ interrupted: true }));
            }
          },
          onerror: (err: unknown) => {
            if (clientWs.readyState === 1) {
              const msg = err instanceof Error ? err.message : 'Live session error.';
              clientWs.send(JSON.stringify({ error: msg }));
            }
          },
          onclose: () => {
            if (clientWs.readyState === 1) {
              clientWs.close();
            }
          },
        },
      });

      if (clientWs.readyState === 1) {
        clientWs.send(JSON.stringify({ ready: true, sessionId: sessionMeta.sid }));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not open Gemini Live session.';
      if (clientWs.readyState === 1) {
        clientWs.send(JSON.stringify({ error: msg }));
        clientWs.close();
      }
      return;
    }

    clientWs.on('message', (raw) => {
      if (!liveSession) return;
      try {
        const parsed = JSON.parse(raw.toString()) as { audio?: string; text?: string };
        if (parsed.audio) {
          liveSession.sendRealtimeInput({
            audio: { data: parsed.audio, mimeType: 'audio/pcm;rate=16000' },
          });
        } else if (parsed.text) {
          liveSession.sendRealtimeInput({ text: redactPII(parsed.text) });
        }
      } catch {
        // Ignore malformed frame
      }
    });

    clientWs.on('close', () => {
      try {
        liveSession?.close();
      } catch {
        // Ignore close errors
      }
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`KaamSetu server listening on http://localhost:${PORT} (${BACKEND_SCHEMES.length} schemes loaded)`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start KaamSetu server:', err);
  process.exit(1);
});
