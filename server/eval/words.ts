// Checks the saved text of an evaluation case for words that must, or must not, appear. Case is ignored.

/** One problem per keyword missing from the text and per absent word found in it. */
export function wordProblems(text: string, keywords: string[] = [], absent: string[] = []): string[] {
  const lower = text.toLowerCase();
  return [
    ...keywords.filter((word) => !lower.includes(word.toLowerCase())).map((word) => `missing "${word}"`),
    ...absent.filter((word) => lower.includes(word.toLowerCase())).map((word) => `has "${word}"`),
  ];
}
