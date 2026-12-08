import { AiError, extractNeeds, generateTitle } from '../gemini';
import { AnalyseRepository } from '../repositories/analyse.repository';
import { newAnalyseDataSchema } from '../zod.schemas/analyse.schema';

const WORKER_POLL_INTERVAL_MS = 1_000;
const MAX_ATTEMPTS = 3;
const BASE_RETRY_DELAY_MS = 1_000;

const analyseRepository = new AnalyseRepository();  

/**
 * Only retry error that AI features have
 */
export async function withRetry<T>(
    operation: () => Promise<T>,
    operationName: string,
    maxAttempts = MAX_ATTEMPTS,
): Promise<T> {
    // Check the max attempts number
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
        throw new RangeError('maxAttempts must be a positive integer');
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            return await operation();
        } catch (error) {
            if (!(error instanceof AiError) || !error.retryable || attempt === maxAttempts) {
                throw error;
            }

            // Le délai exponentiel amortit la charge; le jitter évite que les
            // cinq workers relancent leurs requêtes exactement en même temps.
            const exponentialDelay = BASE_RETRY_DELAY_MS * (2 ** (attempt - 1));
            const jitter = Math.floor(Math.random() * BASE_RETRY_DELAY_MS);
            const delay = exponentialDelay + jitter;
            console.warn(
                `[worker] ${operationName} failed with ${error.code}; `
                + `retry ${attempt + 1}/${maxAttempts} in ${delay}ms`,
            );
            await sleep(delay);
        }
    }

    throw new Error('withRetry ended without a result');


    const sleep = (ms:number) => new Promise ((r) => setTimeout(r, ms));


/**
 * Une boucle consomme les analyses persistées. Chaque worker réclame un seul
 * travail à la fois; la réservation atomique est faite par le repository.
 */
export async function workerLoop(): Promise<void> {
    while(true) {
        const job = new AnalyseRepository()
        if (!job) sleep(1000);
    }
}

async function processAnalysis(
    analysisId: string,
    conversationId: number,
    rawInput: unknown,
): Promise<void> {
    // Les anciennes lignes stockent parfois input comme une chaîne JSON.
    // Les nouvelles lignes conservent l'objet JSON directement.
    let inputValue: unknown = rawInput;
    if (typeof rawInput === 'string') {
        try {
            inputValue = JSON.parse(rawInput);
        } catch (error) {
            throw new Error('Analysis input contains invalid JSON', { cause: error });
        }
    }

    const parsedInput = newAnalyseDataSchema.safeParse(inputValue);
    if (!parsedInput.success) {
        throw new Error('Analysis input does not match the project form schema', {
            cause: parsedInput.error,
        });
    }

    const input = parsedInput.data;
    const title = input.title?.trim()
        ? input.title.trim()
        : await withRetry(
            () => generateTitle(input.description),
            `generate title for analysis ${analysisId}`,
        );

    const needs = await withRetry(
        () => extractNeeds(input, 'form'),
        `extract needs for analysis ${analysisId}`,
    );

    await analyseRepository.completeAnalysis(analysisId, conversationId, title, needs);    


}
