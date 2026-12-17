export const VAT_RATE = 0.18;
export const QUOTE_CURRENCY = 'ILS';

// Only setup, machine time and historical USD amounts use the legacy conversion.
export const LEGACY_USD_TO_ILS = 3.7;
const ilsPerGram = { PLA: 0.1, PETG: 0.1, TPU: 0.15 } as const;

export function isMaterial(value: string): value is keyof typeof ilsPerGram {
  return Object.hasOwn(ilsPerGram, value);
}

export function calculateUnitPrice(
  material: keyof typeof ilsPerGram,
  weightg: number,
  timeSeconds: number,
) {
  const setupCost = 7 * LEGACY_USD_TO_ILS;
  const materialCost = weightg * ilsPerGram[material];
  const printTimeCost = (timeSeconds / 3600) * 0.9 * LEGACY_USD_TO_ILS;
  return {
    setupCost,
    materialCost,
    printTimeCost,
    total: setupCost + materialCost + printTimeCost,
  };
}
