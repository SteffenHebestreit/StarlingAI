/**
 * The sounds of a German word. German is written nearly as it is said, so the word is rewritten, rule
 * by rule, until every letter in it is one sound.
 *
 * Most rules are about the e. In the syllable that is stressed it is said in full, as in "See" or
 * "Bett"; in most others hardly at all, as in "Bitte". Nobody writes down which is which, nor where a
 * part of a compound begins (Fahr-stuhl), so the rules go by the letters that meet only there.
 */
import { englishSounds } from "./englishSounds";
import { letterSounds } from "./letterSounds";
import type { Sound } from "./mouthShapes";
import type { SaidSound } from "./speechSounds";

/** Said as in English, wherever in a word and with a German ending too: "Headset", "Webcam", "checken". */
const ENGLISH = new RegExp(
  "((?:pipe(?!t)|byte|view|(?:time|guide|base)line|(?<=[dfnt]|air|pipe)line(?!a)|cache|release|(?<=bu)dget|gadget|widget|manage(?:ment)?|stream|cam(?![ei]|p[eu])|fire|branch(?!e)|high|" +
  "[flrn]ight|design(?!ier)|spam|unity|dash|account|(?<![kmnz])air|^image|default|^game|^dead|hacker|^fans?$|feature|tooth|blue|" +
  "flyer|head|[mpc]atch|token|^source|jazz|tablet(?!t)|screen|style|(?<![rs]|^a|[bd]a|[abe]u|[hk]o)ch(?:at|eck|ip)|save(?!r\\w)|feedback|" +
  "beamer|bike|meet|hype(?!r(?!link|loop|text))|sauce|traffic|crew|shirt|review|team|andy|business|cluster|commit(?!t)|develop|event(?!u|il)|framework|" +
  "google|reminder|sandwich|snack|stores?$|^(?:android|apple|call|claude$|coding|edge$|files?$|firmware|freeware|galaxy|github|" +
  "inbox|ip(?:ad|hone)|macbook|onedrive|password|pence|play(?:list|station)|powerpoint|python|shareware|sky(?:line|pe)|slack|spotify|" +
  "telegram(?!m)|uber$|youtube))(?:e?[rn]$)?)",
  "i",
);

/**
 * Rules, with blanks between them. Every one works on what those before it have made of the word, and there
 * are three kinds:
 *
 * - "ph>f" makes an f of every ph.
 * - "/ti/on|en>zi" does such a thing only between what stands before the first slash, here nothing, and
 *   what stands behind the second one, here "on" or "en".
 * - "[Sd]Enk", with no ">", is a part of words in which the e is said as it is written there: "nachdenken",
 *   "Geschenk". Any other e in it may be said either way.
 *
 * S is sch, C the ch of "ich", E an e said in full and @ a weak one, which an r after a vowel is as well. A
 * colon follows a long vowel, and Z is an s that no later rule makes an S. A new line begins a part of a
 * compound, which is then read like a word of its own. V is any vowel and K any consonant.
 */
const RULES = (
  // Upgrade. Parts of compounds: Miet-erhöhung, Post-eingang, Fahr-rad, Such-ergebnis, Home-office.
  "pgrade>pgrEd ...//erhöh|eing|zeit|tas|anl|rad|zah|erstatt|stund|los|bett|taus|stof|helf|werk|eis$|dr|sy|ergebn|prüf|geb|telef|offi>\n " +
  // Foreign words. Job, Jeans, Jury; Deal; Google, Notebook; Update, Backup, Upload, Ketchup; Loop; Coach, Couch.
  "/j/ob|ogg|e[ae]|ou|ury>S ^[dlS]/ea/[nlds]>i /oo/[dgkmn]|l(?!og)>u update>apdEt ackup>Ekap ^up>ap [^or]/up/$>ap l/oo/p>u (ou|coa)/ch/>tS " +
  // Cloud, Layout, but Route; Browser, Show; Trainer, Trailer, Mail, E-Mail; Mayer, Display; News; Ski, but Skizze; live, Timer.
  "/ou/[nd]|t(?![eiu])>au ou>u /ow/n|s?er>au /ow/s?$>o tr?/ai/n|ler>E m/ai/l(?!and|änd)>E ^/e/mE>i [bm]/[ae]y/.>ai (?<!u)ay(?![ad]|s[aeiou])>E ay>ai (?<!n)new>niu " +
  "^ski(?![lnpz])>Si ^K+/i/[fkmnv]e$|me[ra]>ai " +
  // Microsoft; Xbox; WhatsApp; Instagram.
  "^m/i/cro>ai ^/x/K>ix ^wh>w [ae]gr/a/m$>E " +
  // Homepage, but Papagei; Interface, but Facette; Workshop; Download, Toaster; Niveau; Computer; Button; Server, Service, Office;
  // Steak; Baby; Laptop; Software; Scanner; App; Website; User; Code, but Codex; Safe.
  "page(?!i)>pES face(?!t)>fEs w/o/rk>ö /oa/r?d|st|tS>o eau$>o omp/u/t>ju utton>atn (?<!s)s/er/ver|vic>ör ice>is " +
  "steak>ZtEk baby>bEbi l/a/pt>E (soft|hard|firm|^mal)w/are/>Er sc/a/n>E ^|b|ts/a/pps?$>E bsite>bsait ^/u/ser>ju cod/e(?!x)/> safe>sEf " +
  // Chef, Chance, Charme; Recherche; Branche; Restaurant; Toilette; Saison; Orange; Garage, Etage, Montage, Massage; Ingenieur; Karriere.
  "(?<!ho|[au])/ch/ef|anc|arm>S cherch>SErS ran/ch/>S aurant>orak to/i/l>a aiso>Eso ^orang/e/>Se ar|et|[^v]o[rn]?t|[mp]ass/ag/e>aS genieu>SEniö arriEr " +
  // Two vowels that are said apart: deinstallieren, Protein, Koffein; Museum, Jubiläum.
  "^d(?=..ns)|rot|ff/ei/n>Ei [sl]/[eä]u/m$|ms>Eu " +
  // Consonants written with several letters, or with one that has several sounds. In "auffallen" the f is said twice.
  // Buch, but euch; Chor; ich; wechseln, but höchste; sechste, wächst.
  "sschen>sCn cch>k sch>S (^ab|au.|v.r)(?<=(.))(?=\\2)>$1\n [ao]|(?<![eä])u/ch/>k ^/ch/[aolr]>k ch>C V/Cs/(?!t)>x se|^wä/Cs/>x " +
  "ph>f qu>kw tz>zz /c/[eiy]>s c>k /sh/$|op>S ^sh>S " +
  // St and sp: Stern, unsterblich; Bahnsteig, Beispiel, Pressesprecher; Wachstum, Transport, Dienstreise, Arbeitsplatz; gestern, Donnerstag; Fahrstuhl, bestimmt.
  "^(un)?/s/[tp]>S /s/t([aä]nd|ell|art|ei[gn]|ah|ift|ud|eue)|pie|preC>S wak|is|tran|dien|([hbk]ei|äf|Saf)t/s/>Z " +
  "/s/trak|p(l[^i]|ek|u[nz]|ol)|t([bfghklmswyCS]|i[gnS]|er|e(s?[mt]?$|n)|ag|$)>Z K(?<![bgn])|(a|ei?|h)n|rg|[bg]e|zu|ab/s/[tp]>S Z>s " +
  // Endings, and what begins with an i: fertig; geimpft, beinhalten, beurteilen; Ferien; Familie; Station, Aktie; Klient, speziell, but vielleicht; Liebe.
  "(?<!e)/ig/$|[stk]>iC [bg]@i(mp|nh|rr)|u[nr] VK+i@n(?!e|[itu]|st|z$) ([io]l|in|[uö]d|kt|ser)i@$ /ti/on|at|en|@>zi " +
  "(?<!d)iEtt|(?<!vie)ll|n[tiz] (?<!e)/ieh?/>i: " +
  // Vowels written with several letters: beenden, geeignet; See; Friseur; ein; Boykott; Hockey; heute, Häuser.
  "[bg]@e[hin] ee>E: ../eur/e?n?s?$|i>ö@ ei>ai o/y/>i ey>i [eä]u>oü " +
  // An h that is said: woher, beheben; and one that only makes a vowel long: gehen, Uhr. Party; Yoga.
  "th>t (da|wo)hE [bg]@he[bflmrz] /eh/K|e|$>E: [aäoöuüi]/h/K|e|i|$>: /y/s?$>i ^y>j " +
  // Every other e. What fits first decides.
  "el|at@m " + // Element, Atem
  "l|am|oßEl " + // parallel, Kamel, Großeltern
  "mEri|sa|ter " + // numerisch, Parmesan, Quadratmeter
  "fEnst " + // Schaufenster
  "vollEnd " + // vollenden
  "gElb$ " + // Eigelb
  "tErmin " + // Liefertermin
  "zEnt " + // Zentrum
  "kommErz " + // Kommerz
  "bE[st]en " + // Besen, anbeten
  "(^in|x)tErn(e[^t])?$ " + // intern, extern, but Internet
  "dEmi " + // Akademie
  "[ahj]|^|^a[gt]|konz|erm|[gr]esE " + // Israel, vorher, je; erinnern; Agenda, Athen; Konzern; Vermerk; gesendet, Reserve
  // Hilfe; Telefon; wesentlich, Abenteuer, Nasentropfen; benehmen; geordnet; Galerie, künstlerisch, Schauspielerin.
  "@$|fon$|nt[lor]|ne:|orK|ri[:Sn] " +
  "^K*E[lnrs]K|ne(?!nn|s) " + // gelten, Benzin, gern, beste; Generation, but benennen, genesen
  "b@g|rn " + // unbegrenzt, silberne
  "[Sd]Enk(?![aor]) " + // Geschenk, nachdenken, but Kundenkarte
  // Kontext; Effekt, Kassette, alternativ, verlernt, getestet; Josef, Beta, interne, Tendenz; Becher, angeblich; vegetarisch;
  // entdecken; vergessen; Dezember; Ergebnis; geben, dieselbe; Tabelle; genial; Kernenergie.
  "Ex|([kt]|rna|rn|s?te)t|(f|ta|rne|nz)$|bliC|C|tar|kk|ss|mK|bn|l?be|ll|niV|nergi " +
  // Küchentisch, Taschentuch, dauern, außerirdisch, Wasserhahn, Gipfel, Feuerkraft, Eigentum; beobachten; übergießen, Würfel; Attentat;
  // atmet; Bindeglied, Notebook; treffend; Ladegerät; verwirrend; Jahresende.
  "V([CSuß]|ss|pf|ig?)|^b|ü(b|rf)|tt|atm|nd|not|ff|ad|irr|:r?@ " +
  "k@n[tz] " + // Wochentag, Krankenzimmer
  "g@g(?!e?n)|K*a " + // gegeben, but Gegner, gegen; Gegenteil
  "nt@r " + // Unternehmen, Internet
  // Video; lebendig; erlebt, Moment; verletzt; Umgebung, Kollege; Semester; Energie; gemeldet.
  "Eo|ndiK|[bn]t|zz|[bh]ung|g|ster|rgi|ld " +
  "[lmps]|Vk|(r|ag|la)n|abEt " + // Athlet, Komet, Trompete; Paket; Internet, Magnet, Planet; Alphabet
  "v|Kb|StErK " + // zuverlässig, Nürnberg, unsterblich
  "[bg]|Vs|ed@ " + // unbekannt, gefunden; tausend; jedem
  "dEm " + // außerdem
  "[rS]|rdErbe " + // Kulturerbe, Glasscherbe, verderben
  "Ef?a " + // Ideal, Artefakt
  "mod|^K*E " + // modern; der, Februar
  "@rko|[nrs]$ " + // Benutzerkonto; helfen, Helfer
  "d|[mr]m|ev|[oru]v@ " + // Bodennebel; Himmel, Marmelade; Level, Nervenklinik
  "pEz|r?s " + // tapezieren, Hauptperson
  // bewerten; Konferenz, Kopfschmerz, konkret; Lavendel; Referent, Gelenk; sofern, Hotel; Problem; System; zuerst, unerwartet; gesperrt;
  // inszeniert; Experte.
  "w|K[fmr]|v|e[fl]?|o[ft]|bl|yst|un?|Sp|sz|xpE " +
  "sEnd|rK|lV " + // absenden, konservativ, feindselig
  // erledigt; Material, intensiv; vorlesen; Molekül, bemerken; Lizenzen; Rezept; erkennen, but Firmenname; Laternen; genetisch.
  "Ed|ri|nsi|sV|r?k|nz|pK|nn(?![au]m)|rne|tiS " +
  "al|e[nr]EK*e " + // Kalender; Wochenende, Gartenerde
  "e>@ " +
  // What is left. The weak e of "Regel" and "haben" is not said at all, but that of "kommen" and "folgenden" is.
  "^E|vE/r/V>@ K(?<!([mnr]|ng|@nd)(?=@n))/@/[nl](?!V)> ^(ai|u|a)ng>$1tk V/n/k>g dt>t aa:?>a: oo:?>o: ng>k z+>ts x>ks (K)\\1>$1 " +
  "(?!a)V:?/r/(?!V)>@ @@>@ " +
  // Sounds that look alike on the lips.
  "b|p>m v|w>f d|n>t g|q>k ß>s ä>E y>ü"
).split(" ").map((rule): [RegExp, string] => {
  const [letters, said] = (/>/.test(rule) ? rule : rule.replace(/(.*)([E@])(.*)/, "$1/e/$3>$2").replace(/e(?!\/)/g, "[eE@]")).split(">") as [string, string];
  // The letters themselves are looked for first: some browsers would else go back over what stands before each letter of a word.
  return [new RegExp(letters.replace(/(.*)\/(.*)\/(.*)/, "(?=$2)(?<=$1)$2(?=$3)").replace(/K/g, "(?:(?!V)[\\wß])").replace(/V/g, "[aeiouyäöüE@]"), "gm"), said];
});

/** The letters that do not have the name of their sound. */
const SOUNDS: Record<string, Sound> = { "@": "UH", ö: "OE", ü: "UE", S: "SH", C: "CH" };

/** What Germans make of the sounds that only English has: in "Chat", "Shirt", "Sandwich" and "Python". */
const WITH_ACCENT: Partial<Record<Sound, Sound>> = { AE: "E", ER: "OE", W: "F", TH: "S" };

/** The sounds of a part that is not English, with their usual length in seconds: a weak vowel, a long one, any other sound. */
const read = (part: string): SaidSound[] =>
  (RULES.reduce((text, [letters, said]) => text.replace(letters, said), part).match(/.:?/g) ?? []).map(
    ([letter, long]) => [SOUNDS[letter!] ?? (letter!.toUpperCase() as Sound), letter === "@" ? 0.055 : long ? 0.1 : 0.075]);

export function germanSounds(word: string): SaidSound[] {
  // The dots of an umlaut may be a sign of their own, and two letters one sign (ﬁ).
  const written = word.replace(/[^\p{L}\u0308]/gu, "").normalize("NFKC");
  // A letter that German does not have makes it a foreign word: Café, Złoty.
  if (/[^a-zäöüß]/i.test(written)) return letterSounds(written);
  return written.split(ENGLISH).flatMap((part, at) => (at % 2 ? englishSounds(part) : read(part.toLowerCase())))
    // The last sound of a word takes a little longer.
    .map(([sound, seconds], at, all) => [WITH_ACCENT[sound] ?? sound, all[at + 1] ? seconds : seconds + 0.025]);
}
