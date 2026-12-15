// 構造計算によって建築物の安全性を確かめた旨の証明書（建築士法施行規則 第四号書式）。
//
// backend/app/structural_cert.py の render_pdf() が Typst で組版する。組版の
// 根（root）は backend/app で、フォントは backend/app/fonts/serif だけを使う（実行環境の
// フォントに左右されないように）。
//
// 入力は 2 つ:
//   sys.inputs.data … JSON。{"fields": {…}, "choices": {…}, "certifier": {…}}
//                      fields / choices はフォームの入力（normalize_data 済み）、
//                      certifier は証明者（ツールの共有設定）。省略すれば白紙の書式になる
//   /structural_cert_mapping.json … 選択肢の文言（choice_groups[].options[].label）
//
// 値は文字列のまま差し込む（マークアップとしては解釈しない）。空の欄は空白のまま
// 刷る（プレースホルダーのような文字は出さない）。
//
// 選ばれた選択肢の印もここで描く。番号は正円で囲み、□ にはレ点を入れる。
// どちらもベクターの図形なので、本文から読み戻すとき（_detect_choices）は、
// 番号・□ の文字の位置に図形があるかどうかで選択を復元できる。

#let input = json(bytes(sys.inputs.at("data", default: "{}")))
#let fields = input.at("fields", default: (:))
#let choices = input.at("choices", default: (:))
#let certifier = input.at("certifier", default: (:))
#let mapping = json("/structural_cert_mapping.json")

// 欧文の長い綴り（型番・URL など）は、行の途中で折り返せる所が無く、そのままだと
// 欄からはみ出す。長い綴り（ASCII の ! から ~ の並び）は、どの文字の間でも折り返せる
// ようにする（幅ゼロの空白 U+200B を挟む。見た目は変わらない）。挟んだ空白は PDF の
// 文字にも残るので、本文から読み戻すとき（pdf_tools）は空白として捨てる。
// 25 文字からにして、電話番号や認定番号のような普通の値には挟まない（PDF から写した
// 文字が元の値と一致する）。それより短い綴りでも欄に収まらないときは、下の
// unit-cell() がその欄の幅を測って折り返せるようにする。
#let breakable(value) = value.replace(
  regex("[!-~]{25,}"),
  m => m.text.clusters().join(sym.zws),
)
#let field(key) = breakable(fields.at(key, default: ""))
#let cert(key) = breakable(certifier.at(key, default: ""))

// --- 体裁 --------------------------------------------------------------------

// 文字の行の箱は和文の字面（全角の正方形）に合わせる。行の間隔・表の行の高さを
// pt で決めたとおりにするため。
#set page(
  paper: "a4",
  margin: (left: 30mm, right: 20mm, top: 22mm, bottom: 12mm),
)
#set document(title: "構造計算によって建築物の安全性を確かめた旨の証明書")
#set text(
  font: "Noto Serif JP",
  size: 10pt,
  lang: "ja",
  top-edge: 0.88em,
  bottom-edge: -0.12em,
  // 和文と欧文（数字）の間に空きを入れない（「第20条」を「第 20 条」にしない）。
  cjk-latin-spacing: none,
)
#set par(leading: 5pt, spacing: 5pt)
#set block(spacing: 5pt)

// 表の行は 19pt、セルの中で改行した行の間隔も 19pt にそろえる。
#let row-gap = 9pt
#let cell-inset = (x: 9pt, y: 4.5pt)

// --- 印 ----------------------------------------------------------------------

// 全角の番号（選択肢の値 "1" → "１"）。
#let full-width(value) = value.clusters().map(c => {
  let digits = "0123456789"
  let index = digits.position(c)
  if index == none { c } else { "０１２３４５６７８９".clusters().at(index) }
}).join()

// 番号を正円で囲む。文字の箱の中心（字面の中心）に円の中心を合わせる。
#let circled(body, on) = box({
  body
  if on {
    place(center + horizon, circle(radius: 0.62em, stroke: 0.6pt))
  }
})

// □ の中にレ点を入れる。短く下ろしてから右上へ長く跳ね上げる 2 画。
#let checkbox(on) = box({
  [□]
  if on {
    place(
      center + horizon,
      box(width: 0.72em, height: 0.72em, curve(
        stroke: (thickness: 0.7pt, cap: "round", join: "round"),
        curve.move((0.14em, 0.38em)),
        curve.line((0.30em, 0.60em)),
        curve.line((0.66em, 0.02em)),
      )),
    )
  }
})

// --- 部品 --------------------------------------------------------------------

#let options-of(group-key) = {
  mapping.choice_groups.find(g => g.key == group-key).options
}

// 番号付きの選択肢の並び。番号の列と文言の列に分け、文言が折り返したときは
// 文言の頭にそろえる。requires_field のある選択肢（「６ その他」）は、
// その欄の値を（　）に入れて文言の後ろに刷る。
#let numbered-options(group-key) = {
  let selected = choices.at(group-key, default: "")
  grid(
    columns: (21pt, 1fr),
    row-gutter: row-gap,
    ..options-of(group-key).enumerate().map(((i, option)) => {
      let number = circled(full-width(str(i + 1)), option.value == selected)
      let label = if option.at("requires_field", default: "") != "" {
        [#option.label（#field(option.requires_field)#h(1fr)）]
      } else {
        option.label
      }
      (number, label)
    }).flatten(),
  )
}

// 値と単位（「… 階」「… 造」など）。値が空なら、手で書き込めるよう単位の前を空けておく。
#let with-unit(value, unit) = if value == "" { [#h(4em)#unit] } else { [#value #unit] }

// 値と単位を表の中の 1 マスに刷る。値がそのマスの幅に収まらないときだけ、欧文の
// 文字の間でも折り返せるようにする（地上の階数のマスは狭く、短い綴りでも
// 隣の「地下」へはみ出しうるため。収まる値には何も挟まないので、写した文字は
// 元の値と一致する）。
#let unit-cell(key, unit) = layout(size => {
  // 単位の前は空白なので、単位だけなら次の行へ送れる。値そのものの幅で判断する。
  let value = field(key)
  if measure([#value]).width <= size.width { with-unit(value, unit) } else {
    // 挟むのは欧文の綴りの中だけ（和文の行頭・行末の禁則はそのまま効かせる）。
    with-unit(
      value.replace(regex("[!-~]+"), m => m.text.clusters().join(sym.zws)),
      unit,
    )
  }
})

#let label-cell(body) = table.cell(body)

// 自由に書く欄（所在地・名称及び用途・備考）は、長く書かれても証明書が 1 枚に
// 収まるよう、決めた行数の高さを超えるときだけ字を小さくする（10pt から 7pt まで）。
// 7pt でも収まらないときはそのまま刷り、2 枚目へはみ出したことは render_pdf() が
// 見つけて止める。
#let fitted(body, lines: 1) = layout(size => {
  let limit = lines * 10pt + (lines - 1) * row-gap + 0.5pt
  for s in (10pt, 9pt, 8pt) {
    // 行の間隔も字の大きさに合わせて詰める（間隔が 9pt のままだと高さがほとんど減らない）。
    let sized = {
      set text(size: s)
      set par(leading: row-gap * (s / 10pt))
      body
    }
    if measure(block(width: size.width, sized)).height <= limit { return sized }
  }
  set text(size: 7pt)
  set par(leading: row-gap * 0.7)
  body
})

// --- 本文 --------------------------------------------------------------------

第四号書式（第十七条の十四の二関係）

#v(3pt)
#block(
  width: 100%,
  stroke: 0.75pt,
  inset: (x: 8.5pt, top: 7.3pt, bottom: 8pt),
  {
    align(center)[構造計算によって建築物の安全性を確かめた旨の証明書]
    v(4.6pt)
    par(first-line-indent: (amount: 1em, all: true))[
      建築士法第20条第2項の規定により、別添の構造計算書によって下記の建築物の安全性を確かめたことを証明します。
    ]

    // 証明日。空欄のときは、手で書き込めるよう年月日の間を空けておく。
    let blank(value, width) = if value == "" { h(width) } else { [#value] }
    align(right)[
      #blank(field("era_year"), 3em) 年 #blank(field("month"), 1.5em) 月 #blank(field("day"), 1.5em) 日
    ]

    // 証明者（ツールの共有設定）。電話は無ければ行ごと省く。
    // 書式どおり、ふだんは左から 189pt の位置に置く。一番長い行がそこから右端に
    // 収まらないときは、その行が 1 行に収まるところまで左へずらす（それでも
    // 収まらない長さなら左端から置き、折り返す）。測った幅と組んだ幅のわずかな差で
    // 最後の 1 文字だけが次の行へ落ちないよう、1pt の余裕を見る。
    let certifier-block = grid(
      columns: (auto, auto),
      row-gutter: 5pt,
      grid.cell(colspan: 2)[（ #cert("architectClass") ）建築士（ #cert("architectRegistrar") ）登録 第#cert("architectNumber")号],
      h(2.85em), [氏#h(1em)名#h(1em)#cert("name")],
      grid.cell(colspan: 2)[（ #cert("officeClass") ）建築士事務所（ #cert("officePrefecture") ）知事登録 第#cert("officeNumber")号],
      h(2.85em), [所在地#h(1em)#cert("officeAddress")],
      ..if cert("phone") != "" {
        (h(2.85em), [電#h(1em)話#h(1em)#cert("phone")])
      },
    )
    layout(size => {
      let widest = measure(certifier-block).width
      pad(left: calc.max(0pt, calc.min(189pt, size.width - widest - 1pt)), certifier-block)
    })

    v(1pt)
    par(first-line-indent: (amount: 1em, all: true))[
      委託者 #if field("client_name") == "" { h(8em) } else { field("client_name") } 殿
    ]

    set par(leading: row-gap, spacing: row-gap)
    table(
      columns: (150pt, 1fr),
      stroke: 0.75pt,
      inset: cell-inset,
      [建築物の所在地], fitted(field("building_address"), lines: 2),
      [建築物の名称及び用途], fitted([#field("building_name")#h(1em)#field("building_use")], lines: 2),
      [建築面積], unit-cell("building_area", [m#super[2]]),
      [延べ面積], unit-cell("total_floor_area", [m#super[2]]),
      [高さ],
      grid(
        columns: (21pt, 109.5pt, 1fr),
        row-gutter: row-gap,
        [１], [最高の高さ], unit-cell("max_height", [m]),
        [２], [最高の軒の高さ], unit-cell("eaves_height", [m]),
      ),
      [階数],
      grid(
        columns: (54.7pt, 75.8pt, 42pt, 1fr),
        [地上], unit-cell("floors_above", [階]),
        [地下], unit-cell("floors_below", [階]),
      ),
      [構造],
      grid(
        columns: (130.5pt, 30pt, 1fr),
        unit-cell("structure", [造]),
        [一部],
        unit-cell("structure_part", [造]),
      ),
      [建築物の区分], numbered-options("building_category"),
      [別添の構造計算書に係る構造計算の種類], numbered-options("calc_type"),
      [別添の構造計算書に係る構造計算の方法], numbered-options("calc_method"),
      [当該構造計算に用いたプログラム],
      {
        let certified = choices.at("program_certified", default: "")
        let marks = options-of("program_certified").map(option => [
          #checkbox(option.value == certified)#option.label
        ])
        grid(
          columns: (21pt, 1fr),
          row-gutter: row-gap,
          [１], [名称（#field("program_name")#h(1fr)）],
          [２], [国土交通大臣の認定#h(1em)#marks.join(h(1em))],
          [３], [認定番号（#field("program_cert_number")#h(1fr)）],
        )
      },
      [備考], fitted(field("remarks"), lines: 3),
    )
  },
)
