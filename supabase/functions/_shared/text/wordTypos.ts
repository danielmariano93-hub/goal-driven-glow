// Erros de digitação de UMA letra (troca, falta, sobra ou duas letras invertidas) em palavras-chave.
// Gente digitando rápido no WhatsApp escreve "inetiro", "hábios", "compelto": a palavra-chave some e a
// pergunta cai no caminho errado. Este módulo é o único lugar que decide o que é "a mesma palavra".

/** Distância de edição ≤ 1 (Damerau, com transposição de letras vizinhas). */
export function oneEditAway(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length] <= 1;
}

/**
 * Troca por `vocabulary` cada palavra (texto já normalizado: minúsculo, sem acento) que esteja a uma letra de
 * uma palavra do vocabulário. Palavras curtas (< `minLength`) ficam como estão, porque nelas uma letra muda o
 * sentido ("todo"/"tudo").
 */
export function fixWordTypos(normalized: string, vocabulary: readonly string[], minLength = 6): string {
  return normalized.split(" ").map((word) => {
    if (word.length < minLength || vocabulary.includes(word)) return word;
    return vocabulary.find((target) => oneEditAway(word, target)) ?? word;
  }).join(" ");
}
