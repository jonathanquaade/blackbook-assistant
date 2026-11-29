/** A person Jonathan could be referring to: a Review queue entry or an index result. */
export interface Person {
  id: string;
  name: string;
  source: "queue" | "index";
}

const fold = (value: string) => value.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, " ").trim();

/** People whose full name appears in the text, as whole words. Only real entries can match; nobody is invented. */
export function matchPeople(text: string, people: Person[], selfId?: string): Person[] {
  const haystack = ` ${fold(text)} `;
  const seen = new Set<string>();
  return people.filter((person) => {
    const name = fold(person.name);
    if (!name || name.length < 4 || person.id === selfId || seen.has(person.id)) return false;
    if (!haystack.includes(` ${name} `)) return false;
    seen.add(person.id);
    return true;
  });
}

/** Capitalised two or three word sequences, the likely names to look up in the index. */
export function candidateNames(text: string): string[] {
  return [...new Set(text.match(/\p{Lu}[\p{L}'’-]+(?: \p{Lu}[\p{L}'’-]+){1,2}/gu) ?? [])].slice(0, 3);
}
