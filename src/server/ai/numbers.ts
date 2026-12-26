const WORDS: Record<string, number> = {
  zero: 0, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13,
  fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, century: 100, fours: 4, sixes: 6, double: 2, twice: 2, triple: 3,
  duck: 0, brace: 2,
};

const HINGLISH: Record<string, number> = {
  do: 2, dono: 2, teen: 3, char: 4, chaar: 4, chauka: 4, chaukaa: 4, chowka: 4, paanch: 5, panch: 5, chhe: 6, che: 6, chhakka: 6, chakka: 6,
  chhakke: 6, chakke: 6, chauke: 4, saat: 7, aath: 8, nau: 9, das: 10, pachas: 50, pachaas: 50, sau: 100, shatak: 100,
};

/** Every number in a text, written as digits or words. "one" is left out: it is usually not a count. */
export function numbersIn(text: string, extra: Record<string, number> = {}): number[] {
  const digits = [...text.matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
  const words = [...text.toLowerCase().matchAll(/[a-z]+/g)].map((m) => WORDS[m[0]] ?? extra[m[0]]).filter((n) => n !== undefined);
  return [...digits, ...words];
}

/** True only if every number in the text already exists in the facts the model was given. */
export function onlyKnownNumbers(text: string, facts: unknown, hinglish = false): boolean {
  const known = new Set(numbersIn(JSON.stringify(facts)));
  return numbersIn(text, hinglish ? HINGLISH : {}).every((n) => known.has(n));
}
