/**
 * Toutes les fonctions IA de Consult sont centralisées ici.
 *
 * Les fonctions publiques valident leurs entrées et leurs sorties, et
 * convertissent les erreurs du SDK en AiError. Les workers peuvent ainsi
 * distinguer les erreurs temporaires (à réessayer) des erreurs permanentes.
 */

import 'dotenv/config';
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import type { ExtractedNeeds } from './repositories/analyse.repository';
import { newAnalyseDataSchema, type NewAnalyseDataSchema } from './zod.schemas/analyse.schema';

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
    throw new Error('GEMINI_API_KEY is missing');
}

const ai = new GoogleGenAI({ apiKey });
const MODEL = 'gemini-2.5-flash';
const AI_TIMEOUT_MS = 45_000;

export const PROMPT_VERSION = '1';

export type AiErrorCode =
    | 'TIMEOUT'
    | 'RATELIMIT'
    | 'UNAVAILABLE'
    | 'INVALID_OUTPUT'
    | 'EMPTY_OUTPUT'
    | 'BAD_REQUEST';

/**
 * Erreur normalisée destinée aux fonctions IA et aux workers.
 * `retryable` indique si une nouvelle tentative peut raisonnablement réussir.
 */
export class AiError extends Error {
    constructor(
        public readonly code: AiErrorCode,
        message: string,
        public readonly retryable: boolean,
        cause?: unknown,
    ) {
        super(message, { cause });
        this.name = 'AiError';
    }
}

/**
 * Convertit les erreurs hétérogènes du SDK en erreurs métier stables.
 * Les messages renvoyés aux utilisateurs ne contiennent pas le corps brut
 * de la requête ni les détails internes de l'API.
 */
export function toAiError(error: unknown): AiError {
    if (error instanceof AiError) {
        return error;
    }

    const sdkError = (typeof error === 'object' && error !== null
        ? error
        : {}) as { name?: string; message?: string; status?: number; statusCode?: number };
    const status = sdkError.status ?? sdkError.statusCode;
    const message = sdkError.message ?? '';

    if (
        sdkError.name === 'TimeoutError'
        || sdkError.name === 'AbortError'
        || /abort|timeout/i.test(message)
    ) {
        return new AiError('TIMEOUT', 'Gemini request timed out', true, error);
    }

    if (status === 429) {
        return new AiError('RATELIMIT', 'Gemini rate limit reached', true, error);
    }

    if (status === 408) {
        return new AiError('TIMEOUT', 'Gemini request timed out', true, error);
    }

    if (typeof status === 'number' && status >= 500) {
        return new AiError('UNAVAILABLE', 'Gemini is temporarily unavailable', true, error);
    }

    return new AiError('BAD_REQUEST', 'Gemini rejected the request', false, error);
}

/**
 * Exécute une requête Gemini avec un timeout et une seule forme de gestion
 * d'erreur pour toutes les fonctionnalités IA.
 */
async function generateText(contents: string, config?: {
    responseMimeType?: string;
    responseJsonSchema?: unknown;
    temperature?: number;
}): Promise<string> {
    try {
        const response = await ai.models.generateContent({
            model: MODEL,
            contents,
            config: {
                candidateCount: 1,
                abortSignal: AbortSignal.timeout(AI_TIMEOUT_MS),
                ...config,
            },
        });

        const text = response.text?.trim();
        if (!text) {
            throw new AiError('EMPTY_OUTPUT', 'Gemini returned an empty response', true);
        }

        return text;
    } catch (error) {
        throw toAiError(error);
    }
}

/**
 * Crée un titre court pour la nouvelle conversation.
 * Le résultat est vérifié ici : un titre trop long est une sortie invalide
 * qui pourra être retentée par withRetry dans le worker.
 */
export async function generateTitle(description: string): Promise<string> {
    const cleanDescription = description.trim();
    if (!cleanDescription) {
        throw new AiError('BAD_REQUEST', 'A project description is required', false);
    }

    const prompt = [
        'Tu es un architecte logiciel qui aide à cadrer des projets.',
        'Propose un titre clair, fidèle à la description et dans la langue de celle-ci.',
        'Le titre doit contenir au maximum trois mots.',
        'Réponds uniquement par le titre, sans guillemets ni explication.',
        '',
        'Description du projet :',
        cleanDescription,
    ].join('\n');

    const title = (await generateText(prompt, { temperature: 0.2 }))
        .replace(/^["'“”]+|["'“”]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();

    if (!title || title.split(' ').length > 3) {
        throw new AiError('INVALID_OUTPUT', 'Gemini returned an invalid project title', true);
    }

    return title;
}

const levelSchema = z.enum(['low', 'medium', 'high']);
const extractedNeedsSchema = z.object({
    schemaVersion: z.literal(1),
    project: z.object({
        name: z.string().nullable(),
        summary: z.string(),
        type: z.enum([
            'web_app',
            'mobile_app',
            'desktop_app',
            'game',
            'api_backend',
            'cli_tool',
            'data_ml',
            'iot_embedded',
            'other',
        ]),
        typeDetail: z.string().nullable(),
        sector: z.string().nullable(),
        stage: z.enum(['idea', 'prototype', 'mvp', 'production_rewrite']).nullable(),
        platforms: z.array(z.enum(['web', 'ios', 'android', 'windows', 'macos', 'linux'])),
    }),
    scale: z.object({
        expectedUsers: z.number().int().nonnegative().nullable(),
        concurrentUsers: z.number().int().nonnegative().nullable(),
        growthExpectation: z.enum(['stable', 'moderate', 'fast', 'unknown']),
        dataVolume: z.enum(['small', 'medium', 'large', 'unknown']),
        traffic: levelSchema.nullable(),
    }),
    features: z.array(z.object({
        name: z.string(),
        priority: z.enum(['must', 'should', 'nice']),
    })),
    technicalRequirements: z.object({
        realtime: z.boolean().nullable(),
        offlineSupport: z.boolean().nullable(),
        authentication: z.array(z.enum(['email_password', 'oauth', 'sso', 'none'])),
        payments: z.boolean().nullable(),
        fileStorage: z.boolean().nullable(),
        search: z.boolean().nullable(),
        aiFeatures: z.boolean().nullable(),
        seo: z.boolean().nullable(),
        multiLanguage: z.boolean().nullable(),
        thirdPartyIntegrations: z.array(z.string()),
        dataModel: z.enum(['relational', 'document', 'graph', 'timeseries', 'unknown']),
        performanceCritical: z.boolean().nullable(),
    }),
    security: z.object({
        sensitiveData: z.boolean().nullable(),
        compliance: z.array(z.enum(['rgpd', 'hipaa', 'pci_dss', 'other'])),
        securityLevel: levelSchema.nullable(),
    }),
    constraints: z.object({
        budget: z.object({
            level: z.enum(['none', 'low', 'medium', 'high']).nullable(),
            amount: z.number().nonnegative().nullable(),
            currency: z.string().nullable(),
            period: z.enum(['one_time', 'monthly', 'yearly']).nullable(),
        }),
        timeline: z.object({
            deadlineWeeks: z.number().nonnegative().nullable(),
            urgency: levelSchema.nullable(),
        }),
        infrastructure: z.object({
            hosting: z.enum(['cloud', 'on_premise', 'hybrid', 'serverless', 'unknown']),
            preferredProvider: z.string().nullable(),
            mustBeFreeTier: z.boolean().nullable(),
        }),
        licensing: z.enum(['open_source_only', 'commercial_ok', 'unknown']),
        other: z.array(z.string()),
    }),
    team: z.object({
        size: z.number().int().nonnegative().nullable(),
        soloDeveloper: z.boolean().nullable(),
    }),
    preferences: z.object({
        preferredTechnologies: z.array(z.string()),
        excludedTechnologies: z.array(z.string()),
        priorities: z.array(z.enum([
            'performance',
            'scalability',
            'simplicity',
            'cost',
            'time_to_market',
            'maintainability',
            'security',
        ])),
        maintenanceHorizon: z.enum(['short', 'medium', 'long']).nullable(),
    }),
    meta: z.object({
        confidence: z.number().min(0).max(1),
        missingInfo: z.array(z.string()),
        ambiguities: z.array(z.string()),
        lastUpdatedFrom: z.enum(['form', 'chat']),
    }),
});

/**
 * Transforme les informations du formulaire en besoins structurés.
 * Les informations inconnues sont représentées par null, "unknown" ou une
 * liste vide selon le champ; le modèle ne doit pas inventer de contraintes.
 */
export async function extractNeeds(
    data: NewAnalyseDataSchema,
    lastUpdatedFrom: ExtractedNeeds['meta']['lastUpdatedFrom'] = 'form',
): Promise<ExtractedNeeds> {
    const parsedInput = newAnalyseDataSchema.safeParse(data);

    if (!parsedInput.success) {
        throw new AiError('BAD_REQUEST', 'The project information is invalid', false, parsedInput.error);
    }

    const prompt = [
        'Tu es un architecte logiciel et un ingénieur des exigences.',
        'Analyse les informations fournies et retourne un objet JSON correspondant exactement au schéma demandé.',
        'N’invente pas les informations absentes : utilise null, "unknown" ou une liste vide, selon le champ.',
        'Les plateformes, fonctionnalités et préférences doivent être déduites uniquement si les données les justifient.',
        `La valeur de meta.lastUpdatedFrom doit être "${lastUpdatedFrom}".`,
        'Rédige les champs descriptifs dans la langue utilisée par le demandeur.',
        '',
        'Informations du projet :',
        JSON.stringify(parsedInput.data),
    ].join('\n');

    const text = await generateText(prompt, {
        temperature: 0.1,
        responseMimeType: 'application/json',
        responseJsonSchema: z.toJSONSchema(extractedNeedsSchema),
    });

    let json: unknown;
    try {
        json = JSON.parse(text);
    } catch (error) {
        throw new AiError('INVALID_OUTPUT', 'Gemini returned malformed JSON', true, error);
    }

    const parsedNeeds = extractedNeedsSchema.safeParse(json);
    if (!parsedNeeds.success) {
        throw new AiError('INVALID_OUTPUT', 'Gemini returned needs that do not match the schema', true, parsedNeeds.error);
    }

    // On impose la provenance fournie par l'appelant, même si le modèle
    // ignore cette instruction dans sa réponse.
    return {
        ...parsedNeeds.data,
        meta: {
            ...parsedNeeds.data.meta,
            lastUpdatedFrom,
        },
    };
}
