// 頁番号の読み取りと、ファイルの中での並びの推定。
//
// 裁断した本をスキャンすると、1 冊が次のような複数のファイルになる。
//
//   奇数頁の束（1, 3, 5, …）を何回かに分けて   … 1 ファイルの中では 2 つずつ進む
//   偶数頁の束（2, 4, 6, …）を何回かに分けて   … 束を裏返すと逆順（…, 6, 4, 2）
//   表紙・裏表紙                               … 頁番号が無い
//
// 頁番号は、スキャンの文字情報（サーチャブル PDF の透明テキスト）か、画像の
// 余白を OCR した結果から「候補」として拾う。ここで決めるのは次の 2 つだけで、
// どちらも DOM にも pdf.js にも触らない（テストで縛るため）。
//
//   1. 1 頁ぶんの文字（位置つき）から、頁番号らしい数字の候補を挙げる
//   2. ファイルの中の頁の候補を並べて、頁ごとの番号を決める
//
// 2 は「1 頁ずつ読めた数字を信じる」のではなく、**ファイルの中では番号が
// 一定の歩幅で進む**ことを使って決める。章の扉のように番号が刷られていない
// 頁は前後から補い、読み違えた 1 頁は前後と合わないので外れ値として扱う。
// 前付けのように番号の無い頁がファイルの先頭にあっても、歩幅を延ばして
// 0 以下の番号が付くので、並べたときに 1 頁より前に来る。
//
// ハイフンで区切った頁番号（57-1・2-21・2-2-21-3）は、区切った数字の列（path）として
// 読み、その何段目が頁番号か（階層）を、頁の並びの中で場所ごとに決める（前付けは枝番の
// 付いた 1, 2, 3-1、本文は章の付いた 2-21、のように 1 冊の中で混ざるので）。区切りの前の
// 段は部・編・章などの番号（prefix）、頁番号の後ろの段は枝番（branch）になる。
//
//   2-21     階層 0: 2 頁の枝番 21     階層 1: 「2-」の 21 頁（第 2 部の 21 頁など）
//   2-2-21-3 階層 1: 「2-」の 2 頁の枝番 21-3   階層 2: 「2-2-」の 21 頁の枝番 3
//
// 加除式の本には、差し替えで足された「枝番」の付いた頁（57-1, 57-2, …）がある。
// 部・編の番号を頁番号の前に置く本（2-1, 2-3, …）と、書き方だけでは見分けられない。
// そこで前後の頁との関係から決める（inferFileNumbers）。頁番号の段は、ファイルの中で
// 一定の歩幅で進み、前の段は部が変わるところでしか変わらない。枝番の頁は
// まばらにしか無く、その前後は枝番の無い頁になる。読み方が変わるのは、前付け・本文・
// 付録の境目くらいなので、変えるには費用を掛ける。
//
// 枝番の頁は一定の歩幅の並びに乗らないので、読めた枝番をそのまま使い、
// 並びの推定からは外す（枝番の頁の前後で番号が飛んでもよいものとする）。
// 枝番は頁の branch（数字の列）に、前の段は prefix（数字の列）に持ち、無い頁には付けない。
//
// 前付け（まえがき・目次）は、ローマ数字（i, ii, iii …）で頁番号を刷ることが多い。ローマ数字の
// 番号は、値（ii は 2）を path に、ローマ数字であることを roman に持ち、アラビア数字の番号とは
// 別の並び（本文より前に置く。ordering.js）として推定する（ii の次の頁が 3 でも、並びは続かない）。

/** 頁の上下の、頁番号を探す帯の高さ（頁の高さに対する割合）。 */
export const MARGIN_ZONE = 0.14;

/** 頁番号として受け付ける値の上限（年号などを拾わないため）。 */
const MAX_PAGE_NUMBER = 1999;

/** 歩幅の候補。片面ずつ（奇数・偶数の束）なら ±2、両面なら ±1。 */
export const STEPS = [2, -2, 1, -1];

/** ハイフンで区切った頁番号の段の数の上限（2-2-21-3 まで）。 */
export const MAX_LEVELS = 4;

// 区切り（ハイフンの類）。OCR がよく取り違えるものまで含めておく。
const DASH = '[\\-–—−‐‑‒－ー]';
// 頁番号のまわりの飾り（空白・記号）。柱と頁番号の間の区切りにも使う。
const DECOR = '[\\s　\\-–—−‐‑‒－ー~〜・.,()（）[\\]［］〔〕<>《》|｜]';
// ハイフンで区切った頁番号（57・57-1・2-21・2-2-21-3）。区切ったものは、どの段も 0 で始まらない
// （2024-05-01 のような日付や、03-1234 のような電話番号を拾わない）。
const LABEL = `(?:\\d{1,4}|[1-9]\\d{0,3}(?:\\s*${DASH}\\s*[1-9]\\d{0,3}){1,${MAX_LEVELS - 1}})`;
/**
 * 「番号だけが置かれている行」の形。前後の飾り（- 12 -、(12)、p.12、12頁）を許す。
 * ハイフンで区切った頁番号（57-1・2-21）は、まとめて 1 つ目の組に取る。
 */
const STANDALONE = new RegExp(
  `^${DECOR}*(?:p\\.?|P\\.?|page|ページ|頁)?\\s*(${LABEL})\\s*(?:頁|ページ)?${DECOR}*$`
);
const DASHES = new RegExp(DASH);
/** 頁番号の形だけの文字（57・3-14）。 */
const NUMBER_ONLY = new RegExp(`^${LABEL}$`);

/** 頁番号として受け付けるローマ数字の値の上限（cccxcix。前付けにはこれで足りる）。 */
const MAX_ROMAN = 399;
/**
 * ローマ数字だけの行（前後の飾りは STANDALONE と同じ）。大文字・小文字は問わない（OCR は x と X、
 * v と V を取り違える）。
 */
const ROMAN_LINE = new RegExp(`^${DECOR}*([ivxlc]+)${DECOR}*$`, 'i');
/** 大文字の I と小文字の l だけの行（数字の 1 と形の似た字）。 */
const ONES_LINE = new RegExp(`^${DECOR}*([Il]{1,3})${DECOR}*$`);

/** 小文字のローマ数字（i, ii, …, xiv。PDF の頁ラベルの /r と同じ書き方）。 */
export function romanNumeral(number) {
  const table = [
    [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
    [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
  ];
  let rest = number;
  let text = '';
  for (const [value, letters] of table) {
    while (rest >= value) {
      text += letters;
      rest -= value;
    }
  }
  return text;
}

// ローマ数字の字の値（読むときに使う。MAX_ROMAN より大きい d・m は読まない）。
const ROMAN_VALUES = { i: 1, v: 5, x: 10, l: 50, c: 100 };

/**
 * ローマ数字（ii・XIV）の値。正しい書き方（iiii や vv、il でない）で、1〜MAX_ROMAN のものだけ。
 * 読めなければ null。
 *
 * @param {string} text
 */
export function parseRoman(text) {
  const letters = text.toLowerCase();
  let value = 0;
  for (let i = 0; i < letters.length; i++) {
    const current = ROMAN_VALUES[letters[i]];
    const next = ROMAN_VALUES[letters[i + 1]] ?? 0;
    value += current < next ? -current : current;
  }
  // 書き直して同じになるものだけ（「iiii」「vv」「il」のような書き方は、字の読み違いかもしれない）。
  return value <= MAX_ROMAN && romanNumeral(value) === letters ? value : null;
}

// 1 字で 1 つの数を表すローマ数字（Ⅱ・ⅱ。和文の書体にある）と、全角の英字。
const ROMAN_FORMS = /[\u2160-\u216b\u2170-\u217b\uff21-\uff3a\uff41-\uff5a]/g;

/** ローマ数字の字（Ⅱ・ⅱ・全角のＩ）を、半角の英字へ（Ⅻ → XII）。 */
export function normalizeRoman(text) {
  return text.replace(ROMAN_FORMS, (c) => {
    const code = c.charCodeAt(0);
    if (code >= 0xff21) return String.fromCharCode(code - 0xfee0);
    const upper = romanNumeral((code % 0x10) + 1).toUpperCase();
    return code >= 0x2170 ? upper.toLowerCase() : upper;
  });
}

/** I と l だけの行（1・11・111 の読み違いかもしれないもの）なら、その数字の値。そうでなければ null。 */
function looksLikeOnes(text) {
  const match = text.match(ONES_LINE);
  return match ? Number('1'.repeat(match[1].length)) : null;
}

/**
 * ローマ数字だけの行なら、その値（読めなければ null）。l・c の 1 字だけ（50・100）は読まない
 * （前付けがそこまで続くことはまず無く、l は 1 の読み違いのことが多い）。
 */
function romanLine(text) {
  const match = normalizeRoman(text).match(ROMAN_LINE);
  return match && !/^[lc]$/i.test(match[1]) ? parseRoman(match[1]) : null;
}

/** ハイフンで区切った頁番号を、数字の列にする（「2 - 21」→ [2, 21]）。 */
function splitLabel(text) {
  return text.split(DASHES).map((part) => Number(part.trim()));
}

/**
 * 行の中で、別のかたまりとして読む字の間（頁の幅に対する割合）。柱と、その外側の角に置いた
 * 頁番号のように、行の中で大きく離して置いたものは、それぞれ 1 行として頁番号を探す。
 */
const SEGMENT_GAP = 0.1;

/** 行の先頭・末尾に付いた番号（柱に頁番号が並んでいる形）。 */
const LEADING = /^(\d{1,4})[\s　]+\S/;
const TRAILING = /\S[\s　]+(\d{1,4})$/;

/** 全角の数字を半角へ。OCR の結果も文字情報も、どちらも全角で来ることがある。 */
export function normalizeDigits(text) {
  return String(text ?? '').replace(/[０-９]/g, (c) =>
    String.fromCharCode(c.charCodeAt(0) - 0xfee0)
  );
}

/**
 * 位置つきの文字の断片を、行にまとめる。
 *
 * item は { text, x0, x1, y, h }。座標は頁の幅・高さを 1 とした割合で、y は
 * 文字の基準線の高さ（上が 0）、h は文字の高さ。OCR の透明テキストは 1 文字
 * ずつの断片になっていることが多く、そのままでは「12」が「1」と「2」に
 * 分かれてしまうため、同じ高さに並んでいるものをつなげて読む。
 *
 * 行の中で大きく離れたかたまり（SEGMENT_GAP より開いたもの）は、segments に分けても持つ
 * （頁番号の候補は、かたまりごとにも探す。candidatesOf）。
 */
export function groupLines(items) {
  const sorted = items
    .filter((item) => item && String(item.text ?? '').trim())
    .slice()
    .sort((a, b) => a.y - b.y || a.x0 - b.x0);

  const lines = [];
  for (const item of sorted) {
    const tolerance = Math.max(item.h, 0.004) * 0.5;
    const line = lines.find(
      (candidate) => Math.abs(candidate.y - item.y) <= Math.max(tolerance, candidate.h * 0.5)
    );
    if (line) {
      line.items.push(item);
      line.h = Math.max(line.h, item.h);
    } else {
      lines.push({ y: item.y, h: item.h, items: [item] });
    }
  }

  return lines.map((line) => {
    const parts = line.items.slice().sort((a, b) => a.x0 - b.x0);
    let text = '';
    let right = null;
    let last = null;
    const gap = Math.max(line.h, 0.004) * 0.6;
    const segments = [];
    let reach = null; // ここまでの断片の右端（重なった断片の内側で、かたまりを分けない）
    for (const part of parts) {
      if (last && String(part.text) === String(last.text)) {
        // 同じ文字を少しずらして重ね書きしたもの（太字に見せる刷り方。文字情報には 3 度入る）は
        // 1 度だけ読む（「3-14」が「3-143-143-14」にならないように）。
        if (part.x0 < (last.x0 + last.x1) / 2) continue;
        // 間を空けずに並んだ同じ頁番号も 1 度だけ読む。貼り込んだ図などが、見えない（切り抜かれた）
        // 頁番号を、本物の頁番号のすぐ隣に持ち込んでいることがある（「3-14」が「3-143-14」に
        // ならないように）。1 文字の断片（OCR の「1」「1」）は、並んだ数字なので除かない。
        const label = normalizeDigits(part.text).trim();
        if (label.length > 1 && NUMBER_ONLY.test(label) && part.x0 - last.x1 <= gap) continue;
      }
      last = part;
      // 字の間が開いていれば区切る（柱の文字と頁番号をくっつけないため）。
      if (right !== null && part.x0 - right > gap) text += ' ';
      text += String(part.text);
      // 大きく離れていれば、別のかたまりにする。
      if (reach === null || part.x0 - reach > SEGMENT_GAP) segments.push({ text: '', x0: part.x0, x1: part.x1 });
      const segment = segments.at(-1);
      segment.text += (segment.text && part.x0 - right > gap ? ' ' : '') + String(part.text);
      segment.x1 = Math.max(segment.x1, part.x1);
      right = part.x1;
      reach = Math.max(reach ?? right, right);
    }
    const tidy = (value) => normalizeDigits(value).replace(/\s+/g, ' ').trim();
    return {
      text: tidy(text),
      x0: Math.min(...parts.map((part) => part.x0)),
      x1: Math.max(...parts.map((part) => part.x1)),
      y: line.y,
      h: line.h,
      segments: segments.map((segment) => ({ ...segment, text: tidy(segment.text), y: line.y, h: line.h })),
    };
  });
}

/** 頁番号の置き場所らしさ（上下の端・外側の角・中央）。 */
function placementScore(line) {
  let score = 0;
  // 端に近いほど頁番号らしい（本文の 1 行目・最終行より外側）。
  if (line.y < MARGIN_ZONE * 0.5 || line.y > 1 - MARGIN_ZONE * 0.5) score += 0.5;
  const center = (line.x0 + line.x1) / 2;
  if (center < 0.25 || center > 0.75 || Math.abs(center - 0.5) < 0.1) score += 0.5;
  return score;
}

/**
 * 1 行の中の番号（頁番号か行番号らしいもの）。番号だけの行、行の先頭・末尾に
 * 付いた番号。left / right は番号の左端・右端（行の中の位置が分かる側だけ）。
 */
function numbersInLine(line) {
  const standalone = line.text.match(STANDALONE);
  if (standalone) {
    return [{ path: splitLabel(standalone[1]), score: 3, y: line.y, left: line.x0, right: line.x1 }];
  }
  const roman = romanLine(line.text);
  const ones = looksLikeOnes(line.text);
  if (roman !== null || ones !== null) {
    const at = { score: 3, y: line.y, left: line.x0, right: line.x1 };
    return [
      ...(roman === null ? [] : [{ path: [roman], roman: true, ...at }]),
      // I・II・l・ll は 1・11 の読み違いかもしれない（OCR の字の候補にローマ数字の字を足したので）。
      // 数字の読みも候補にして、どちらが合うかは並びで決める。
      ...(ones === null ? [] : [{ path: [ones], ...at }]),
    ];
  }
  const leading = line.text.match(LEADING);
  const trailing = line.text.match(TRAILING);
  return [
    ...(leading ? [{ path: [Number(leading[1])], score: 1.5, y: line.y, left: line.x0, right: null }] : []),
    ...(trailing ? [{ path: [Number(trailing[1])], score: 1.5, y: line.y, left: null, right: line.x1 }] : []),
  ];
}

/** 行番号の列とみなす、番号の端の位置のずれ（頁の幅に対する割合）。 */
const LINE_COLUMN = 0.02;

/**
 * 行番号らしいか。
 *
 * 法令の解説書などは、本文の脇に 5 行おきの行番号（5, 10, 15, …）を刷る。
 * 行番号は頁の下の帯にも来るので、番号だけの行として頁番号と取り違えやすい。
 * 行番号は同じ列（番号の端が揃う）に、上から 5 ずつ増えて並ぶ。そこで、
 * 5 の倍数で、同じ列のすぐ上に 5 小さい番号か、すぐ下に 5 大きい番号が
 * あるものを行番号とみなす（頁番号は、上の行番号から 5 増えたものには
 * まずならない）。
 */
function isLineNumber(number, numbers) {
  // ハイフンで区切った番号（57-1）とローマ数字は行番号ではない。
  if (number.roman || number.path.length > 1 || number.path[0] % 5 !== 0) return false;
  const sameColumn = (other) =>
    (number.left !== null && other.left !== null && Math.abs(number.left - other.left) <= LINE_COLUMN) ||
    (number.right !== null && other.right !== null && Math.abs(number.right - other.right) <= LINE_COLUMN);
  return numbers.some(
    (other) =>
      sameColumn(other) &&
      ((other.path[0] === number.path[0] - 5 && other.y < number.y) ||
        (other.path[0] === number.path[0] + 5 && other.y > number.y))
  );
}

/**
 * 1 頁ぶんの文字から、頁番号の候補を挙げる。
 *
 * 見るのは上下の余白の帯だけ。本文の中の数字（「第 3 章」「図 12」）は
 * 拾わない。番号だけが置かれた行は強い候補、柱の先頭・末尾に付いた番号は
 * 弱い候補とする（柱には章番号や年号が混ざることがあるので）。本文の脇の
 * 行番号（isLineNumber）は、帯の中にあっても候補にしない。
 *
 * @param {{text:string,x0:number,x1:number,y:number,h:number}[]} items
 * @param {string} [source] 'text'（文字情報）か 'ocr'（画像から読み取り）
 * @returns {{path:number[], score:number, source:string, zone:'top'|'bottom'}[]}
 *   path はハイフンで区切った番号の列（57 は [57]、57-1・2-21 は [57, 1]・[2, 21]）。
 *   どの段が頁番号かは、ファイルの頁を並べてから決める（interpret・inferFileNumbers）。
 */
export function pageNumberCandidates(items, source = 'text') {
  return candidatesOf(groupLines(items), source);
}

/**
 * 1 頁ぶんの文字の、頁番号の候補（pageNumberCandidates と同じ）と柱の文字（headsOf）。
 * 行にまとめる手間を 1 度で済ませる。
 *
 * @param {{text:string,x0:number,x1:number,y:number,h:number}[]} items
 * @param {string} [source]
 */
export function readMargin(items, source = 'text') {
  const lines = groupLines(items);
  return { candidates: candidatesOf(lines, source), heads: headsOf(lines) };
}

function candidatesOf(groupedLines, source) {
  const whole = groupedLines.map((line) => ({ line, numbers: numbersInLine(line) }));
  // 行の中の大きく離れたかたまりからは、数字の番号だけのもの（柱の先頭・末尾の番号でないもの。
  // ローマ数字や I・l だけのものは、見出しの「PART  II」のような飾りのことが多いので除く）も拾う。
  // 貼り込んだ PDF の、見えない（切り抜かれた）トンボの外の文字（「…indd 1」「2017/06/16 11:14」）が
  // 頁番号と同じ高さにあると、行では「…indd 1 32 2017/06/16 11:14」になり、番号だけの行として
  // 読めない。長い行（本文）のかたまりは読まない。
  const segments = groupedLines
    .filter((line) => line.segments.length > 1 && line.text.length <= 80)
    .flatMap((line) => line.segments)
    .map((line) => ({ line, numbers: STANDALONE.test(line.text) ? numbersInLine(line) : [] }));
  const lines = [...whole, ...segments];
  // 行番号の列は頁全体から見る（帯の中だけでは、続きの行番号が見えない）。表の欄のような本文の
  // かたまりは、行番号の列にしない。
  const fives = whole
    .flatMap(({ numbers }) => numbers)
    .filter((number) => !number.roman && number.path.length === 1 && number.path[0] % 5 === 0);
  const found = new Map();
  for (const { line, numbers } of lines) {
    const zone = line.y < MARGIN_ZONE ? 'top' : line.y > 1 - MARGIN_ZONE ? 'bottom' : null;
    if (!zone || line.text.length > 80) continue;

    for (const number of numbers) {
      const { path } = number;
      if (path.some((value) => value < 1 || value > MAX_PAGE_NUMBER) || isLineNumber(number, fives)) continue;
      const score = number.score + placementScore(line);
      // 同じ番号でも、ハイフンの後ろが違えば（ローマ数字かどうかが違っても）別の候補。
      const key = candidateKey(number);
      const previous = found.get(key);
      const roman = number.roman ? { roman: true } : {};
      if (!previous || previous.score < score) found.set(key, { path, ...roman, score, source, zone });
    }
  }
  return [...found.values()].sort(byScore);
}

/**
 * 同じ頁の候補を 2 通りの読み（文字情報と OCR）から合わせる。同じ番号（ハイフンの
 * 後ろも同じ）は 1 つにし、点数の高いほうを残す。同点なら後の読み（OCR）を残し、
 * 画像からも読めた番号として数える（記録の「番号が読めた頁」）。
 *
 * @param {{path:number[], score:number}[]} first
 * @param {{path:number[], score:number}[]} second
 */
export function mergeCandidates(first, second) {
  const found = new Map();
  for (const candidate of [...first, ...second]) {
    const key = candidateKey(candidate);
    const previous = found.get(key);
    if (!previous || previous.score <= candidate.score) found.set(key, candidate);
  }
  return [...found.values()].sort(byScore);
}

/** 候補を見分ける文字列（ローマ数字の ii は「r2」、アラビア数字の 2 は「2」）。 */
function candidateKey(candidate) {
  return `${candidate.roman ? 'r' : ''}${candidate.path.join('-')}`;
}

/** 候補の順（点数の高いもの、同じなら番号の小さいもの）。 */
function byScore(a, b) {
  return b.score - a.score || comparePaths(a.path, b.path);
}

/** 数字の列を、頭から順に比べる（短いほうが先: 57 < 57-1 < 57-1-1 < 57-2 < 58）。 */
export function comparePaths(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === undefined || b[i] === undefined) return a.length - b.length;
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * 文字情報の候補だけでは番号の決まらない頁（画像の余白を OCR して確かめる頁）。
 *
 * 候補が 1 つも無い頁のほか、候補はあっても並びに合わない頁（柱や表の中の
 * 数字だけが拾えた頁、読み違えた頁）も含める。スキャナーの付ける文字情報は、
 * 余白の頁番号を読み落としたり（枝番の頁）、読み違えたり（154 を 151、184-1 を
 * 「184ソ」）する。その頁を前後から補うと、枝番の頁を挟んで番号の並びが
 * 変わるところ（57-1 のあとの奇数頁の束に、58 が来る）で、正しく読めた頁まで
 * 食い違いにしてしまう。並びに合って読めた頁は OCR しない（柱に番号のある
 * 本で、全部の頁を読み直さないため）。
 *
 * @param {{path:number[],score:number}[][]} candidates 頁ごとの候補（文字情報から）
 * @returns {Set<number>} 頁の位置
 */
export function unsettledPages(candidates) {
  const { pages } = inferFileNumbers(candidates);
  return new Set(pages.flatMap((page, index) => (page.status === 'detected' ? [] : [index])));
}

// 「頁 / 総頁数」の形の頁番号（Page 16 of 200・p. 16 of 200・16 / 200 頁・p16/200）。
// 「12/25」のような日付と取り違えないよう、頁を表す語か of のあるものだけ。
const PAGE_OF = new RegExp(
  `^${DECOR}*(?:(?:pages?|p\\.?|ページ|頁)\\s*\\d{1,4}\\s*(?:of|[/／])|\\d{1,4}\\s*of)\\s*\\d{1,4}\\s*(?:pages?|ページ|頁)?${DECOR}*$|^${DECOR}*\\d{1,4}\\s*[/／]\\s*\\d{1,4}\\s*(?:pages?|ページ|頁)${DECOR}*$`,
  'i'
);
// 「Page16」「p16」のように、頁を表す語と番号だけのもの。
const PAGE_WORD = new RegExp(`^${DECOR}*(?:pages?|p\\.?)\\s*\\d{1,4}${DECOR}*$`, 'i');

/**
 * 頁番号だけの行か（番号だけの行・「Page 16 of 200」「16 / 200 頁」の形）。日付（2024/05/01・12/25）や
 * 「1.2」のような節の番号だけの柱は残す。
 */
function pageWordsOnly(text) {
  return STANDALONE.test(text) || PAGE_OF.test(text) || PAGE_WORD.test(text) || romanLine(text) !== null;
}

/**
 * 余白の行から、上下の余白の帯にある文字（柱。書名・部や章の名前）を拾う
 * （readMargin）。番号だけの行（頁番号）は除く。柱に付いた頁番号は、その頁の番号が
 * 決まってから落とす（stripPageNumber。「Part 2」の 2 のような番号は残すため）。
 *
 * @returns {string[]} 帯の行ごとの文字（重なりなし）
 */
function headsOf(lines) {
  const heads = new Set();
  for (const line of lines) {
    if (line.y >= MARGIN_ZONE && line.y <= 1 - MARGIN_ZONE) continue;
    // 頁番号だけの行（「- 12 -」「Page 16 of 200」「16 / 200 頁」）は、どの頁でも同じに
    // なるので柱にしない。
    if (pageWordsOnly(line.text)) continue;
    if (line.text.length >= 2 && line.text.length <= 80) heads.add(line.text);
  }
  return [...heads];
}


/**
 * 柱から、その頁の頁番号（先頭か末尾にあるもの。空白のほか「｜」「・」などで区切られて
 * いても）を落とし、空白も詰める。頁をまたいで柱を比べるため（parts.js）。
 *
 * @param {string} head readMargin の柱
 * @param {{number:number|null, branch?:number[], prefix?:number[]}|null} page その頁の番号
 *   （決まらなければ null。そのときは空白だけ詰める）。枝番・前の段のある頁なら、
 *   「2-57-1」をまとめて落とす。前の段を刷っていない頁（前後から補った）なら「57-1」を落とす
 */
export function stripPageNumber(head, page) {
  let text = head;
  // 整数の番号だけ（小数の「.」を正規表現に入れない）。ローマ数字の頁（前付け）は、柱から番号を
  // 落とさない（部を決める parts.js には渡さない頁なので）。
  if (page && !page.roman && Number.isInteger(page.number)) {
    const full = labelPath(page);
    for (const path of page.prefix ? [full, full.slice(page.prefix.length)] : [full]) {
      const [start, end] = numberPatterns(path);
      const stripped = text.replace(start, '').replace(end, '');
      if (stripped !== text) {
        text = stripped;
        break;
      }
    }
  }
  return text.replace(/\s+/g, '');
}

// 番号ごとの正規表現（頁ごと・描き直しのたびに作り直さない）。path は整数の列。
const patterns = new Map();
function numberPatterns(path) {
  const key = pathText(path);
  if (!patterns.has(key)) {
    const text = path.join(`\\s*${DASH}\\s*`);
    patterns.set(key, [new RegExp(`^${DECOR}*${text}${DECOR}+`), new RegExp(`${DECOR}+${text}${DECOR}*$`)]);
  }
  return patterns.get(key);
}

/**
 * ハイフンで区切った番号の列を、階層（前の段の数）に合わせて読む。
 *
 *   interpret([2, 21], 0)       → 2 頁の枝番 21（{prefix:null, value:2, branch:[21]}）
 *   interpret([2, 21], 1)       → 「2-」の 21 頁（{prefix:[2], value:21, branch:null}）
 *   interpret([2, 2, 21, 3], 2) → 「2-2-」の 21 頁の枝番 3
 *
 * 段の足りない番号（階層 1 の本で 21 だけ）は、前の段の分からない頁番号（prefix が
 * null）とし、並びの推定で前後の頁から前の段を補う。
 *
 * @param {number[]} path
 * @param {number} depth 階層（頁番号の前にある段の数）
 * @returns {{prefix:number[]|null, value:number, branch:number[]|null}}
 */
export function interpret(path, depth = 0) {
  if (path.length <= depth) return { prefix: null, value: path.at(-1), branch: null };
  return {
    prefix: depth > 0 ? path.slice(0, depth) : null,
    value: path[depth],
    branch: path.length > depth + 1 ? path.slice(depth + 1) : null,
  };
}

/**
 * 読んだ番号（interpret の形）を、頁の番号の形（number・branch・prefix・roman）にする。無い段は
 * 付けない。
 */
function labelOf({ prefix, value, branch, roman }) {
  return { number: value, ...(branch ? { branch } : {}), ...(prefix ? { prefix } : {}), ...romanOf({ roman }) };
}

/** ローマ数字の番号なら { roman: true }、そうでなければ {}（頁や候補に足す）。 */
export function romanOf(number) {
  return number.roman ? { roman: true } : {};
}

/** 頁の番号を、ハイフンで区切った番号の列に戻す（2-57-1 → [2, 57, 1]）。 */
export function labelPath({ prefix, number, branch }) {
  return [...(prefix ?? []), number, ...(branch ?? [])];
}

/** 前の段を見分ける文字列（前の段の無い・分からない頁は ''）。 */
export function prefixKey(prefix) {
  return prefix ? pathText(prefix) : '';
}

/** 同じ数字の列か（どちらも無い・null も同じとみなす）。 */
function samePath(a, b) {
  return (a ?? null) === null ? (b ?? null) === null : (b ?? null) !== null && pathText(a) === pathText(b);
}

/** 読んだ番号の前の段が、並びの前の段に合うか（前の段の分からない番号はどこにでも合う）。 */
function fits(read, prefix) {
  return (read ?? null) === null || ((prefix ?? null) !== null && samePath(read, prefix));
}

/** 強い候補（番号だけの行）とみなす点数。外れたときに「食い違い」として出す。 */
export const STRONG_SCORE = 3;

// 番号の並び（ずれ）を切り替える費用。読み違えた 1 頁（点数 3〜4）のために
// 2 回切り替える（往復 2 × 5）よりは、その 1 頁を外れ値とみなすほうが安い。
// 2 頁以上続けてずれていれば（6〜8 点）、切り替えたほうが得になる。
const SWITCH_COST = 5;

/**
 * そのファイルの中で番号が進む歩幅を、近くの頁どうしの候補の差から多数決で選ぶ。
 * 前の段（部・編など）の違う番号どうしの差は数えない。
 *
 * @param {{value:number,score:number,prefix?:number[]|null}[][]} candidates 頁ごとの候補
 * @param {Set<number>} [breaks] 並びが切れる位置（枝番の頁を挟んだ直後の頁）。
 *   ここをまたぐ頁どうしの差は数えない
 * @returns {{step:number|null, votes:number}}
 */
export function detectStep(candidates, breaks = new Set()) {
  const votes = new Map(STEPS.map((step) => [step, 0]));
  const anchored = candidates
    .map((list, index) => ({ list, index }))
    .filter((page) => page.list.length > 0);
  const crosses = (from, to) => [...breaks].some((at) => at > from && at <= to);

  for (let a = 0; a < anchored.length; a++) {
    for (let b = a + 1; b < anchored.length && anchored[b].index - anchored[a].index <= 3; b++) {
      if (crosses(anchored[a].index, anchored[b].index)) continue;
      const distance = anchored[b].index - anchored[a].index;
      for (const first of anchored[a].list) {
        for (const second of anchored[b].list) {
          if (!fits(first.prefix, second.prefix) && !fits(second.prefix, first.prefix)) continue;
          // ローマ数字の番号とアラビア数字の番号は、別の並び。
          if (Boolean(first.roman) !== Boolean(second.roman)) continue;
          const step = (second.value - first.value) / distance;
          if (votes.has(step)) {
            votes.set(step, votes.get(step) + Math.min(first.score, second.score));
          }
        }
      }
    }
  }

  let best = { step: null, votes: 0 };
  for (const [step, count] of votes) {
    if (count > best.votes) best = { step, votes: count };
  }
  return best;
}

/** 枝番の頁の点の重み（並びに合った頁番号の段の半分。どの頁も枝番と読む読み方を選ばない）。 */
const BRANCH_WEIGHT = 0.5;
/**
 * 段の足りない番号（「2-」の読み方で 21 だけ）の点の重み。並びに合えばその頁の番号にするが、
 * その読み方の手掛かりには数えない（数えると、55, 56, 57-1 … 57-10, 58 の加除式の束で、
 * 55・58 を「段の足りない番号」として、57-1 … を「57-」の頁と読む読み方が枝番と並んでしまう）。
 */
const SHORT_WEIGHT = 0;

// 読み方（階層）を変える費用（ずれを切り替える費用に足す。枝番の頁の次でも掛ける）。前付け・
// 本文・付録の境目のように、何頁か続けてその読み方が合うところでだけ変える（枝番の頁が 1 頁で
// 1.75 点、章の頁が 3.5 点なので、9 頁ほど続けば変わる）。ほかのファイルの読み方へは掛けない。
const DEPTH_COST = 10;

/**
 * 部・編などの読み方（階層 1 以上）で、段の足りない番号（「57-」の読み方で 55 だけ）が読めたのに
 * 並びに合わない頁の減点（読みの点に対する割合）。その頁は前の段を刷っていないので、その読み方
 * とは食い違う。読めなかった頁と同じ 0 点だと、加除式の本で枝番の頁が 10 頁続くと、前後の 55・56・
 * 58・59 頁ごと「57-」の頁と読んでしまう。階層 0 の読み違い（並びに合わない 1 頁）は減点しない
 * （減点すると、読み違えた頁を外れ値とせずに、ずれを往復で切り替えてしまう）。
 */
const SHORT_CONFLICT_WEIGHT = 0.5;

/**
 * ファイルの中の頁ごとの番号を決める。
 *
 * 番号 = ずれ + 歩幅 × 頁の位置、として、頁ごとに「読み方（階層）・前の段・ずれ」を選ぶ。
 * これらは基本的に一定で、変わる（番号の数えられない差し込みの図版がある、部が変わる、
 * 前付けから本文に変わる、など）には費用が掛かる、という条件で、候補の点数の合計が
 * いちばん大きくなる選び方を求める（ビタビ法）。こうすると、
 *
 *   - 番号の刷られていない頁は、前後と同じずれで番号が決まる（推定）
 *   - 読み違えた 1 頁は、前後と合わないので無視される（食い違い）
 *   - 本当に番号が飛んでいるところでは、ずれが切り替わる
 *   - 前の段（部・編など）を刷っていない頁は、前後の頁の前の段になる
 *   - ハイフンで区切った番号は、前後の頁と合う読み方で読む（2-19, 2-21, 2-23 の並びは
 *     「2-」の頁、55, 57-1, 57-3, 59 の並びは枝番）。読み方は場所ごとに変えてよい
 *
 * 読み方ごとの点: 頁番号の段が並びに合った番号はその点、枝番の頁（読み方で頁番号の後ろに
 * 段が残るもの）は半分（どの頁も枝番と読む読み方を選ばないよう）、段の足りない番号（「2-」の
 * 読み方で 21 だけ）は 0 点（並びに合えばその頁の番号にするが、読み方の手掛かりにしない）。枝番の頁は並びに乗らないので、読めたとおりの番号にして、
 * その次の頁ではずれを費用なしで切り替えてよい（差し替えで元の頁が抜けているので）。
 *
 * ずれが切り替わる境目にある、番号の読めなかった頁は、どちらに属すか
 * 決められないので「要確認」にする。
 *
 * 頁ごとに手で入れた番号（fixed）は確かなものとして、並びが必ずそこを通るように
 * する（読み取った候補より優先し、読み方もそれに合うものだけにする）。手で入れた
 * 枝番の頁（57-1）と間に挟む頁（12.5）は、その番号のまま並びから外す。
 *
 * @param {{path:number[],score:number,source:string}[][]} candidates 頁ごとの候補
 * @param {{step?:number, maxDepth?:number, depthHint?:number, fixed?:({path:number[]}|null|undefined)[]}} [options]
 *   step: 歩幅が分かっているとき（他のファイルから）。
 *   maxDepth: 読み方（階層）の上限（interpret。既定は上限なしで、場所ごとに選ぶ）。
 *   depthHint: ほかのファイルの読み方。歩幅の決まらないファイルの読めた頁と、手で入れた
 *     ハイフンで区切った番号を、この読み方で読む。この読み方へ変えるのには費用を掛けない
 *     （部の番号を刷った本の、目次の束の後ろの 1-1 から読み方を変える）。
 *   fixed: 頁ごとに手で入れた番号（parsePageNumber の形。入れていない頁は null）
 * @returns {{
 *   step: number|null,
 *   pages: {number:number|null, branch?:number[], prefix?:number[], status:string, read:object|null}[],
 * }}
 *   status は detected（読めた番号どおり）/ inferred（前後から推定）/
 *   conflict（読めた番号が前後と食い違う）/ uncertain（ずれの境目で決められない）/
 *   unknown（ファイルの中に手掛かりが無い）/ manual（手で入れた番号）。
 *   read は読めた候補（interpret した value・branch・prefix と、読んだとおりの path）
 */
export function inferFileNumbers(candidates, options = {}) {
  const fixed = candidates.map((_, index) => options.fixed?.[index] ?? null);
  // 隣の頁と同じ値のローマ数字は頁番号ではない（部の見出しの「Ⅱ」のように、どの頁にも刷られた
  // しるし）。並びの手掛かりにも、食い違いにもしない。
  const romans = candidates.map((list) => new Set(list.flatMap((c) => (c.roman ? [c.path[0]] : []))));
  const repeated = (c, index) => c.roman && (romans[index - 1]?.has(c.path[0]) || romans[index + 1]?.has(c.path[0]));
  const usable = candidates.map((list, index) => list.filter((c) => !repeated(c, index)));
  let levels = 1;
  for (const list of usable) for (const c of list) levels = Math.max(levels, c.path.length);
  for (const manual of fixed) if (manual) levels = Math.max(levels, manual.path.length);
  const depths = Array.from({ length: Math.min(levels, (options.maxDepth ?? Infinity) + 1) }, (_, d) => d);
  // 頁ごと・読み方ごとの、読んだ候補（手で入れた番号は、点の高い 1 つの候補にする）。
  // 手で入れたハイフンで区切った番号は、手掛かりの読み方（depthHint）があればその読み方でだけ読む
  // （入れた 2-5 の次の頁が 7 とだけ読めても、2-5 を枝番と読んで 7 頁へ続けない）。
  const hint = options.depthHint;
  const manualAt = (path, depth) => hint === undefined || path.length <= hint || depth === hint;
  const readings = usable.map((list, index) =>
    depths.map((depth) => {
      const manual = fixed[index];
      if (!manual) return list.map((c) => ({ ...c, ...interpret(c.path, depth) }));
      if (!manualAt(manual.path, depth)) return [];
      return [
        { ...interpret(manual.path, depth), path: manual.path, ...romanOf(manual), score: MANUAL_SCORE, source: 'manual' },
      ];
    })
  );
  // 頁の位置。間に挟む頁（手で入れた 12.5）は数えない（前後の頁を飛ばさない）。
  const between = fixed.map((manual) => manual !== null && !Number.isInteger(manual.path.at(-1)));
  const position = [];
  between.reduce((count, skip, index) => {
    position[index] = count;
    return skip ? count : count + 1;
  }, 0);
  const step = options.step ?? stepOf(readings.filter((_, index) => !between[index]), depths);
  if (step === null) return unknownOrSingle(readings, fixed, candidates, Math.min(hint ?? 0, depths.length - 1));

  // 状態 = 読み方・前の段・ずれと、ローマ数字の並びか。並びに乗る（枝番の無い、整数の）候補が
  // 示すものだけ。
  const found = new Map();
  readings.forEach((byDepth, index) =>
    byDepth.forEach((list, k) => {
      for (const c of list) {
        if (c.branch || !Number.isInteger(c.value)) continue;
        const offset = c.value - step * position[index];
        const roman = Boolean(c.roman);
        const key = `${k}|${roman ? 'r' : ''}${prefixKey(c.prefix)}|${offset}`;
        if (!found.has(key)) found.set(key, { k, prefix: c.prefix ?? null, offset, roman });
      }
    })
  );
  // 並びに乗る候補が無ければ（枝番の頁だけ）、番号の無い状態を読み方ごとに 1 つ置く。
  if (found.size === 0) depths.forEach((_, k) => found.set(`${k}`, { k, prefix: null, offset: null, roman: false }));
  const states = [...found.values()];

  /** 頁 index を状態 state で読んだときの、いちばん点の高い読み（無ければ null）。 */
  const readAt = (index, state) => {
    let best = null;
    for (const c of readings[index][state.k]) {
      // 手で入れた枝番の頁・間に挟む頁は、入れた前の段のまま並びから外すので、並びの前の段と
      // 合わなくてもよい（合わないと、どの状態も取れずに番号を決められない）。
      const outside = c.source === 'manual' && (c.branch || !Number.isInteger(c.value));
      if (!outside && !fits(c.prefix, state.prefix)) continue;
      // 枝番の頁・間に挟む頁は、数字の並びの中にだけある（ローマ数字の前付けの並びのまま、その後ろの
      // 1-1, 1-2 を枝番と読まない）。
      if (state.roman && (c.branch || !Number.isInteger(c.value))) continue;
      let score;
      let kind;
      if (c.source === 'manual' && !c.branch && !Number.isInteger(c.value)) {
        [score, kind] = [c.score, 'between'];
      } else if (c.branch) {
        [score, kind] = [c.source === 'manual' ? c.score : c.score * BRANCH_WEIGHT, 'branch'];
      } else if (
        state.offset !== null &&
        Boolean(c.roman) === state.roman &&
        c.value === state.offset + step * position[index]
      ) {
        // ローマ数字の番号は、前の段を刷らないので、段の足りない番号とはしない。
        const short = c.prefix === null && !c.roman && depths[state.k] > 0;
        [score, kind] = [short && c.source !== 'manual' ? c.score * SHORT_WEIGHT : c.score, 'main'];
      } else {
        continue;
      }
      if (!best || score > best.score) best = { c, score, kind };
    }
    return best;
  };
  // 手で入れた頁は、その番号に合わない状態を取れない。
  const emission = (index, state) => {
    const read = readAt(index, state);
    if (read) return read.score;
    if (fixed[index]) return -Infinity;
    const depth = depths[state.k];
    const short = readings[index][state.k].filter((c) => c.score >= STRONG_SCORE && !c.roman && c.path.length <= depth);
    return short.length ? -SHORT_CONFLICT_WEIGHT * Math.max(...short.map((c) => c.score)) : 0;
  };
  // 枝番の頁として読んだ状態の次は、ずれを費用なしで切り替えてよい。
  const freeAfter = (index, state) => readAt(index, state)?.kind === 'branch';

  let score = states.map((state) => emission(0, state));
  const back = [states.map((_, k) => k)];
  for (let i = 1; i < candidates.length; i++) {
    // 切り替える元の点。同じ読み方の中では、枝番の頁の次は切り替えの費用なし。読み方を変えるのは、
    // 枝番の頁の次でも費用が掛かる（読み方の境目の頁を、前の読み方の枝番にしない）。
    const leave = states.map((state, k) => score[k] - (freeAfter(i - 1, state) ? 0 : SWITCH_COST));
    let bestAll = 0;
    const bestByDepth = new Map();
    states.forEach((state, k) => {
      if (score[k] > score[bestAll]) bestAll = k;
      const d = state.k;
      if (!bestByDepth.has(d) || leave[k] > leave[bestByDepth.get(d)]) bestByDepth.set(d, k);
    });
    // 手掛かりの読み方（ほかのファイルの読み方）へ変えるときは、読み方を変える費用を掛けない。
    const change = (state) => score[bestAll] - SWITCH_COST - (depths[state.k] === hint ? 0 : DEPTH_COST);
    const next = [];
    const from = [];
    states.forEach((state, k) => {
      const same = bestByDepth.get(state.k);
      let [bestScore, bestFrom] = [score[k], k];
      if (leave[same] > bestScore) [bestScore, bestFrom] = [leave[same], same];
      if (change(state) > bestScore) [bestScore, bestFrom] = [change(state), bestAll];
      next.push(bestScore + emission(i, state));
      from.push(bestFrom);
    });
    score = next;
    back.push(from);
  }

  let last = 0;
  for (let k = 1; k < states.length; k++) if (score[k] > score[last]) last = k;
  const chosen = new Array(candidates.length);
  chosen[candidates.length - 1] = last;
  for (let i = candidates.length - 1; i > 0; i--) chosen[i - 1] = back[i][chosen[i]];

  const pages = candidates.map((list, index) => {
    const state = states[chosen[index]];
    const read = readAt(index, state);
    const statePrefix = state.prefix ? { prefix: state.prefix } : {};
    if (read && read.kind !== 'main') {
      const { c } = read;
      const own = c.prefix ? { prefix: c.prefix } : statePrefix;
      const page = { number: c.value, ...(c.branch ? { branch: c.branch } : {}), ...own };
      return fixed[index]
        ? { ...page, status: 'manual', read: matchingRead(c, list) }
        : { ...page, status: 'detected', read: c };
    }
    if (state.offset === null) return { number: null, status: 'unknown', read: null };
    const number = state.offset + step * position[index];
    const label = { number, ...statePrefix, ...romanOf(state) };
    if (fixed[index]) return { ...label, status: 'manual', read: matchingRead(read.c, list, state) };
    if (read) return { ...label, status: 'detected', read: read.c };
    const strong = readings[index][state.k].find((c) => c.score >= STRONG_SCORE) || null;
    return { ...label, status: strong ? 'conflict' : 'inferred', read: strong };
  });

  markUncertainGaps(pages, chosen);
  // ファイルの頭・末尾の、部などの読み方の並びの外の頁（部の頁より前の前付けなど）に、前の段の
  // 無い番号が読めて食い違いになっていれば、そこだけ階層 0 で読み直す（読み方を変える費用より、
  // 1・2 頁の食い違いのほうが安いので、部の頁の前の 1, 2 を「6-」の -1, 0 頁と読んでしまう）。
  const deep = pages.map((page, index) => {
    const read = readAt(index, states[chosen[index]]);
    return read?.kind === 'main' && read.c.prefix !== null;
  });
  const head = deep.indexOf(true);
  if (head > 0) replaceEdge(pages, 0, head);
  const tail = deep.lastIndexOf(true);
  if (tail >= 0 && tail < pages.length - 1) replaceEdge(pages, tail + 1, pages.length);
  return { step, pages };

  function replaceEdge(target, from, to) {
    const range = target.slice(from, to);
    if (!range.some((page) => page.status === 'conflict' && page.prefix && page.read.path.length <= page.prefix.length)) return;
    const plain = inferFileNumbers(candidates.slice(from, to), { step, maxDepth: 0, fixed: fixed.slice(from, to) });
    target.splice(from, to - from, ...plain.pages);
  }
}

/**
 * 手で入れた番号と同じに読めていた候補（読み取りの内訳で「読めた頁」に数える）。無ければ null。
 * 候補は、手で入れた番号と同じ読み方で読み、前の段は手で入れたもの（無ければ並びのもの）と比べる。
 */
function matchingRead(manual, list, state = null) {
  const depth = manual.prefix ? manual.prefix.length : (state?.prefix?.length ?? 0);
  const prefix = manual.prefix ?? state?.prefix ?? null;
  for (const c of list) {
    const read = { ...c, ...interpret(c.path, depth) };
    if (Boolean(read.roman) !== Boolean(manual.roman)) continue;
    if (read.value === manual.value && samePath(read.branch, manual.branch) && fits(read.prefix, prefix)) return read;
  }
  return null;
}

/**
 * 歩幅を、読み方ごとに近くの頁どうしの候補の差から多数決で選ぶ（detectStep の票を読み方の
 * 分だけ足す）。枝番の頁は並びに乗らないので数えない（間に挟む頁は、渡す前に除く）。
 */
function stepOf(readings, depths) {
  const votes = new Map(STEPS.map((step) => [step, 0]));
  depths.forEach((_, k) => {
    const lists = readings.map((byDepth) => byDepth[k].filter((c) => !c.branch && Number.isInteger(c.value)));
    const { step, votes: count } = detectStep(lists);
    if (step !== null) votes.set(step, votes.get(step) + count);
  });
  let best = null;
  for (const [step, count] of votes) if (count > 0 && (best === null || count > votes.get(best))) best = step;
  return best;
}

/**
 * 手で入れた番号の点。歩幅を多数決で選ぶとき、読み取った候補より重く数える
 * （手で入れた 2 頁から歩幅が決まるように）。並びは点数によらずその番号を通す。
 */
const MANUAL_SCORE = 10;

/**
 * 歩幅が決められない（番号の読めた頁が 1 つ以下の）ファイル。
 *
 * 読めた頁（手で入れた頁）にだけ番号を付ける（並べる手掛かりにはなるが、残りの頁は
 * 決められない）。読み方は、前後の頁が無いので決められず、手掛かりの読み方（ほかのファイルの
 * 読み方）で読む（無ければ 57-1 を枝番と読む）。
 */
function unknownOrSingle(readings, fixed, candidates, k) {
  const pages = readings.map((byDepth, index) => {
    const strong = byDepth[k].find((c) => c.score >= STRONG_SCORE);
    if (!strong) return { number: null, status: 'unknown', read: null };
    return fixed[index]
      ? { ...labelOf(strong), status: 'manual', read: matchingRead(strong, candidates[index]) }
      : { ...labelOf(strong), status: 'detected', read: strong };
  });
  return { step: null, pages };
}

/** ずれが切り替わる境目の、番号の読めなかった頁に「要確認」を付ける。 */
function markUncertainGaps(pages, chosen) {
  let lastAnchor = -1;
  for (let i = 0; i < pages.length; i++) {
    if (pages[i].status !== 'detected') continue;
    if (lastAnchor >= 0 && chosen[i] !== chosen[lastAnchor]) {
      for (let j = lastAnchor + 1; j < i; j++) {
        if (pages[j].status === 'inferred') pages[j].status = 'uncertain';
      }
    }
    lastAnchor = i;
  }
}

/**
 * 番号を手で決めたファイル（先頭の番号と歩幅）。
 *
 * @param {number} count 頁数
 * @param {number} start 1 頁目の番号
 * @param {number} step 歩幅
 * @param {number[]|null} [prefix] 前の段（部・編などの番号。無ければ null）
 */
export function manualFileNumbers(count, start, step, prefix = null) {
  return {
    step,
    pages: Array.from({ length: count }, (_, index) => ({
      number: start + step * index,
      ...(prefix ? { prefix } : {}),
      status: 'manual',
      read: null,
    })),
  };
}

/**
 * 番号の付き方を、ファイルの頁の順に番号を並べて言い表す（ファイルの一覧の
 * 見出しに出す）。長い並びは、はじめの 3 つと終わりの 2 つだけを出して間を
 * 「...」で詰める。番号が飛んでいるところは詰めずに、飛んだ先から並べ直す
 * （「...」の中に飛びが隠れないように）。
 *
 *   前付けから始まる奇数頁の束 → -11, -9, -7...13, 15
 *   裏返した偶数頁の束         → 8, 6, 4, 2
 *   途中で飛ぶ                 → 1, 3, 5...17, 19, 31, 33, 35...47, 49
 *   枝番の頁を挟む             → 51, 53, 55, 57-1, 57-3, 59, 61
 *   部の番号の付いた頁         → 1-77, 1-79, 2-1, 2-3, 2-5
 *   分けたまとまりの頁         → 5-123, 5-124, 6-1-1, 6-1-3（並びの確認と同じ、まとまりの番号つき）
 *
 * @param {{step:number|null, pages:{number:number|null, branch?:number[], prefix?:number[]}[]}} numbering
 * @param {(number[]|null|undefined)[]} [sections] 頁ごとの、頁番号が戻ったところで分けたまとまりの
 *   番号（ordering.js の arrangeBook。頭に「6-」と付ける）
 */
export function numberingSequence(numbering, sections = []) {
  const { step, pages } = numbering;
  // 歩幅をほかの束から借りても、番号の候補が 1 つも無ければ番号は決まらない。
  if (step === null || step === undefined || pages.every((page) => page.number === null)) {
    return '?';
  }
  // 枝番の頁は、それだけで 1 つの並びにする（前後の番号とは続けない）。前の段が変われば並べ直す。
  const runs = [];
  pages.forEach((page, index) => {
    const { number, branch } = page;
    const section = sections[index] ?? null;
    const key = `${prefixKey(section)}|${prefixKey(page.prefix)}|${page.roman ? 'r' : ''}`;
    const label = `${section ? `${pathText(section)}-` : ''}${pageNumberText(page)}`;
    const run = runs.at(-1);
    if (!branch && run && run.key === key && number === run.last + step) {
      run.labels.push(label);
      run.last = number;
    } else {
      runs.push({ key, labels: [label], last: branch ? NaN : number });
    }
  });
  return runs
    .map(({ labels }) =>
      labels.length <= 5
        ? labels.join(', ')
        : `${labels.slice(0, 3).join(', ')}...${labels.slice(-2).join(', ')}`
    )
    .join(', ');
}

/**
 * 頁番号の表示。前付け（0 以下）は「前付」と分かるようにする（前の段のある 0 頁は 2-0 のまま）。
 * 枝番は 57-1、前の段のある頁は 2-21・2-57-1 の形。ローマ数字の頁は ii の形（i より前に推定した
 * 頁は、アラビア数字の前付けと同じく「前付(0)」）。
 *
 * @param {number|null} number
 * @param {number[]|null} [branch]
 * @param {number[]|null} [prefix]
 * @param {boolean} [roman]
 */
export function formatNumber(number, branch = null, prefix = null, roman = false) {
  if (number === null || number === undefined) return '?';
  if (roman) return number >= 1 ? romanNumeral(number) : `前付(${number})`;
  const head = prefix ? `${pathText(prefix)}-` : '';
  if (branch) return `${head}${pathText([number, ...branch])}`;
  if (!Number.isInteger(number)) return `${head}${Math.floor(number)}と${head}${Math.ceil(number)}の間`;
  // 前の段のある 0 頁（目次の 0-0、部の扉の 2-0）は、そのまま書く。
  if (number === 0 && prefix) return `${head}0`;
  return number <= 0 ? `${head}前付(${number})` : `${head}${number}`;
}

/** 手で入れるハイフンで区切った番号（57-1・2-21・2-2-21-3）。 */
// 手で入れるときは、日付と取り違えるおそれが無いので、2 段目からの 0（部の扉の 1-0）も受け付ける。
const LABEL_INPUT = new RegExp(`^\\d{1,4}(?:\\s*${DASH}\\s*(?:0|[1-9]\\d{0,3})){0,${MAX_LEVELS - 1}}$`);

/**
 * 手で入れた頁番号を読む。読めなければ null。12、前付けの -3、間に挟む 12.5、
 * ハイフンで区切った 57-1・2-21、ローマ数字の ii・XIV の形。ハイフンのどの段が頁番号かは、
 * 本の階層で決める（interpret）。
 *
 * @param {string} text
 * @returns {{path:number[], roman?:true}|null}
 */
export function parsePageNumber(text) {
  const value = normalizeDigits(text).trim();
  if (!value) return null;
  if (LABEL_INPUT.test(value)) return { path: splitLabel(value) };
  const roman = romanLine(value);
  if (roman !== null) return { path: [roman], roman: true };
  const number = Number(value);
  return Number.isFinite(number) ? { path: [number] } : null;
}

/** 数字の列を、ハイフンで区切って書く（parsePageNumber で読める形。入力欄に出す）。 */
export function pathText(path) {
  return path.join('-');
}

/**
 * 頁の番号を、ハイフンで区切って書く（2-57-1。前付けや小数も数字のまま）。ローマ数字の頁は ii
 * （i より前に推定した頁は「前付0」。アラビア数字の 0 と見分ける）。
 */
export function pageNumberText(page) {
  if (page.roman) return page.number >= 1 ? romanNumeral(page.number) : `前付${page.number}`;
  return pathText(labelPath(page));
}

/** 手で入れた番号・読み取った候補（{path, roman}）を、入力欄に入れる形で書く（57-1・ii）。 */
export function numberText(number) {
  return number.roman ? romanNumeral(number.path[0]) : pathText(number.path);
}

/**
 * 頁が奇数側か偶数側か（スキャンの位置のずれを、同じ側の頁どうしで比べるため）。
 *
 * 枝番の頁は、差し替えの紙の表（57-1, 57-3, …）が奇数側、裏（57-2, 57-4, …）が
 * 偶数側になる（入れ子の枝番 57-1-2 は、いちばん後ろの段で見る）。
 *
 * @param {number|null} number
 * @param {number[]|null} [branch] 枝番
 * @returns {'odd'|'even'|null}
 */
export function sideOf(number, branch = null) {
  if (number === null || !Number.isInteger(number)) return null;
  return Math.abs(branch ? branch.at(-1) : number) % 2 === 1 ? 'odd' : 'even';
}
