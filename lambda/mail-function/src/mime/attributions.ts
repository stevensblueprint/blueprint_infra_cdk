// Reply attributions, shared by the mail service (list excerpts) and the web inbox (folding quoted
// history). The web app's src/features/thread/attributions.ts is a byte-for-byte copy: edit this
// file in blueprint_infra_cdk, then run `npm run api-types:sync` in blueprint_mail. No imports.

/** A date or time in an attribution: "2026", "15:12" or "15h12". */
const DATED = String.raw`(?=.*(?:\b\d{4}\b|\b\d{1,2}[:h.]\d{2}\b))`;

/**
 * The attribution line a reply puts above quoted history, whole (joined if the client wrapped it), by
 * language. Each is anchored at both ends; other languages also need a date or time in the line, so a
 * sentence like "El equipo escribió:" in the message itself is never taken for one.
 */
const ATTRIBUTIONS: readonly RegExp[] = [
  /^On\s.*\bwrote:$/, // On Mon, Dec 7, 2026 at 3:12 PM Name <a@b> wrote:
  new RegExp(String.raw`^${DATED}El\s.+\sescribió:$`, "u"), // El lun, 7 dic 2026 a las 15:12, Name (<a@b>) escribió:
  new RegExp(String.raw`^${DATED}Le\s.+\sa\sécrit\s?:$`, "u"), // Le lun. 7 déc. 2026 à 15:12, Name <a@b> a écrit :
  new RegExp(String.raw`^${DATED}Am\s.+\sschrieb\s.+:$`, "u"), // Am Mo., 7. Dez. 2026 um 15:12 Uhr schrieb Name <a@b>:
  new RegExp(String.raw`^${DATED}Em\s.+\sescreveu:$`, "u"), // Em seg., 7 de dez. de 2026 às 15:12, Name <a@b> escreveu:
  new RegExp(String.raw`^${DATED}Il\s.+\sha\sscritto:$`, "u"), // Il giorno lun 7 dic 2026 alle ore 15:12 Name <a@b> ha scritto:
];

/** Longer than any real attribution; also keeps the patterns' backtracking small on a long line. */
const MAX_ATTRIBUTION = 500;

/** Whether `lines`, joined as one line, are a reply attribution in one of ATTRIBUTIONS' languages. */
export function isAttribution(lines: string[]): boolean {
  const joined = lines.map((l) => l.trim()).join(" ").normalize("NFC");
  return joined.length <= MAX_ATTRIBUTION && joined.endsWith(":") && ATTRIBUTIONS.some((re) => re.test(joined));
}
