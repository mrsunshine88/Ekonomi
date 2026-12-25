const NOISE_PATTERNS: RegExp[] = [
  /\.COM(?![A-Z0-9ÅÄÖ])/g,
  /(?<![A-Z0-9ÅÄÖ])(AB|AKTIEBOLAG|SVERIGE|AUTOGIRO|BG|PG|KORTKÖP|KORTTRANSAKTION|ÖVERFÖRING|SWISH|BETALNING|KONTO|INC|LLC)(?![A-Z0-9ÅÄÖ])/g
];

export function normalizeLearningString(name: string): string | null {
  let s = name.toUpperCase();

  for (const pattern of NOISE_PATTERNS) {
    s = s.replace(pattern, '');
  }

  s = s.replace(/[^A-Z0-9ÅÄÖ ]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();

  if (s.length < 3) {
    return null;
  }

  return s;
}
