// Counts memory tags that are in the other language than the user's locale (issue #73), for `eval:extract` and
// `eval:judge`. Nothing in code knows a word's language, so two short word lists stand in for a dictionary: a tag is
// wrong when it is in the other language's list and not in the user's. Words in both lists, and names, never count.
// `unknown` is the share of tags in neither list, so the reader sees how much the lists cover.

import { sentenceLanguage } from "../src/speech-text.ts";

/** The language a user's tags are expected in: German for de… locales, English for the rest. */
export const tagLanguage = (locale: string) => (/^de(-|$)/i.test(locale) ? "German" : "English");

const words = (text: string) => new Set(text.split(/\s+/).filter(Boolean));

export const ENGLISH = words(`
  family children child kids parents mother father grandmother grandfather grandparents sister brother cousin aunt uncle
  friend friends neighbour neighbours school kindergarten homework exam teacher class university health doctor dentist
  pharmacy medicine illness allergy pain sleep work job office boss colleague meeting project career salary money
  budget savings insurance tax bank rent shopping groceries food dinner lunch breakfast cooking recipe vegetarian
  vegan fruit vegetables bread cake coffee tea drinks car bike bicycle train bus travel trip holiday vacation flight
  hotel birthday party gift present surprise wedding anniversary christmas easter appointment calendar reminder
  pets pet cat dog fish bird vet home house apartment kitchen bathroom garden balcony furniture repairs cleaning
  laundry heating music piano guitar violin singing concert movie film series book books reading game games gaming
  football swimming running cycling hiking training fitness weather clothes shoes hair preferences dislikes habits
  routine plans wishes language computer phone internet photos
`);

export const GERMAN = words(`
  familie kinder kind eltern mutter vater oma opa grosseltern großeltern schwester bruder cousine tante onkel freund
  freunde nachbar nachbarn schule kindergarten hausaufgaben prüfung pruefung lehrer lehrerin klasse universität
  gesundheit arzt zahnarzt apotheke medikamente krankheit allergie schmerzen schlaf arbeit job büro kollege
  kollegen besprechung projekt karriere gehalt geld budget ersparnisse versicherung steuer bank miete einkaufen
  einkauf lebensmittel essen abendessen mittagessen frühstück kochen rezept vegetarisch vegan obst gemüse brot kuchen
  kaffee tee getränke auto fahrrad rad zug bus reisen reise ausflug urlaub ferien flug hotel geburtstag feier party
  geschenk überraschung hochzeit jahrestag weihnachten ostern termin kalender erinnerung haustiere haustier katze
  hund fisch vogel tierarzt zuhause haus wohnung küche bad garten balkon möbel reparaturen putzen wäsche heizung
  musik klavier gitarre geige singen konzert kino film serie buch bücher lesen spiel spiele fussball fußball
  schwimmen laufen wandern training wetter kleidung schuhe haare vorlieben abneigungen gewohnheiten routine pläne
  wünsche sprache computer handy internet fotos
`);

/** Words that are right in both languages, so they never count. */
export const SHARED = words(
  "party hotel hobby sport baby film bus job computer internet training budget kindergarten bank vegan routine chef",
);
for (const word of SHARED) {
  ENGLISH.add(word);
  GERMAN.add(word);
}

export type TagCount = { wrong: string[]; total: number; unknown: number };

/** `tags` of all examples for a user whose tag language is `language`. */
export function countTags(tags: string[], language: "German" | "English"): TagCount {
  const [mine, other] = language === "German" ? [GERMAN, ENGLISH] : [ENGLISH, GERMAN];
  const result: TagCount = { wrong: [], total: 0, unknown: 0 };
  for (const raw of tags) {
    const tag = raw.trim().toLowerCase();
    result.total++;
    if (mine.has(tag)) continue;
    if (other.has(tag)) result.wrong.push(tag);
    else result.unknown++;
  }
  return result;
}

export function addCounts(a: TagCount, b: TagCount): TagCount {
  return { wrong: [...a.wrong, ...b.wrong], total: a.total + b.total, unknown: a.unknown + b.unknown };
}

export const emptyCount = (): TagCount => ({ wrong: [], total: 0, unknown: 0 });

/** The report line: `tags in the other language: 2 of 31 (red, blue); in neither list: 40%`. */
export function describeCount({ wrong, total, unknown }: TagCount): string {
  const share = total === 0 ? 0 : Math.round((unknown / total) * 100);
  return `tags in the other language: ${wrong.length} of ${total}${wrong.length ? ` (${wrong.join(", ")})` : ""}; in neither list: ${share}%`;
}

/**
 * How many of the saved texts are in another language than what the user wrote: memories keep the user's language.
 * The language is guessed from common words, so read the printed rows before trusting a small number.
 */
export function countTranslated(said: string, saved: string[]): number {
  const language = sentenceLanguage(said, "de");
  // Too short or undecided: nothing to compare with.
  if (language !== sentenceLanguage(said, "en")) return 0;
  return saved.filter((text) => sentenceLanguage(text, language) !== language).length;
}
