export interface TitleClassificationResult {
  title: string;
  allowed: boolean;
  posSim: number;
  negSim: number;
  margin: number;
  matchedNeg?: string | null;
  method: string;
}

export function classifyJobTitlesBatch(
  titles: string[],
  opts?: { dbPath?: string; prototypesPath?: string; offlineOnly?: boolean }
): Promise<TitleClassificationResult[]>;
