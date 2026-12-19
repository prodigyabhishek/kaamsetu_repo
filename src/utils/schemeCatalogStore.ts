import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from '../firebase';
import type { GroundedSource, SchemeDefinition } from '../types';

const VALID_SECTORS = new Set<SchemeDefinition['sector']>([
  'Agriculture',
  'Health',
  'Welfare',
  'Housing',
  'Education',
  'Employment',
]);

function normalizeSchemeId(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

function buildFirestoreSchemePayload(
  scheme: SchemeDefinition,
  ownerId: string,
  includeCreatedAt: boolean
): Record<string, unknown> {
  const safeId = normalizeSchemeId(scheme.id) || `scheme_${Date.now()}`;
  const safeLevel: 'central' | 'state' = scheme.level === 'state' ? 'state' : 'central';
  const rawStateCode = (scheme.stateCode || (safeLevel === 'central' ? 'all' : 'in'))
    .toLowerCase()
    .replace(/[^a-z]/g, '')
    .slice(0, 16);
  const safeStateCode = rawStateCode.length >= 2 ? rawStateCode : safeLevel === 'central' ? 'all' : 'in';
  const safeSector: SchemeDefinition['sector'] = VALID_SECTORS.has(scheme.sector)
    ? scheme.sector
    : 'Welfare';
  const safeRulesStatus: 'ready' | 'check_official' =
    scheme.rulesStatus === 'check_official' ? 'check_official' : 'ready';

  const safeQuestions = (Array.isArray(scheme.questions) && scheme.questions.length > 0
    ? scheme.questions.slice(0, 12)
    : [
        {
          id: 'eligibility',
          shortLabel: 'Eligibility',
          title: `Do you meet the official criteria for ${scheme.shortName || scheme.name}?`,
          subtitle: 'Confirm before preparing papers.',
          why: 'Helps generate an accurate checklist.',
          options: [
            { label: 'Yes', hint: 'Matches criteria', effectStatus: 'ready' },
            { label: 'Not sure', hint: 'Check official portal', effectStatus: 'needs_confirmation' },
          ],
        },
      ]);

  const safeChecklist = (Array.isArray(scheme.checklist) && scheme.checklist.length > 0
    ? scheme.checklist.slice(0, 15)
    : [
        {
          id: 'identity',
          title: 'Identity & Residence Proof',
          description: 'Official identity and state residence proof.',
          defaultStatus: 'needs_confirmation',
          nextStepHint: 'Verify originals before visiting the official portal.',
        },
      ]);

  const safeSampleDoc = {
    fileName: String(scheme.sampleDoc?.fileName || `${safeId}_sample.pdf`).slice(0, 120),
    fileSize: String(scheme.sampleDoc?.fileSize || '400 KB').slice(0, 40),
    pages: String(scheme.sampleDoc?.pages || '1 page').slice(0, 40),
    excerptTitle: String(scheme.sampleDoc?.excerptTitle || `${scheme.shortName} Sample`).slice(0, 120),
    excerptLines: Array.isArray(scheme.sampleDoc?.excerptLines)
      ? scheme.sampleDoc.excerptLines.slice(0, 6).map((l) => String(l).slice(0, 160))
      : ['Non-sensitive preparation sample'],
    fields: Array.isArray(scheme.sampleDoc?.fields) ? scheme.sampleDoc.fields.slice(0, 8) : [],
  };

  const payload: Record<string, unknown> = {
    id: safeId,
    name: String(scheme.name || safeId).trim().slice(0, 160) || safeId,
    shortName: String(scheme.shortName || scheme.name || safeId).trim().slice(0, 80) || safeId,
    level: safeLevel,
    stateCode: safeStateCode,
    stateLabel: String(scheme.stateLabel || (safeLevel === 'central' ? 'Central Govt' : 'State Govt')).trim().slice(0, 80),
    sector: safeSector,
    summary: String(scheme.summary || 'Official Indian government welfare scheme.').trim().slice(0, 500),
    portalUrl: String(scheme.portalUrl || 'https://www.myscheme.gov.in').trim().slice(0, 300),
    portalLabel: String(scheme.portalLabel || 'myscheme.gov.in').trim().slice(0, 120),
    verifiedDate: String(scheme.verifiedDate || '2026').trim().slice(0, 40),
    rulesStatus: safeRulesStatus,
    benefitLine: String(scheme.benefitLine || 'See official portal for benefit details').trim().slice(0, 240),
    documentHint: String(scheme.documentHint || 'Prepare official identity and eligibility papers').trim().slice(0, 240),
    questions: safeQuestions,
    checklist: safeChecklist,
    sampleDoc: safeSampleDoc,
    isPublished: true,
    ownerId,
    updatedAt: serverTimestamp(),
  };

  if (includeCreatedAt) {
    payload.createdAt = serverTimestamp();
  }

  return payload;
}

/**
 * Reads published government schemes from Cloud Firestore (`schemes` collection).
 * Works for both unauthenticated and signed-in citizens via `where('isPublished', '==', true)`.
 */
export async function loadSchemesFromFirestore(): Promise<SchemeDefinition[]> {
  try {
    const q = query(
      collection(db, 'schemes'),
      where('isPublished', '==', true),
      limit(100)
    );
    const snap = await getDocs(q);
    const loaded: SchemeDefinition[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      if (typeof data.id === 'string' && typeof data.name === 'string') {
        loaded.push({
          id: data.id,
          name: data.name,
          shortName: String(data.shortName || data.name),
          level: data.level === 'state' ? 'state' : 'central',
          stateCode: String(data.stateCode || 'all'),
          stateLabel: String(data.stateLabel || 'Central Govt'),
          sector: VALID_SECTORS.has(data.sector) ? data.sector : 'Welfare',
          summary: String(data.summary || ''),
          portalUrl: String(data.portalUrl || 'https://www.myscheme.gov.in'),
          portalLabel: String(data.portalLabel || 'myscheme.gov.in'),
          verifiedDate: String(data.verifiedDate || 'Synced'),
          rulesStatus: data.rulesStatus === 'check_official' ? 'check_official' : 'ready',
          benefitLine: String(data.benefitLine || ''),
          documentHint: String(data.documentHint || ''),
          questions: Array.isArray(data.questions) ? data.questions : [],
          checklist: Array.isArray(data.checklist) ? data.checklist : [],
          sampleDoc: data.sampleDoc ?? {
            fileName: `${data.id}_sample.pdf`,
            fileSize: '400 KB',
            pages: '1 page',
            excerptTitle: `${data.shortName || data.name} Sample`,
            excerptLines: ['Non-sensitive preparation sample'],
            fields: [],
          },
        });
      }
    });
    return loaded;
  } catch (error) {
    console.warn('Firestore scheme catalog read fallback:', error);
    return [];
  }
}

/**
 * Merges Firestore DB schemes over backend seed schemes so newly synced schemes
 * appear first and all 43 base schemes remain available even before seeding.
 */
export function mergeSchemeCatalogs(
  backendSchemes: SchemeDefinition[],
  firestoreSchemes: SchemeDefinition[]
): SchemeDefinition[] {
  const map = new Map<string, SchemeDefinition>();
  for (const s of firestoreSchemes) {
    map.set(s.id, s);
  }
  for (const s of backendSchemes) {
    if (!map.has(s.id)) {
      map.set(s.id, s);
    }
  }
  return Array.from(map.values());
}

/**
 * Saves a single scheme (new or updated) into Cloud Firestore `schemes/{id}`.
 */
export async function saveSchemeToFirestore(scheme: SchemeDefinition): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) {
    throw new Error('Sign in with Google to persist schemes to Firestore.');
  }
  const safeId = normalizeSchemeId(scheme.id);
  const docPath = `schemes/${safeId}`;
  const ref = doc(db, 'schemes', safeId);

  let existingSnap;
  try {
    existingSnap = await getDoc(ref);
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, docPath);
  }

  if (existingSnap.exists()) {
    if (existingSnap.data()?.ownerId !== user.uid) {
      // Preserve existing owner's record rather than failing update ownership rules
      return;
    }
    const updateData = buildFirestoreSchemePayload(scheme, user.uid, false);
    delete updateData.id;
    delete updateData.ownerId;
    delete updateData.isPublished;
    try {
      await updateDoc(ref, updateData);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, docPath);
    }
  } else {
    const createData = buildFirestoreSchemePayload(scheme, user.uid, true);
    try {
      await setDoc(ref, createData);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, docPath);
    }
  }
}

/**
 * Explicitly seeds any base schemes missing from Cloud Firestore using batched writes.
 */
export async function syncCatalogToFirestore(
  allSchemes: SchemeDefinition[],
  existingFirestoreIds: Set<string>
): Promise<number> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) {
    throw new Error('Sign in with Google to sync the scheme catalog to Cloud Firestore.');
  }

  const missing = allSchemes.filter((s) => !existingFirestoreIds.has(normalizeSchemeId(s.id)));
  if (missing.length === 0) return 0;

  let written = 0;
  const CHUNK_SIZE = 20;
  for (let i = 0; i < missing.length; i += CHUNK_SIZE) {
    const chunk = missing.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    for (const scheme of chunk) {
      const safeId = normalizeSchemeId(scheme.id);
      const ref = doc(db, 'schemes', safeId);
      batch.set(ref, buildFirestoreSchemePayload(scheme, user.uid, true));
    }
    try {
      await batch.commit();
      written += chunk.length;
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'schemes');
    }
  }
  return written;
}

/**
 * Discovers a new Indian Central or State scheme via backend Gemini + Google Search grounding
 * and persists it to Cloud Firestore when authenticated.
 */
export async function discoverAndSyncScheme(
  schemeQuery: string,
  stateName?: string
): Promise<{
  scheme: SchemeDefinition;
  sources: GroundedSource[];
  persistedToFirestore: boolean;
}> {
  const res = await fetch('/api/schemes/discover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: schemeQuery, stateName }),
  });
  const data = (await res.json()) as {
    scheme?: SchemeDefinition;
    sources?: GroundedSource[];
    error?: string;
  };
  if (!res.ok || !data.scheme) {
    throw new Error(data.error || `Scheme discovery failed (${res.status})`);
  }

  let persistedToFirestore = false;
  if (auth.currentUser?.emailVerified) {
    await saveSchemeToFirestore(data.scheme);
    persistedToFirestore = true;
  }

  return {
    scheme: data.scheme,
    sources: data.sources ?? [],
    persistedToFirestore,
  };
}
