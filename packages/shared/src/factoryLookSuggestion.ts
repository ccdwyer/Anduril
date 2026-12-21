const lookWords = {
  looks:
    // English, German, Spanish, French, Polish, Portuguese, Russian and Swedish
    "colou?r(?:s|ed)?|(?:dark|light)?(?:red|blue|green|gr[ae]y)|yellow|purple|pink|bigger|larger|smaller|wider|narrower|taller|thicker|bolder|fonts?|spacing|align(?:ed|ment)?|cent(?:er|re)(?:ed|d)?|move[ds]?|pictures?|photos?|images?|icons?|logos?|nicer|prettier|layout|" +
    "farben?|rot|blau|gr(?:ü|ue)n|gelb|gr(?:ö|oe)(?:ß|ss)er|kleiner|breiter|schmaler|schriftart|verschieben?|bild(?:er)?|fotos?|sch(?:ö|oe)ner|h(?:ü|ue)bscher|" +
    "color(?:es)?|rojo|azul|verde|amarillo|m[áa]s (?:grande|peque[ñn][oa]|bonit[oa])|mueve|mover|im[áa]gen(?:es)?|" +
    "couleurs?|rouge|bleue?|verte?|jaune|plus (?:grande?|petite?|jolie?|belle?|beau)|d[ée]place[rz]?|" +
    "kolor(?:u|y)?|czerwony|niebieski|zielony|żółty|większy|większa|mniejszy|mniejsza|przesuń|przenieś|zdjęcie|zdjęcia|obrazek|ładniej(?:szy|sza)?|" +
    "cores|vermelh[oa]|amarel[oa]|mais bonit[oa]|imagem|imagens|" +
    "цвет(?:а|ом)?|красн(?:ый|ая|ую|ым|ой)|син(?:ий|яя|юю|им|ей)|зел[её]н(?:ый|ая|ую|ым|ой)|крупнее|шире|передвинь|передвинуть|перемести|переместить|картинк[аиу]|красивее|" +
    "färg(?:en)?|röd|blå|grön|större|flytta|bilden?|bilder|logotyp(?:en)?|snyggare",
  phone:
    "on (?:(?:a|the|my) )?(?:phones?|mobiles?|small screens?)|mobile (?:view|version|layout)|" +
    "auf (?:dem|einem) (?:handy|smartphone|telefon)|auf (?:handys|smartphones)|en (?:el |los )?(?:m[óo]vil(?:es)?|celular(?:es)?)|" +
    "sur (?:le |les )?(?:mobiles?|t[ée]l[ée]phones?|smartphones?)|na telefon(?:ie|ach)|no celular|nos celulares|" +
    "на (?:телефон(?:е|ах)|мобильн(?:ом|ых))|i mobilen|på (?:mobilen|telefonen)",
};
// These languages do not put spaces between words.
const lookPhrases = {
  looks:
    /色[をに]|色の変更|赤く|青く|緑に|大きく|小さく|移動|画像|写真|見た目|きれいに|颜色|红色|蓝色|绿色|更大|更小|放大|缩小|移到|图片|照片|好看|美观|색상|색을|색으로|빨간|파란|초록|크게|작게|옮겨|옮기|이미지|사진|예쁘게/u,
  phone: /スマホ|携帯で|手机上|手机端|在手机|휴대폰에서|모바일에서|스마트폰에서/u,
};

const doubleQuote = /["\u201c\u201d\u201e\u00ab\u00bb\u300c\u300d]/;
// An apostrophe stands inside a word or right after one; an opening quote does neither. Only
// scripts that use apostrophes count as words here: Japanese and Chinese put none beside a quote.
const singleQuoted =
  /(?<![\p{sc=Latin}\p{sc=Cyrillic}\p{N}])['\u2018\u2019\u201a\u2039](?=\S).+?['\u2018\u2019\u203a](?![\p{sc=Latin}\p{sc=Cyrillic}\p{N}])/u;

/**
 * Whether a request reads like something only a person can judge, and which kind. It preselects an
 * answer and never decides. Quoted words are what the page should say, so a brief with them has none.
 */
export function briefSuggestsLook(brief: string): "looks" | "phone" | null {
  if (doubleQuote.test(brief) || singleQuoted.test(brief)) return null;
  for (const kind of ["phone", "looks"] as const) {
    const words = new RegExp(`(?<![\\p{L}\\p{N}])(?:${lookWords[kind]})(?![\\p{L}\\p{N}])`, "iu");
    if (words.test(brief) || lookPhrases[kind].test(brief)) return kind;
  }
  return null;
}
