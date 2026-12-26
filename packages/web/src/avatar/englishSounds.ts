/**
 * The sounds of an English word, from its letters: General American, whichever way it is spelled.
 *
 * A compound is said part by part, and a word with an ending like -ing as that word and the ending. In
 * what is left the ending tells which syllable is stressed, and with that which vowels are weak. Rules
 * then turn the letters into signs, one for each sound. The consonants are their own signs, but for
 * S (she), C (cheese), T (three), N (sing), G (get), j (jam) and y (yes). Of the vowels a e i o u are still
 * to be decided on, and short in the end; the others are E (see) A (say) I (my) O (go) U (you) W (now)
 * Y (boy) 0 (law) 1 (sit) 2 (bed) 3 (bird) 4 (moon) 5 (sun) 6 (hot) 7 (cat) @ (ago).
 */
import { letterSounds } from "./letterSounds";
import type { Sound } from "./mouthShapes";
import type { SaidSound } from "./speechSounds";

const words = (text: string): string[] => text.split(" ");

/** Every sign with its sounds, and how long each usually lasts, in hundredths of a second. */
const SOUNDS = new Map(words(
  "bM6 pM9 mM7 fF9 vF6 wW6 SSH13 jSH9 CT4SH7 sS10 zS9 TTH4 tT6 dT6 nT6 lL7 rR6 kK8 gK7 NK8 hH7 yJ7 aAE9 7AE8 eE8 2E8 iI6 1I6 " +
  "oA10 6A9 uUH8 5UH6 @UH5 0O9 3ER6 4U8 UU8 EI9 AE7I5 IA7I5 OO7U5 WA8U5 YO10I7",
).map((entry) => [
  entry[0], [...entry.slice(1).matchAll(/([A-Z]+)(\d+)/g)].map(([, sound, long]): SaidSound => [sound as Sound, Number(long) / 100]),
]));

/**
 * Frequent words that the rules get wrong. A sign stands before the vowels, or the consonant, whose place
 * it takes, and _ before what is silent: "w1om1en" is said w-1-m-1-n.
 */
const KNOWN = new Map(words(
  "@a @accept acr6oss aIi 0always am5ong @an Aancient a_nd 7ans_wer 2any Aapril 6are arEe@a arGgue 7aunt " +
  "b7alance bAasic bUeauty bIicycle b6ody bOoth bOowl brAeak br2eakf@ast b1us_iness b1usy bIuy caScShe calend@ar " +
  "ch2ar1acter c1ity clIim@ate clIimb c0offee c5olor c5ome c6omm2ent c@ommittee c5ompany c@ompIile cons1ider " +
  "cont1inue c6opy c5ountry c5ous@in del1iver d2esert d1ev2el@op d4o d5oes dOon't d5one d5ozen 2ec_hOo 2effort " +
  "envIironment 2ever 2ev_ery exce_llent Ieye fam_ily f6ather fAav_or1ite flWo@ur f@or frIiday fr2iend gar6age " +
  "g1ive g6one g5overn grAeat guit6ar GgIuy h7ave h3eard _h6on1est hot2el _hWo@ur IidEe@a int_er1est int4o i_ron " +
  "i_sland kEey kn6owl1edge lAabel l1iter l1ive l4ose m2any maybEe med@ic1ine min1ute mIyself n7ational nOobody " +
  "n5one @o'clock OoSc@ean 5of 6office Ookay Oonly 0or1ange Wour 5oven pEeople pEi7ano polEice prIiv@ate " +
  "pr6ocess prOofIile prOogram pr6om1ise pr6oper purp@ose p4ut qUueue qui@et recipEe repres2ent r2est_aur6ant " +
  "r1iver rob6ot s2aid s7alary s2ays s@el2ect s2even sh7all sh4oe shOoulder s5ome s5on sWo@ur st5udy Ssugar " +
  "temp_erature th@e th2eir th@em th2ere th3orough thr4ou_gh t4o t4oday tom6orrow t0oward t_w4o unIit_e @up6on " +
  "v2ery w@as w0ater we_dn_esday welc@ome w3ere wh2ere w1ind w4oman w1om1en wOon't Uyou y0ou'r Uyouth " +
  // Names.
  "2aar@on 7ad@am 7al1ice ch6arl_es dAavid jAac@ob jAas@on j2enn1if@er jOos@eph mIich@ael m1iScSh2ell_e nAath@an 6ol1iv@er Ool1ivEi@a rAach@el t_h6om@as " +
  "7al@ab7am@a 2ar1izOon@a br1it@ain ScSh1ic6agOo hUoust@on 1indEi7an@a j@ap7an m1inn@esOot@a OoklahOom@a phEoen1ix pIyth6on tOokEyOo UukrAain_e",
).map((entry) => [entry.replace(/[^a-z']/g, ""), entry.replace(/(?<=[^a-z'])([aeiouy][aeiouyw]*|.)|_/g, "")]));

/**
 * First parts of compounds: what follows is a word of its own, as after an apostrophe. The last one stands
 * for any short word with a silent e: home-work, side-ways.
 */
const FIRST = new RegExp(
  "^(.*?'|(.*[^if](?=ever)|under|un(?!i[cfotv]|eek|der)|any|be(?=co)|can(?=no)|data|double|(dis|en)(?=abl)|every|eye|fire|for(?=g)|git(?=h)|else|co(?=o[pr])|" +
  "grand|hand(?!l)|in(?=come|put)|key|land|o(n|ff)(?=l)|no(?=wh)|other|out|over|pass(?=[pw])|snow|some|table|teen|them|through|" +
  "type|up(?=h)|wild|week|(?!cate)[^aeio]+[aou]?[aiou][^ei]e(?=[^r]([aoy]|e[^dr]|i.e)|st[aoy].|sp))" +
  "(?!.*([ln]ess|ment))(?=.{3}))",
);

/** An ending has a vowel somewhere before it. */
const AFTER_VOWEL = "(?<=([aeiouA-Z0-9@]|(?<!^)y).*)";
/**
 * What is put after a word. The endings in the inner brackets leave it as it stands, the others take its
 * last e or double its last letter.
 */
const AFTER_WORD = new RegExp(
  `${AFTER_VOWEL}((ness|(?<!un)less|(?<!i)ful|(?<![iu]|ele)ment|(?<!b|^ear)ly|ship|hood|room|land|man|some)|ing|able|(?<!e|dr|mb(?=er))e[dnr]|` +
  "(?<![rn]v|rr|sugg|for|mod|pri|[gq]u)est|(?<![ior]|etit)or|(?<=[ou]s|[rv]iv)al|(?<![iu]|[^s]s|^.?[ae])s)$",
);
/** How a word ends that has lost its e: "mak" and "chang", but not "open" and "visit". */
const LOST_E = /(?<=(^|[^aeiou]|[gq]u)[aeiouy])(?<![aeiouy].*([^l]e|o(?=[npmr])|(?<![cv])i(?=t)))[bdfklmnprst]$|[cvuzj]$|(gn|pl|st)or$|[^ng]g$|(ch|r|d)ang$|(cre|[iu])at|[b-gz]l$/;

/**
 * Endings that tell where the stress is. The number says which syllable before them has it: 0 the last,
 * 2 the last but one, 1 the last if it is heavy and else the one before. The sign says how the vowel right
 * before them is said: _ long, + long but for an i, - short but for a u, : short. The longest counts; the
 * last one is any short syllable, where a word does not begin with one that is seldom stressed.
 */
const STRESSED = words(
  "0:[tcsg]i(on|a[ln]?|ous|en(t|ce|cy))|ish " +
  "0+i(a[lnr]?|um|o([dtr]|us)|ent|at(e|ion))|[ie]?(?<!ag)oe?|(?<=ar|on)ent|(?<=ur|li)ance|(?<=[ou]s)(ure|ive|is) " +
  "0-ic(an)?|(?<!q)u(al|lar)|(?<=[gm])ine " +
  "1:(?<=ount|apt|cert|curt)ain|ey " +
  "1_al|(?<!v|[nx]t|rc)ent|ant|(?<!dv|nh|mst|f)[ae]nc[ey]|o?us|um|em|a|is|(?<!c|mat|ns)ure|(?<=[ts])ive|(?<=ff|rv|[cos]t)ice|(?<=rf)ace|le " +
  "2_[ae]ry|y " +
  "2-on " +
  "1-age|(?<!all)ow|(?<!g)ue|(?<=fin|os)ite|ory?|umn|u|e[lrt]|" +
  "(?<!^([a@]|be|co[mnlr]|de|di|e|i[nmr]|o[bcf]|per|pr(e|o(?![dfj]))|re|su[bgpr]|to).*)(?<![iu])(?!(o[gpx]|or[mn]|am|el[flt]|ess|a[lcr]k|all|ast))[aeiou][^aeiouy]+",
).map((line) => [line.slice(0, 2), new RegExp(`${AFTER_VOWEL}(?!(?<=e)[aei]|(?<=[oa])[aiou]|(?<=u)i|(?<=[aeiou])y)(${line.slice(2)})$`)] as const);

/** # is a consonant and & a vowel. */
const pattern = (text: string, flags = ""): RegExp =>
  new RegExp(text.replaceAll("#", "[b-df-hj-np-tv-zCNSTG]").replaceAll("&", "[aeiouAEIOUWY0-7@]"), flags);

/**
 * Rules: before<letters>after=signs. What is before and after may be missing, and begins with ! if it must
 * not be there. The sign ^ is the long vowel of the letter. Every rule works on what the ones before it left.
 */
const rules = (lines: string): Array<[RegExp, string]> => words(lines).map((line) => {
  const [, before, letters, after, signs] = /^(?:(.*)<)?(.*?)(?:>(.*))?=(.*)$/.exec(line)!;
  const look = (behind: string, what = ""): string => what && `(?${behind}${what[0] === "!" ? what : `=${what}`})`;
  return [pattern(look("<", before) + letters + look("", after), "g"), signs!];
});
const rewrite = (text: string, by: Array<[RegExp, string]>): string =>
  by.reduce((now, [from, to]) => now.replace(from, (letters) => (to === "^" ? letters.toUpperCase() : to)), text);

/** One spelling for what has several. */
const SPELLING = rules(
  "[^ao]<n't='@nt #<ety$=_ty who>(m|se)?$=h4 ([pt]|fl|sh)<owe>r=W@ ...(?<!she)<'>s$= '[rv]<e= [^aeu]<ie?$=y " +
  "...<our>(ite)?$=or [bt]<re$=er mme$=m i>[gq]ue$=ee que$=ke logue=log s[hs]|ich<es$=s ic<al>ly= ^m<>r$=iste " +
  "^mrs$=missis ^d<>r$=octo ^ok<>$=ay ^one$=wun ^once$=wunse " +
  "^geo>rg=jo ^l<oui>s=41 ^(ap|sup|re|im)pl|^(ju|re)l|^nearb|den|retr|[^ef]fl|cup<y=I",
);
/** One sign for every consonant and for every pair of vowels. */
const LETTERS = rules(
  // The y as a vowel, and letters that are not said.
  "^([hd]|ps)<y>[^s]=I elec=1l2k ^know=nO ^k>n= ^p>s= ei<p= w>r= wh>o=h [wx]<h= laugh=laf ye$=I x<y=1 " +
  "[^aeiou]<y=i " +
  // Vowels that what follows decides on, and endings with a ti, ci, si or gi.
  "(tun|cur|im|sper)<ate=1t ate$=At i>g_ur=1 &>#i[sz]a:=@ e>ac[t:]=E a>:?tion=A e>:ci=2 f_<i$=I ie>t_i=I@ " +
  "&.*<ous$=@s s:?<ti>[ao]=C !^s?<[tc]i>[@ao]|e(?!th)=S sh?i>a.?$|-?on=S [ct]>[+]i=S gi>on|@s=j " +
  // Consonants written with several letters, and those with several sounds.
  "en|^[rt]<ough=uf cough=k0f [ea]igh=A igh=I [ao]ugh>t=0 ough=O ould=4d dg=dj sch=sk ch>r|2|em=k " +
  "(^te|^me|^[ms]I|^e|[inr]-?ar)<ch=k ^[ao]r<ch>(?!e$)&=k da<che=ke ch=C sh=S th=T ph=f ngu=Ngw gu>[eia]=G qu=kw [twC]<alk=0k olk=Ok " +
  "c>[-_]?[eiI]|1=s [cq]=k g>-?et$|eT=G ^g>i[fgrt]|ear=G sugg=s@j [oe]<g>-?in=G !g<g>[-_]?[ei]=j G=g x=ks " +
  // The end of a word.
  "[aou][lrstz]|aC|ks<ine=En (&.*#&.*|br|im)_<ari=2ri aste$=Ast #_?<le$=@l :<ain=@n &.*#<e$=_ ai<gn=n ign$=In " +
  "m<[bn]$= b>t$= n>[gk]=N Ng>![-+_alrw]=N " +
  // Pairs of vowels.
  "o>lle[aj]=6 (m|fr|w|h)<o>n:?([dtT]|ey|$)|Nk=5 ag<ai=2 h<ea>rt=a ear>[lnTsC]=3r [hdt]|#r<ea>[dv]=2 " +
  "ea>lT|T$|s_u|d_i=2 ae=2 ei>n=E@ e[aei]=E v:<ey=A :<ey=E n<ew=4 i?e[uw]>!a=yU ![+]<ie>nt=I@ ie=E oe$=O oa>r=0 " +
  "br<oa=0 oa=O o[iy]=Y l<oo>d=5 oo>r=0 oo=4 our>[-an]=3r our=0r ou>[pb](l|_)|N|T-=5 ^t<ou=5 oul=Ol ou>p|t[_E]=4 " +
  "ou=W ^([hnkvw]|all|br)<ow=W ^|S|[gT]r|[bf]l<own=On ow>T|$=O ow=W m|pr<ov>_=4v [lbk]<ov=5v &<h>!&= ue>$|sd=yU " +
  "k<ui=1 ui>[ts]=4 ui>l=1 a[uw]>!&=0 ai>r=2 a[iy]=A",
);
/** Then the vowels: first the weak ones, which have a ' before them, then the others. */
const VOWELS = rules(
  "'&#-<'o>r'i=0 t>'u(?!r#)=C d>'u=j ^<'e>ff|s=@ m<'e=@ #r<'e=1 n<'e>s=1 ^#*<'e=1 'a>[ft]$|Tl=7 '[ia]>#_$=1 " +
  "'i$=E 'e>_?'=1 #-<'e>st=1 'e>[kp]|[dt]$=1 'i>b&t=1 'i>[bdfgjlmnprstv]([-_]|&)|[lm]$|[kz]A|bl|_l|rm|s_&=@ 'i=1 " +
  "'o>$|ld=O [Cjrs]<'u>#=@ 'u>#([_']|&)=y@ 'u>!#=yU '[aeou]=@ " +
  "i>f@k=@ i>gr=I mf|Ur<o=@ ^#+<o>t&=O w<or=3r #w<a>rd=@ o>r=0 w<a>rr=0 a>r([-+_r]|&)=2 w<ar=0r ar=or alm>!o=om " +
  "alf$=af a>l[dtrT]|ls[+]|lmo|llb|ll$=0 w<a>[ntlSp]=o ir_$=I@r [ei]r>![-+_r]|&=3r ur>![-+_]|&=3r a>nj=A " +
  "[aeou]>(#[rw]?)?[+_]|[-:]|S@n=^ i>(#r?)?_|[-+]=^ i>[ln]d$=^ [mph]<o>st=^ o>l[dt]=^ [rtp]<o>ll?$=^ " +
  "o>f#|ss$|st|N$=0 [dl]<o>g$=0 [pb]<u>ll|S=4 ^f<u>l=4 s>m$=s@ [aeiou]>&=^ [eiou]$=^ o>T$=5 ^i>d|k-=^ i>kr=^ " +
  "o>#(?![1@])&=^ u>#(-|&)|T=^ s>Ur=S t[-_]y=C d[-_]y=j [sz]+[-+_]y=S ^|[kgbpfmh]<U=yU #[lr]|[tdsjSC]<yU=U",
);

/** A stem whose last syllable is light: nothing but a vowel and one consonant. */
const LIGHT = pattern("&.*[aeiou]#?r?$");
/** A first syllable that is weak if the second one is stressed. */
const REDUCED = pattern("^((#*[ae]|([kpst]?|pr)o)((.)\\5[rlw]?|#[rlw]?)&|e|div|part|ad[vmj]|#+es#|ko[mnN](?!t(r?a|ek)|se(p|rt)|fl|kr)|ob[st])");

/** The signs of an ending and the stem before it, of the kind that STRESSED gives. Without a stem nothing is stressed. */
function spell(ending: string, [which, sign = "-"] = "0", stem = ""): string {
  const text = rewrite(ending ? stem + sign + ending : stem, LETTERS);
  const before = text.split(/[-+_:]/)[0]!;
  const last = before.replace(pattern("#", "g"), "").length - 1;
  const stressed = (which === "2" && last > 0) || (which !== "0" && LIGHT.test(before)) ? last - 1 : last;
  let index = 0;
  // After the stressed vowel all are weak, before it every other one, but the first only in some words.
  const marked = text.replace(pattern("&", "g"), (letter) => {
    const away = stressed - index;
    index += 1;
    return /[aeiou]/.test(letter) && (away < 0 || (away % 2 && (index > 1 || REDUCED.test(text)))) ? `'${letter}` : letter;
  });
  return rewrite(marked, VOWELS).replace(/[-+_:']/g, "");
}

/**
 * The word before it lost its e or doubled its last letter: "make" for "mak", "stop" for "stopp". The b of
 * "number" is written twice, as one after an m is not said at the end of a word.
 */
const whole = (stem: string): string => (KNOWN.has(stem) ? stem
  : KNOWN.has(`${stem}e`) || LOST_E.test(stem) ? `${stem}e`
  : stem.replace(/([bdgmnprt]|(?<=[aeiouy].+e)l)(?=\1$)/, ""));

/** The signs of a word. */
function say(given: string): string {
  const plain = rewrite(given, SPELLING);
  const word = KNOWN.get(plain) ?? plain;
  const first = FIRST.exec(word)?.[0];
  if (first) return say(first.replace("'", "")) + say(word.slice(first.length));
  const [ending, , , own] = AFTER_WORD.exec(word) ?? [];
  if (ending) {
    const stem = word.slice(0, -ending.length);
    // "Basically" is "basic" with an ending.
    if (own) return say(stem) + spell(ending);
    if (ending === "s") {
      const one = say(stem);
      return one + (/[szSCj]$/.test(one) ? "1s" : "s");
    }
    const one = say(whole(stem));
    return one + (ending !== "ed" ? spell(ending) : /[td]$/.test(one) ? "1d" : "d");
  }
  const [kind, tail] = STRESSED.map(([kind, endings]) => [kind, endings.exec(word)?.[0] ?? ""] as const)
    .sort((one, two) => two[1].length - one[1].length)[0]!;
  return spell(tail, kind, word.slice(0, word.length - tail.length));
}

export function englishSounds(word: string): SaidSound[] {
  const letters = word.normalize("NFD").replaceAll("’", "'").replace(/[^\p{L}']/gu, "");
  // A letter that English does not have makes it a foreign word: Straße, Łódź.
  if (/[^a-z']/i.test(letters)) return letterSounds(word);
  // In pieces: "GitHub" is two words, and no word is longer than forty letters. An endless "inginging" would go too deep.
  const signs = letters.replace(/[A-Z']{0,40}[^A-Z]{0,40}/g, (part) => say(part.toLowerCase()))
    .replace(/t(?=C)|d(?=j)|s(?=S)|(.)(?=\1)/g, "")
    // Without a vowel after it a y is one: "they", "honeymoon".
    .replace(/y(?![aeiouAEIOUWY\d@])/g, "i");
  return [...signs].flatMap((sign) => SOUNDS.get(sign) ?? []);
}
