import { expect, it } from "vitest";
import { englishSounds } from "./englishSounds";
import { germanSounds } from "./germanSounds";
import { letterSounds } from "./letterSounds";

const said = (word: string): string => germanSounds(word).map(([sound]) => sound).join(" ");
const seconds = (word: string): number[] => germanSounds(word).map(([, length]) => length);

/** The words of a table, each with the sounds it is made of behind it. */
const rows = (table: string): [string, string][] =>
  table.trim().split(/,\s+/).map((row) => row.split(/ (.*)/) as [string, string]);

it.each(rows(`
  Schule SH U L UH, Deutsch T O UE T SH, bisschen M I S CH T, Milch M I L CH, Bücher M UE CH UH, Buch M U K,
  auch A U K, Chor K O UH, Wechsel F E K S L, sechste S E K S T UH, wächst F E K S T, nächste T E CH S T UH,
  Zucker T S U K UH, Katze K A T S UH, Cent S E T T, Taxi T A K S I, Apfel A M F L, Phase F A S UH, Quelle K F E L UH,
  Qatar K A T A R, Theater T E A T UH, Finger F I K UH, Angebot A T K UH M O T, Eingang A I T K A K, Jahr J A R,
  Yoga J O K A, System S UE S T E M, Mitte M I T UH, auffallen A U F F A L T, abbauen A M M A U UH T,
  Feuchtigkeit F O UE CH T I CH K A I T, Bäuche M O UE CH UH, schwächste SH F E CH S T UH, Chaos K A O S,
  Chlor K L O UH, Christ K R I S T, Zucchini T S U K I T I, City S I T I, Lucy L U S I, ungefähr U T K UH F E UH,
  verrühren F E UH R UE R UH T, krabbeln K R A M L T
`))("reads the consonants of %s", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each(rows(`
  Fahrrad F A R R A T, rechtzeitig R E CH T T S A I T I CH, Hintereingang H I T T UH A I T K A K,
  Postleitzahl M O S T L A I T T S A L, Vanilleeis F A T I L UH A I S, geleistet K UH L A I S T UH T,
  eingebettet A I T K UH M E T UH T, mithelfen M I T H E L F T, Auftraggeber A U F T R A K K E M UH,
  Rückerstattung R UE K E UH SH T A T U K, neununddreißig T O UE T U T T T R A I S I CH, achttausend A K T T A U S T T,
  Hosentasche H O S T T A SH UH, Klebstoff K L E M SH T O F, Elektrowerkzeug E L E K T R O F E UH K T S O UE K,
  Betriebssystem M UH T R I M S S UE S T E M, Klimaanlage K L I M A A T L A K UH,
  Unteroffizier U T T UH O F I T S I UH, zweifellos T S F A I F L L O S, Lohnerhöhung L O T E UH H OE H U K,
  Abschlussprüfung A M SH L U S M R UE F U K
`))("hears where a part of %s begins", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each(rows(`
  Stern SH T E UH T, Sport SH M O UH T, Shop SH O M, Hauptstadt H A U M T SH T A T, Fahrstuhl F A R SH T U L,
  Zeitstempel T S A I T SH T E M M L, verstehen F E UH SH T E UH T, bestimmt M UH SH T I M T,
  zerstören T S E UH SH T OE R UH T, Autostunde A U T O SH T U T T UH, unterstützt U T T UH SH T UE T S T,
  anstrengend A T SH T R E K UH T T, Wortspiel F O UH T SH M I L, Gespräch K UH SH M R E CH, gespart K UH SH M A R T,
  Beispiel M A I SH M I L, Medizinstudent M E T I T S I T SH T U T E T T, Fernsteuerung F E UH T SH T O UE UH R U K,
  Pressesprecher M R E S UH SH M R E CH UH, Schwachstelle SH F A K SH T E L UH, Spinne SH M I T UH,
  bestellen M UH SH T E L T, vollständig F O L SH T E T T I CH, Zustand T S U SH T A T T, umsteigen U M SH T A I K T,
  bestochen M UH SH T O K T, bestechen M UH SH T E CH T, gestochen K UH SH T O K T, ersticken E UH SH T I K T,
  unsterblich U T SH T E UH M L I CH, zersplittert T S E UH SH M L I T UH T, ausgespuckt A U S K UH SH M U K T,
  Gestrüpp K UH SH T R UE M, Kontostand K O T T O SH T A T T, selbständig S E L M SH T E T T I CH,
  Neustart T O UE SH T A R T, Schornstein SH O UH T SH T A I T, Flugsteig F L U K SH T A I K, Diebstahl T I M SH T A L,
  Bleistift M L A I SH T I F T, freisprechen F R A I SH M R E CH T, Innenstadt I T UH T SH T A T,
  Einbahnstraße A I T M A T SH T R A S UH, Bergspitze M E UH K SH M I T S UH, Zustimmung T S U SH T I M U K
`))("hears that a part of %s begins with st or sp", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each(rows(`
  Fenster F E T S T UH, gestern K E S T UH T, Kosten K O S T T, Wespe F E S M UH,
  Installation I T S T A L A T S I O T, Rostock R O S T O K, Meinungsaustausch M A I T U K S A U S T A U SH,
  Austritt A U S T R I T, Geburtstag K UH M U UH T S T A K, Arbeitsplatz A R M A I T S M L A T S,
  Transport T R A T S M O UH T, Wachstum F A K S T U M, Wespen F E S M T, Knospen K T O S M T,
  Demonstranten T E M O T S T R A T T T, Instrument I T S T R U M E T T, Eingangstür A I T K A K S T UE UH,
  Herbstaktion H E UH M S T A K T S I O T, Frühjahrsputz F R UE J A R S M U T S,
  Aussichtspunkt A U S S I CH T S M U K K T, Verkehrspolizei F E UH K E UH S M O L I T S A I,
  Quartalsplan K F A R T A L S M L A T, Perspektive M E UH S M E K T I F UH, abstrakt A M S T R A K T,
  Arbeitspreis A R M A I T S M R A I S, Sicherheitsprotokoll S I CH UH H A I T S M R O T O K O L,
  Geschäftspartner K UH SH E F T S M A R T T UH, Dienstreise T I T S T R A I S UH, misstrauen M I S T R A U UH T,
  Bestseller M E S T S E L UH, Esstisch E S T I SH, Würstchen F UE UH S T CH T, garstig K A R S T I CH,
  Abstinenz A M S T I T E T T S, wusstest F U S T UH S T, höchstem H OE CH S T UH M, nächsten T E CH S T T,
  bestbesucht M E S T M UH S U K T, Höchstform H OE CH S T F O UH M, Borstgras M O UH S T K R A S,
  Relativitätstheorie R E L A T I F I T E T S T E O R I, erstklassig E UH S T K L A S I CH,
  päpstlich M E M S T L I CH, erstmals E UH S T M A L S, Höchstwert H OE CH S T F E UH T,
  Anschlusstyp A T SH L U S T UE M, Zuverlässigkeitsproblem T S U F E UH L E S I CH K A I T S M R O M L E M
`))("leaves the s of %s alone", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each(rows(`
  Bahnhof M A T H O F, Haustür H A U S T UE UH, woher F O H E UH, Freiheit F R A I H A I T, Uhr U UH, gehen K E UH T,
  sehr S E UH, früher F R UE UH, ruhig R U I CH, sieht S I T, beherrschen M UH H E UH SH T, daher T A H E UH,
  weshalb F E S H A L M, aushelfen A U S H E L F T, beheben M UH H E M T, beinhalten M UH I T H A L T T,
  Behebung M UH H E M U K, Fehlerbehebung F E L UH M UH H E M U K, behebt M UH H E M T, gehemmt K UH H E M T,
  gehetzt K UH H E T S T, geheftet K UH H E F T UH T, beherbergen M UH H E UH M E UH K T, behelligen M UH H E L I K T,
  weh F E, früh F R UE, Möhren M OE R UH T, leihen L A I UH T
`))("says the h of %s only where a part begins", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each(rows(`
  Liebe L I M UH, zwei T S F A I, Bayern M A I UH T, Hockey H O K I, heute H O UE T UH, Häuser H O UE S UH, See S E,
  Haar H A R, Boot M O T, beenden M UH E T T T, geimpft K UH I M M F T, Familie F A M I L I UH, Ferien F E R I UH T,
  Theorie T E O R I, Klient K L I E T T, speziell SH M E T S I E L, vielleicht F I L A I CH T, Museum M U S E U M,
  beeinflussen M UH A I T F L U S T, geehrt K UH E UH T, Meyer M A I UH, Boykott M O I K O T, Toyota T O I O T A,
  Protein M R O T E I T, Koffein K O F E I T, deinstallieren T E I T S T A L I R UH T,
  Deinstallation T E I T S T A L A T S I O T, Jubiläum J U M I L E U M, Petroleum M E T R O L E U M,
  Museums M U S E U M S, versäumt F E UH S O UE M T, deine T A I T UH, irgendeins I UH K T T A I T S,
  geirrt K UH I UH T, beurteilen M UH U UH T A I L T, beunruhigen M UH U T R U I K T, Aktie A K T S I UH,
  Serie S E R I UH, Studie SH T U T I UH, Komödie K O M OE T I UH, Linie L I T I UH, Alufolie A L U F O L I UH,
  Bakterien M A K T E R I UH T, italienisch I T A L I E T I SH, bedienen M UH T I T UH T, Bedienung M UH T I T U K,
  bedient M UH T I T T, studieren SH T U T I R UH T, Dateien T A T A I UH T, Südeuropa S UE T O UE R O M A
`))("reads the vowels of %s", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each(rows(`
  Bett M E T, Leben L E M T, Becher M E CH UH, gegen K E K T, Beere M E R UH, entdecken E T T T E K T,
  verbergen F E UH M E UH K T, übersetzen UE M UH S E T S T, erkennen E UH K E T UH T, vergessen F E UH K E S T,
  Berge M E UH K UH, Papiere M A M I R UH, Rakete R A K E T UH, Trompete T R O M M E T UH, außerdem A U S UH T E M,
  Elternabend E L T UH T A M T T, Wochenende F O K UH T E T T UH, Bundesregierung M U T T UH S R E K I R U K,
  Lebenserfahrung L E M T S E UH F A R U K, Magnet M A K T E T, Planet M L A T E T, Konzern K O T T S E UH T,
  Silvester S I L F E S T UH, Semester S E M E S T UH, Protest M R O T E S T, Beta M E T A, intern I T T E UH T,
  extern E K S T E UH T, internen I T T E UH T UH T, ausblenden A U S M L E T T T, vollenden F O L E T T T,
  undenkbar U T T E K K M A R, Mitmenschen M I T M E T SH T, chinesisch CH I T E S I SH, akademisch A K A T E M I SH,
  Kriterien K R I T E R I UH T, kompensieren K O M M E T S I R UH T, konventionell K O T F E T T S I O T E L,
  Amerika A M E R I K A, Epidemie E M I T E M I, Besen M E S T, anbeten A T M E T T, getestet K UH T E S T UH T,
  Effizienz E F I T S I E T T S, Diabetiker T I A M E T I K UH, Kompetenz K O M M E T E T T S,
  Moleküle M O L E K UE L UH, Teneriffa T E T E R I F A, angegebene A T K UH K E M UH T UH,
  eingegebenen A I T K UH K E M UH T UH T, gegebenenfalls K UH K E M UH T UH T F A L S,
  Gegebenheiten K UH K E M T H A I T T, betete M E T UH T UH, beteten M E T UH T T, Talent T A L E T T,
  bequem M UH K F E M, Detektiv T E T E K T I F, verwenden F E UH F E T T T, antwortete A T T F O UH T UH T UH,
  Unterricht U T T UH R I CH T, je J E, kennenlernten K E T UH T L E UH T T T, erlebte E UH L E M T UH
`))("says the e in full where %s is stressed on it", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each(rows(`
  Konzert K O T T S E UH T, aufmerksam A U F M E UH K S A M, Reserve R E S E UH F UH,
  Wasserverbrauch F A S UH F E UH M R A U K, Endergebnis E T T E UH K E M T I S, Umgebung U M K E M U K,
  anerkannt A T E UH K A T T, Allergie A L E UH K I, Kernenergie K E UH T E T E UH K I,
  Hauptperson H A U M T M E UH S O T, Kuchenrezept K U K T R E T S E M T, Kalender K A L E T T UH, Hotel H O T E L,
  Problem M R O M L E M, Paket M A K E T, Internet I T T UH T E T, Gegenteil K E K T T A I L,
  lebendig L E M E T T I CH, Quadratmeter K F A T R A T M E T UH, Telefon T E L UH F O T,
  Mobiltelefon M O M I L T E L UH F O T, Generation K E T UH R A T S I O T, modern M O T E UH T,
  relevant R E L E F A T T, zuerst T S U E UH S T, Großeltern K R O S E L T UH T, Absender A M S E T T UH,
  unerwartet U T E UH F A R T UH T, sofern S O F E UH T, Experte E K S M E UH T UH, Sommerfest S O M UH F E S T,
  Schaufenster SH A U F E T S T UH, Material M A T E R I A L, Konferenz K O T F E R E T T S,
  Fehlermeldungen F E L UH M E L T U K UH T, Alternative A L T E UH T A T I F UH, Neuregelung T O UE R E K UH L U K,
  Sommerferien S O M UH F E R I UH T, Arzttermin A R T S T E UH M I T, anfertigen A T F E UH T I K T,
  absperren A M SH M E R UH T, identisch I T E T T I SH, Element E L UH M E T T, parallel M A R A L E L,
  Kamel K A M E L, Parmesan M A R M E S A T, Eigelb A I K E L M, Zentrum T S E T T R U M, Israel I S R A E L,
  Projekt M R O J E K T, Agenda A K E T T A, Athen A T E T, vermengen F E UH M E K UH T, gesendet K UH S E T T UH T,
  Benzin M E T T S I T, Geldstrafe K E L T SH T R A F UH, Geschenk K UH SH E K K, nachdenken T A K T E K K T,
  Kontext K O T T E K S T, Effekt E F E K T, bewertet M UH F E UH T UH T, gelernt K UH L E UH T T, Josef J O S E F,
  interne I T T E UH T UH, Intelligenz I T T E L I K E T T S, angeblich A T K E M L I CH,
  vegetarisch F E K E T A R I SH, genial K E T I A L, Tabelle T A M E L UH, gemeldet K UH M E L T UH T,
  Athlet A T L E T, Symmetrie S UE M E T R I, zuverlässig T S U F E UH L E S I CH, Kulturerbe K U L T U R E UH M UH,
  Glasscherbe K L A S SH E UH M UH, Ideal I T E A L, Lavendel L A F E T T L, Referent R E F E R E T T,
  Zirkuszelt T S I UH K U S T S E L T, feindselig F A I T T S E L I CH, Lizenzen L I T S E T T S T,
  Laternen L A T E UH T UH T, genetisch K E T E T I SH, Folgerezept F O L K UH R E T S E M T
`))("knows the part of %s that keeps its e in full", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each(rows(`
  Vater F A T UH, Regel R E K L, Himmel H I M L, kommen K O M UH T, singen S I K UH T, allem A L UH M, wir F I UH,
  Ohr O UH, beginnen M UH K I T UH T, gesehen K UH S E UH T, erinnern E UH I T UH T, verändern F E UH E T T UH T,
  Kundennummer K U T T T U M UH, Klassentreffen K L A S T T R E F T, übergeben UE M UH K E M T,
  Wassergebühr F A S UH K UH M UE UH, Sommerkleid S O M UH K L A I T, Nachbar T A K M A R, folgende F O L K T T UH,
  passenden M A S T T UH T, sprechenden SH M R E CH T T UH T, folgenden F O L K T T UH T,
  bedeutenden M UH T O UE T T T UH T, überraschend UE M UH R A SH T T, konkurrieren K O K K U R I R UH T,
  übergießen UE M UH K I S T, Nasentropfen T A S T T R O M F T, wesentlich F E S T T L I CH,
  Künstlerin K UE T S T L UH R I T, künstlerisch K UE T S T L UH R I SH, Galerie K A L UH R I,
  genehmigt K UH T E M I CH T, geordnet K UH O UH T T UH T, gegeben K UH K E M T, gegessen K UH K E S T,
  benennen M UH T E T UH T, genesen K UH T E S T, Bewertung M UH F E UH T U K, Kundenkarte K U T T T K A R T UH,
  Kartennummer K A R T T U M UH, Firmenname F I UH M UH T A M UH, Abenteuer A M T T O UE UH, silberne S I L M UH T UH,
  Küchentisch K UE CH T T I SH, Taschentuch T A SH T T U K, dauert T A U UH T,
  Außentemperatur A U S T T E M M UH R A T U UH, Eigentümer A I K T T UE M UH, beobachtet M UH O M A K T UH T,
  Würfel F UE UH F L, Glättegefahr K L E T UH K UH F A R, atmet A T M UH T, jemandem J E M A T T UH M,
  treffend T R E F T T, Ladegerät L A T UH K UH R E T, verwirrend F E UH F I R UH T T,
  Pfannkuchenteig M F A T K U K T T A I K, Krankenzimmer K R A K K T T S I M UH, Unternehmen U T T UH T E M UH T,
  Benutzerkonto M UH T U T S UH K O T T O, aktives A K T I F UH S, Gemäldesammlung K UH M E L T UH S A M L U K,
  Level L E F L, Nervenzellen T E UH F T T S E L T, Souvenir S U F UH T I UH, Bodenkontrolle M O T T K O T T R O L UH,
  Kundenkreis K U T T T K R A I S, hintern H I T T UH T, Bügelbrett M UE K L M R E T
`))("hardly says the other e's of %s", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each(rows(`
  telefonieren T E L E F O T I R UH T, fertig F E UH T I CH, fertige F E UH T I K UH, wenigstens F E T I CH S T T S,
  Rechnungen R E CH T U K UH T, Lehrerin L E R UH R I T, reparieren R E M A R I R UH T, Station SH T A T S I O T,
  Patient M A T S I E T T, Flüssigkeit F L UE S I CH K A I T, öffentlich OE F T T L I CH,
  Initiative I T I T S I A T I F UH
`))("knows the ending of %s", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each(rows(`
  Computer K O M M J U T UH, Team T I M, E-Mail I M E L, Restaurant R E S T O R A K, Büro M UE R O,
  Termin T E UH M I T, Service S OE UH F I S, Handy H E T T I, Party M A R T I, Orange O R A K SH UH,
  Meeting M I T I K, Browser M R A U S UH, Update A M T E T, Upload A M L O T, Server S OE UH F UH, Job SH O M,
  Coach K O T SH, Check T SH E K, Chat T SH E T, Chef SH E F, Notebook T O T UH M U K, Cloud K L A U T, Group K R U M,
  Show SH O, Display T I S M L E, Highlight H A I L A I T, Niveau T I F O, Workshop F OE UH K SH O M,
  online O T L A I T, Website F E M S A I T, Timer T A I M UH, Interview I T T UH F J U, News T I U S,
  Feedback F I T M E K, Backup M E K A M, Button M A T T, Code K O T, Laptop L E M T O M, Facebook F E S M U K,
  Homepage H O M UH M E SH, Baby M E M I, App E M, Design T I S A I T, Manager M E T I SH UH R, Trainer T R E T UH,
  Software S O F T F E UH, Recherche R E SH E UH SH UH, Branche M R A T SH UH, Toilette T O A L E T UH,
  Karriere K A R I E R UH, Garage K A R A SH UH, Ingenieur I T SH E T I OE UH, Friseur F R I S OE UH,
  Saison S E S O T, Cache K E SH, Release R I L I S, Pipeline M A I M L A I T, Feature F I T SH UH R,
  Headset H E T S E T, Header H E T UH R, Bluetooth M L U T U S, Bytes M A I T S, Gigabyte K I K A M A I T,
  Save S E I F, Default T I F O L T, Source S O R S, Psychologie M S UE CH O L O K I, Barriere M A R I E R UH,
  Journal SH U UH T A L, Jeans SH I T S, joggen SH O K T, Deal T I L, Leasing L I S I K, Lead L I T, Tool T U L,
  Boom M U M, Cartoon K A R T U T, Fastfood F A S T F U T, Setup S E T A M, Couch K A U T SH,
  Countdown K A U T T T A U T, Routine R U T I T UH, Trailer T R E L UH, Skifahren SH I F A R UH T,
  Download T A U T L O T, Toast T O S T, Office O F I S, Hardware H A R T F E UH, Scanner S K E T UH,
  Webapp F E M E M, User J U S UH, Safe S E F, Voicemail F O I S M E L, Chance SH A T S UH, charmant SH A R M A T T,
  Upgrade A M K R E T, Microsoft M A I K R O S O F T, Xbox I K S M O K S, WhatsApp F A T S E M, Instagram I T S T A K R E M,
  Etage E T A SH UH, Montage M O T T A SH UH, Reportage R E M O UH T A SH UH, Massage M A S A SH UH,
  Passage M A S A SH UH, Friseurin F R I S OE UH I T, Push M U SH, Overall O F UH R A L, Skillset S K I L S E T,
  Steak S T E K, Proxy M R O K S I, Topic T O M I K, Display T I S M L E, Displays T I S M L E S, Hyperlink H A I M R L I K K,
  Malware M A L F E UH, YouTube J U T U M, Budgetrahmen M U SH E T R A M UH T
`))("says the foreign word %s as Germans do", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each(rows(`
  Berliner M E UH L I T UH, Papagei M A M A K A I, vorangehen F O R A K E UH T, Facette F A S E T UH, Suppe S U M UH,
  Appetit A M E T I T, Wasserversorgung F A S UH F E UH S O UH K U K, Codex K O T E K S, maritime M A R I T I M UH,
  Route R U T UH, Oase O A S UH, Realität R E A L I T E T, Anlage A T L A K UH, Geheimagent K UH H A I M A K E T T,
  eventuell E F E T T U E L, Filet F I L E T, Telegramm T E L E K R A M, Diagramm T I A K R A M, Appell A M E L,
  Kommerz K O M E UH T S, Sommerzeit S O M UH T S A I T, Mikro M I K R O, Skizze S K I T S UH, Skin S K I T, riskieren R I S K I R UH T, teure T O UE R UH, Ahornsirup A H O UH T S I R U M,
  knapp K T A M, Slowakei S L O F A K A I, beauftragt M UH A U F T R A K T,
  Hypertonie H UE M UH T O T I, Kairo K A I R O, Pipette M I M E T UH, designiert T E S I K T I UH T, Mailand M A I L A T T,
  Himalaya H I M A L A I A, Malaysia M A L A I S I A, Paraguay M A R A K U A I, innewohnen I T UH F O T UH T,
  Wurstwaren F U UH S T F A R UH T, hocheffizient H O K UH F I T S I E T T, Zoologe T S O L O K UH, Skipper S K I M UH,
  nichtlinear T I CH T L I T E A R, bildgetreu M I L T K UH T R O UE, Visavergabe F I S A F E UH K A M UH,
  Bauchatmung M A U K A T M U K, Wegeventil F E K UH F E T T I L, Schatz SH A T S, Tablette T A M L E T UH, Campus K A M M U S,
  Zeppeline T S E M UH L I T UH, Zahnradgetriebe T S A T R A T K UH T R I M UH, handgetippt H A T T K UH T I M T, Mailänder M A I L E T T UH,
  Achat A K A T, Dachecke T A K E K UH, Kochecke K O K E K UH, hochattraktiv H O K A T R A K T I F, raucharm R A U K A R M,
  Hyperloop H A I M R L U M, Hyperschall H UE M UH SH A L
`))("does not take a part of %s for a foreign word", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each([
  "Pipe Byte View Widget Gadget Cache Release manage Stream Cam Camp Fire Branch High Flight Light Right Night Design Spam Unity Dash",
  "Account Air Airline Image Default Game Deadline Hacker Fan Fans Feature Tooth Blue Flyer Head Match Patch Catch Token",
  "Source Jazz Tablet Screen Style Chat Check Chip Save Feedback Beamer Bike Meet Hype Sauce Traffic Crew Shirt Review Team",
  "Android Apple Business Call Calls Claude Cluster Coding Commit Commits Developer Edge Event Events File Files Firmware Freeware",
  "Framework Galaxy GitHub Google Inbox iPad iPhone MacBook Management OneDrive Password Pence Playlist PlayStation",
  "PowerPoint Python Reminder Sandwich Shareware Skyline Skype Slack Snack Snacks Spotify Store Stores Telegram Timeline Uber YouTube",
].join(" ").split(" "))("says %s as in English, but without the sounds that only English has", (word) => {
  const accent: Record<string, string> = { AE: "E", ER: "OE", TH: "S", W: "F" };
  expect(said(word)).toBe(englishSounds(word).map(([sound]) => accent[sound] ?? sound).join(" "));
});

it("takes capitals, the dots of an umlaut as a sign of their own, and two letters as one sign", () => {
  expect(said("STRASSE")).toBe(said("Straße"));
  expect(said("Ma\u0308dchen")).toBe(said("Mädchen"));
  expect(said("Mädchen")).toBe("M E T CH T");
  expect(said("\uFB01nden")).toBe(said("finden"));
});

it("reads a word with a letter that German does not have letter by letter", () => {
  expect(germanSounds("Curaçao")).toEqual(letterSounds("curaçao"));
  expect(germanSounds("Curaçao").length).toBeGreaterThan(0);
});

it("has a sound for every letter it knows, and none for a word without one", () => {
  const letters = [..."abcdefghijklmnopqrstuvwxyzäöüß"];
  const pairs = letters.flatMap((first) => ["", ...letters].map((second) => first + second));
  expect(pairs.filter((pair) => !germanSounds(pair).length || germanSounds(pair).some(([sound]) => !sound))).toEqual([]);
  expect(["", "'", "2026", "\u0308", "🙂", "мир", "こんにちは"].filter((word) => germanSounds(word).length)).toEqual([]);
});

it("gives a long vowel more time than a short one, a weak one less, and the last sound of a word a little more", () => {
  const [, short] = seconds("Sonne");
  const [, long, , weak, last] = seconds("Sohnes");
  expect(long).toBeGreaterThan(short!);
  expect(weak).toBeLessThan(short!);
  expect(last).toBeGreaterThan(seconds("Sonne")[0]!);
});

it("is done at once with a word of twenty thousand letters, or of one letter under a hundred thousand accents", () => {
  const words = ["a", "e", "s", "be", "er", "gek", "sch", "ien", "str", "tion"].map((row) => row.repeat(20_000 / row.length));
  words.push(`a${"\u0301\u0323".repeat(50_000)}`, `a${"\u0308".repeat(100_000)}`);
  const begun = performance.now();
  for (const word of words) germanSounds(word);
  expect(performance.now() - begun).toBeLessThan(1_000);
});
