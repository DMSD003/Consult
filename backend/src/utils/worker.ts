import { AiError, extractNeeds, generateTitle } from '../gemini';
import { AnalyseRepository } from '../repositories/analyse.repository';
import { newAnalyseDataSchema } from '../zod.schemas/analyse.schema';
import { prisma } from '../configs/db';
import { AnalysisType, Analysis} from "@prisma/client";

const WORKER_POLL_INTERVAL_MS = 1_000;
const MAX_ATTEMPTS = 3;
const BASE_RETRY_DELAY_MS = 1_000;

const analyseRepository = new AnalyseRepository();  

const sleep = (ms:number) => new Promise ((r) => setTimeout(r, ms));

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

}


/** 
 * Traite n'importe quelle analyse couteuse
*/
export const processAnalysis = async (analysis: Analysis): Promise<unknown> => {
    const input = (analysis.input as Record<string, any>) || {};

    switch(analysis.type) {
        case AnalysisType.GENERATE_STACKS:
            // 1- enregistrer les données et extraire les besoins
        const needs = extractNeeds(analysis.input);
            // 2- extraire les données en BD
            // 3- croiser les données avec classement et toutes les sauvegardes 
            // return les 3 stacks générées
            break;

        case AnalysisType.UPDATE_REQUIREMENTS:
            // 1- Mettre à jour les nouveaux besoins
            // 2- Recommencer le processus de génération de stacks
            // Return le résultat
            break;

        case AnalysisType.GENERATE_DELIVRABLES:
            // 1- à partir de ce qu'on a en BD sur la stack choisie, on Génère un ou plusieurs livrable
            //return le résultat
            break;

        case AnalysisType.ANALYSE_REPO:
            // 1- Analyser le repo et tout ce qui y est lié
            // 2- return le résultat
    }
};

/**
 * Execute une analyse et libère le worker à la fin
 */
 
const runAnalysis = async (analysis: Analysis): Promise<void> => {

}


export async function workerLoop(): Promise<void> {

    // La boucle qui va permettre de lancer les workers indéfiniment
    while(true) {
        try { 
            // Premiere étape: trouver une analyse avec le status "pending"
            const job = await analyseRepository.getJob();
            if (!job) {
                sleep(1000);
                continue;
            }
            // Seconde étape: prendre la tâche (deux workers ne peuvent pas prendre la même tâche)
            const took = await prisma.analysis.updateMany({
                where: {id: job.id, status: "Pending"},
                data: {status: "Running"}
            });

            // Si count === 0 alors un autre worker a déja pris la tâche
            if (took.count === 0) {
                continue;
            }

            try {
                await withRetry({operation: () => processAnalysis(job), operationName: `${job.type}`});

                await prisma.analysis.update({
                    where: {id: job.id},
                    data: {
                        status:"Completed", 
                    }
                });
            } catch(e:any) {
                await prisma.analysis.update({
                    where: {id: job.id},
                    data: {
                        status: "Failled",
                        error: e?.message || "Unknown error",
                    }
                });
            }
        } catch(error) {
            console.error("Erreur au niveau du workerLoop", error);
            sleep(3000);
        }
    }
}


