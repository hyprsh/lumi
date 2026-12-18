// Swiss Standard German: a user with the locale de-CH never sees and never gets stored a "ß". See docs/api.md.

/** True for a user whose locale is de-CH (in any letter case). */
export const isSwiss = (user: { locale: string }) => user.locale.toLowerCase() === "de-ch";

/** "ß" as "ss" and "ẞ" as "SS", nothing else. */
export const swiss = (text: string) => (/[ßẞ]/.test(text) ? text.replaceAll("ß", "ss").replaceAll("ẞ", "SS") : text);

/** `text` as the user writes it: Swiss for de-CH, unchanged for everyone else. */
export const spell = (user: { locale: string }, text: string) => (isSwiss(user) ? swiss(text) : text);
