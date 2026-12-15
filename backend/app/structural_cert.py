"""構造計算によって建築物の安全性を確かめた旨の証明書（第四号書式）の生成と解析。

証明書の体裁は、リポジトリの Typst の雛形（templates/structural-cert/
certificate.typ）が持つ。生成はその雛形にフォーム入力と証明者を渡して組版し、
再編集のためフォーム入力そのものを PDF の文書情報へ埋める（build_pdf）。
選んだ選択肢の印（番号を囲む ○・□ の中のレ点）も雛形が描く。Drive への保存は
ツールのルート（tools/structural_cert_formatter.py）が行い、ここは PDF の
バイト列だけを扱う純粋なロジックにしてある。

証明者（証明書の右上に刷る建築士と建築士事務所）は、個人名・登録番号・電話番号
が入るためリポジトリには置かず、ツールの共有設定（Firestore）に持つ。ここには
その項目の定義と検証がある（normalize_certifier）。

編集機能（PDF を読み込んでフォームへ戻す）は parse_pdf() が担当する。
本ツールが作った PDF なら文書情報から完全に復元でき、そうでない PDF（以前の
Google ドキュメントの雛形から作ったものなど）でも本文のレイアウトから可能な
範囲を推定する（推定値は warnings で通知する）。

記入欄・選択肢の定義、選択肢の文言、本文から読み戻すときの規則は
structural_cert_mapping.json に切り出してある（画面のフォームも Typst の雛形も
そこを読む）。
"""

import functools
import json
import os
import re
import threading

import typst

from . import pdf_tools, portal_sdk
from .errors import PortalError
from .pdf_tools import Box

_APP_DIR = os.path.dirname(__file__)
_MAPPING_PATH = os.path.join(_APP_DIR, "structural_cert_mapping.json")
_MAPPING = None

# Typst の雛形。組版の根（root）は app/ で、雛形は root からの絶対パス
# （/structural_cert_mapping.json）でマッピングを読む。
_TEMPLATE_PATH = os.path.join(_APP_DIR, "templates", "structural-cert", "certificate.typ")
# 組版に使うフォントは同梱のものだけ（実行環境のフォントに左右されないように）。
# 証明書が使う Noto Serif JP だけを置いたフォルダを渡し、計算書用の Noto Sans JP
# （app/fonts 直下）は読ませない。
_FONTS_DIR = os.path.join(_APP_DIR, "fonts", "serif")

# Typst のコンパイラはプロセスに 1 つ作って使い回す（フォントの読み込みと解析を
# 1 回で済ませる。_compiler()）。1 つのコンパイラを同時に使わないよう、組版は
# 鍵の中で行う。
_COMPILER_LOCK = threading.Lock()

DEFAULT_FILE_NAME = "構造計算安全証明書.pdf"


class CertificateError(PortalError):
    """証明書の生成・解析の失敗。message は利用者に表示できる日本語文。"""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message, status)


def load_mapping() -> dict:
    """マッピング定義を読み込む（プロセス内でキャッシュ）。

    アンカーと解析ルールのラベルは、証明書の見た目どおりに書けるよう
    読み込み時に正規化しておく。
    """
    global _MAPPING
    if _MAPPING is None:
        with open(_MAPPING_PATH, encoding="utf-8") as f:
            mapping = json.load(f)
        for group in mapping["choice_groups"]:
            for option in group["options"]:
                option["anchor"] = pdf_tools.normalize_text(option["anchor"])
        for rule in mapping["parse_rules"]:
            if "label" in rule:
                rule["label"] = pdf_tools.normalize_text(rule["label"])
        _MAPPING = mapping
    return _MAPPING


# 記入欄 1 つあたりの文字数の上限。組版（Typst）の前に長さを断り、巨大な入力で
# サーバーが組版に追われないようにするためのもの。どの欄も、字を最小まで縮めて
# 1 枚に収まる長さはこれより短いので、上限は普通の入力の妨げにならない（上限
# 未満でも 1 枚に収まらなければ、render_pdf が 400 で断る）。
FIELD_MAX_LENGTH = 200


def form_config() -> dict:
    """フロントエンドがフォームを組み立てるための定義を配信する。

    mapping.json を単一の情報源にし、画面側に項目定義を二重管理しない。
    """
    mapping = load_mapping()
    return {
        "text_fields": [
            {
                "key": f["key"],
                "label": f["label"],
                "hint": f.get("hint", ""),
                "unit": f.get("unit", ""),
                "required": bool(f.get("required")),
                "max_length": FIELD_MAX_LENGTH,
            }
            for f in mapping["text_fields"]
        ],
        "choice_groups": [
            {
                "key": g["key"],
                "label": g["label"],
                "required": bool(g.get("required")),
                "depends_on_field": g.get("depends_on_field", ""),
                "options": [
                    {
                        "value": o["value"],
                        "label": o["label"],
                        "requires_field": o.get("requires_field", ""),
                    }
                    for o in g["options"]
                ],
            }
            for g in mapping["choice_groups"]
        ],
        "sections": mapping["sections"],
        # 画面側でも同じ既定ファイル名を組み立てられるよう、雛形文字列を配信する
        # （{キー} をフォームの入力値で置き換える）。
        "file_name_template": mapping["output_file_name_template"],
        "default_file_name": DEFAULT_FILE_NAME,
    }


# --- フォームデータの正規化・検証 -------------------------------------------


def _field_definitions() -> dict:
    return {f["key"]: f for f in load_mapping()["text_fields"]}


def _choice_definitions() -> dict:
    return {g["key"]: g for g in load_mapping()["choice_groups"]}


def _field_gates() -> dict:
    """記入欄 → それを有効にする選択肢（グループのキー, 選択肢の値）。"""
    gates = {}
    for key, group in _choice_definitions().items():
        for option in group["options"]:
            dependent = option.get("requires_field")
            if dependent:
                gates[dependent] = (key, option["value"])
    return gates


def _field_is_active(key: str, data: dict) -> bool:
    """その記入欄が意味を持つ状態か（紐づく選択肢を選んでいるか）。"""
    gate = _field_gates().get(key)
    return gate is None or data["choices"].get(gate[0]) == gate[1]


def _group_is_active(group: dict, data: dict) -> bool:
    """その選択肢が意味を持つ状態か（前提となる記入欄が埋まっているか）。"""
    gate = group.get("depends_on_field")
    return not gate or bool(data["fields"].get(gate))


def _clear_inactive(data: dict):
    """前提が外れている選択・記入欄を空にする。

    「その選択肢を選んだときだけ意味を持つ入力欄」と「その欄を入力したときだけ
    意味を持つ選択肢」は、前提が外れていれば証明書に載らない。前の入力が
    残らないよう空にする。前提は連鎖する（プログラムの名称 → 大臣の認定 →
    認定番号）ので、変化が無くなるまで繰り返す。
    """
    while True:
        changed = False
        for key, group in _choice_definitions().items():
            if data["choices"].get(key) and not _group_is_active(group, data):
                data["choices"][key] = ""
                changed = True
        for key in _field_definitions():
            if data["fields"].get(key) and not _field_is_active(key, data):
                data["fields"][key] = ""
                changed = True
        if not changed:
            return


def normalize_data(data) -> dict:
    """API で受け取った本文を {"fields": {...}, "choices": {...}} に整える。

    未知のキーは捨て、値は文字列へ寄せる。選択肢は定義済みの値だけを通す。
    """
    if not isinstance(data, dict):
        raise CertificateError("入力データがありません。")

    raw_fields = data.get("fields")
    raw_choices = data.get("choices")
    raw_fields = raw_fields if isinstance(raw_fields, dict) else {}
    raw_choices = raw_choices if isinstance(raw_choices, dict) else {}

    fields = {}
    for key in _field_definitions():
        value = raw_fields.get(key)
        fields[key] = "" if value is None else str(value).strip()

    choices = {}
    for key, group in _choice_definitions().items():
        value = raw_choices.get(key)
        value = "" if value is None else str(value).strip()
        allowed = {o["value"] for o in group["options"]}
        choices[key] = value if value in allowed else ""

    normalized = {"fields": fields, "choices": choices}
    _clear_inactive(normalized)
    return normalized


def validate(data: dict):
    """長すぎる欄が無く、必須項目が埋まっているか確認する。だめなら 400 で返す。

    長さは組版より前に断る（FIELD_MAX_LENGTH）。前提のある項目（「６ その他」の
    内容、大臣の認定など）は、前提を満たしているときだけ必須になる。満たして
    いなければ空欄のままでよい。
    """
    too_long = [
        definition["label"]
        for key, definition in _field_definitions().items()
        if len(data["fields"].get(key, "")) > FIELD_MAX_LENGTH
    ]
    if too_long:
        raise CertificateError(
            f"次の項目は {FIELD_MAX_LENGTH} 文字までにしてください: " + "、".join(too_long)
        )

    missing = []
    for key, definition in _field_definitions().items():
        if not definition.get("required") or not _field_is_active(key, data):
            continue
        if not data["fields"].get(key):
            missing.append(definition["label"])
    for key, group in _choice_definitions().items():
        if not group.get("required") or not _group_is_active(group, data):
            continue
        if not data["choices"].get(key):
            missing.append(group["label"])

    if missing:
        raise CertificateError("次の項目を入力してください: " + "、".join(missing))


def default_file_name(data: dict) -> str:
    """建築物の名称から既定のファイル名を組み立てる。"""
    return portal_sdk.build_file_name(
        load_mapping()["output_file_name_template"], data["fields"], DEFAULT_FILE_NAME
    )


def ensure_pdf_extension(name: str) -> str:
    """整えたうえで .pdf を付ける（名前の規則は土台に 1 つある）。"""
    return portal_sdk.ensure_file_name(name, DEFAULT_FILE_NAME)


# --- 証明者（ツールの共有設定） ---------------------------------------------
#
# 証明書の右上に刷る建築士と建築士事務所。共有設定の "certifier" に、下の
# キーそのままの dict で持つ。画面の設定ダイアログ（overlay.html）も同じキーを使う。

CERTIFIER_SETTINGS_KEY = "certifier"

# 建築士・建築士事務所の種別（建築士法の一級・二級・木造）。
ARCHITECT_CLASSES = ("一級", "二級", "木造")

# key: 共有設定と API のキー / label: 利用者に見せる名前 / max: 文字数の上限 /
# classes: 選べる値（種別） / number: 「第…号」の番号（前後の「第」「号」は外す） /
# optional: 空でもよい
CERTIFIER_FIELDS = (
    {"key": "architectClass", "label": "建築士の種別", "classes": ARCHITECT_CLASSES},
    {"key": "architectRegistrar", "label": "建築士の登録先", "max": 20},
    {"key": "architectNumber", "label": "建築士の登録番号", "max": 20, "number": True},
    {"key": "name", "label": "氏名", "max": 40},
    {"key": "officeClass", "label": "建築士事務所の種別", "classes": ARCHITECT_CLASSES},
    {"key": "officePrefecture", "label": "建築士事務所の登録先（都道府県）", "max": 10},
    {"key": "officeNumber", "label": "建築士事務所の登録番号", "max": 20, "number": True},
    {"key": "officeAddress", "label": "建築士事務所の所在地", "max": 100},
    {"key": "phone", "label": "電話", "max": 30, "optional": True},
)

def _strip_number_affixes(text: str) -> str:
    """登録番号の前後の「第」「号」を外す（雛形が添えるので「第第12345号号」と刷らない）。

    正規表現（末尾の空白と「号」を探す式など）は空白の多い入力で後戻りが膨らむので、文字列の
    操作だけで外す。
    """
    if text.startswith("第"):
        text = text[1:].lstrip()
    if text.endswith("号"):
        text = text[:-1].rstrip()
    return text


def _certifier_value(definition: dict, value) -> str:
    text = "" if value is None else str(value).strip()
    if definition.get("number"):
        text = _strip_number_affixes(text)
    return text


def normalize_certifier(raw) -> dict:
    """設定ダイアログから届いた証明者を整え、確かめる（PUT /certifier）。

    文字列の前後の空白を落とし、未知のキーは捨てる。足りない項目・長すぎる
    項目・選べない種別があれば、まとめて 400 で返す。
    """
    raw = raw if isinstance(raw, dict) else {}
    certifier = {}
    missing = []
    problems = []
    for definition in CERTIFIER_FIELDS:
        value = _certifier_value(definition, raw.get(definition["key"]))
        certifier[definition["key"]] = value
        if not value:
            if not definition.get("optional"):
                missing.append(definition["label"])
        elif "classes" in definition and value not in definition["classes"]:
            problems.append(
                f"{definition['label']}は「" + "」「".join(definition["classes"]) + "」から選んでください。"
            )
        elif "max" in definition and len(value) > definition["max"]:
            problems.append(f"{definition['label']}は {definition['max']} 文字までにしてください。")
    if missing:
        problems.insert(0, "次の項目を入力してください: " + "、".join(missing))
    if problems:
        raise CertificateError(" ".join(problems))
    return certifier


def stored_certifier(settings: dict) -> dict | None:
    """共有設定にある証明者。必須の項目が揃っていなければ（未設定なら）None。"""
    stored = settings.get(CERTIFIER_SETTINGS_KEY)
    try:
        return normalize_certifier(stored) if isinstance(stored, dict) else None
    except CertificateError:
        return None


def certifier_status(settings: dict) -> dict:
    """設定の状態（GET /certifier の応答）。未設定でも失敗にはしない。

    未設定のときも、途中まで入っている値はダイアログの初期値として返す。
    """
    certifier = stored_certifier(settings)
    if certifier is not None:
        return {"configured": True, "certifier": certifier}
    stored = settings.get(CERTIFIER_SETTINGS_KEY)
    stored = stored if isinstance(stored, dict) else {}
    return {
        "configured": False,
        "certifier": {
            d["key"]: _certifier_value(d, stored.get(d["key"])) for d in CERTIFIER_FIELDS
        },
    }


def require_certifier(settings: dict) -> dict:
    """証明書を作るための証明者。未設定なら 409 で止める。"""
    certifier = stored_certifier(settings)
    if certifier is None:
        raise CertificateError(
            "証明者（建築士・建築士事務所）が未設定です。画面のタイトル右の"
            "「証明者」の「設定」から入力してください。",
            409,
        )
    return certifier


# --- 組版（Typst） ------------------------------------------------------------


@functools.cache
def _compiler() -> typst.Compiler:
    """証明書の雛形を組むコンパイラ（プロセスに 1 つ）。"""
    return typst.Compiler(
        _TEMPLATE_PATH,
        root=_APP_DIR,
        font_paths=[_FONTS_DIR],
        ignore_system_fonts=True,
    )


def render_pdf(data: dict, certifier: dict) -> bytes:
    """フォーム入力と証明者から、証明書の PDF を組版する（文書情報は付けない）。

    雛形へは 1 つの JSON（sys.inputs.data）として渡す。値は雛形の側で文字列の
    まま差し込まれ、Typst のマークアップとしては解釈されない。
    """
    payload = {
        "fields": data["fields"],
        "choices": data["choices"],
        "certifier": certifier,
    }
    with _COMPILER_LOCK:
        compiler = _compiler()
        try:
            pdf_bytes = compiler.compile(
                sys_inputs={"data": json.dumps(payload, ensure_ascii=False)}
            )
        except typst.TypstError:
            raise
        except BaseException:
            # 雛形の誤り（TypstError）以外の失敗では、コンパイラが壊れているかも
            # しれないので捨て、次の組版で作り直す。
            _compiler.cache_clear()
            raise
    # 証明書は 1 枚の書式。自由に書く欄は雛形の側で字を小さくして収めるが、
    # それでも収まらない長さだと枠ごと 2 枚目へ割れてしまうので、保存しない。
    if pdf_tools.page_count(pdf_bytes) > 1:
        raise CertificateError(
            "入力が長すぎて、証明書が 1 枚に収まりません。"
            "長く書いた欄（証明者の設定を含む）を短くしてください。"
        )
    return pdf_bytes


def build_pdf(data: dict, certifier: dict) -> bytes:
    """証明書の PDF を作り、再編集のためフォーム入力を文書情報へ埋め込む。"""
    # ensure_ascii=True のままにして文書情報が ASCII に収まるようにし、PDF の
    # 文字コードの差異を避ける。
    metadata = {load_mapping()["metadata_key"]: json.dumps(data, sort_keys=True)}
    return pdf_tools.with_metadata(render_pdf(data, certifier), metadata)


def blank_pdf(certifier: dict) -> bytes:
    """何も記入していない証明書（証明者だけ入れたもの）。画面のプレビュー用。"""
    return render_pdf(_empty_data(), certifier)


# --- PDF の解析（編集機能） -------------------------------------------------


def _empty_data() -> dict:
    return {
        "fields": {key: "" for key in _field_definitions()},
        "choices": {key: "" for key in _choice_definitions()},
    }


def _parse_from_metadata(pdf_bytes: bytes) -> dict | None:
    mapping = load_mapping()
    raw = pdf_tools.read_metadata_value(pdf_bytes, mapping["metadata_key"])
    if not raw:
        return None
    try:
        stored = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(stored, dict):
        return None
    return normalize_data(stored)


def _clean_value(value: str, rule: dict) -> str:
    suffix = rule.get("strip_suffix")
    if suffix and value.endswith(suffix):
        value = value[: -len(suffix)]
    return value.strip()


def _apply_right_of(page, rule: dict) -> str | None:
    """ラベル行と同じ行の、右隣のセルの文字列を取り出す。

    証明書は 2 段組の表なので「ラベルの右にある最も近いセル」が記入欄になる。
    セル内で折り返している場合に備え、そのセルの行をすべて連結する。
    """
    label_line = page.line_equal(rule["label"])
    if label_line is None:
        return None
    candidates = [
        line
        for line in page.lines
        if line.box.x0 > label_line.box.x1 - 1
        and line.box.vertical_overlap(label_line.box) > 0
    ]
    if not candidates:
        return None
    target = min(candidates, key=lambda line: line.box.x0)
    drop = set(rule.get("drop_lines") or [])
    texts = [
        line.text
        for line in page.lines_in_container(target.container)
        if line.text and line.text not in drop
    ]
    return "".join(texts) if texts else None


def _is_mark_on(curve: Box, anchor_box: Box) -> bool:
    """曲線が、その文字に付けられた印（○ / レ点）かどうかを判定する。

    印は対象の文字を中心に描かれる小さな図形なので、「中心が文字の矩形の
    中にあり、かつ文字まわりに収まるサイズ」で見分けられる。○ は文字より
    ひと回り大きく、レ点は □ の中に収まるため、包含関係ではなく中心の
    位置で見るほうが両方を素直に拾える。表の罫線は直線・矩形として別に
    扱われるため、そもそもここには来ない。
    """
    center_x = (curve.x0 + curve.x1) / 2
    center_y = (curve.y0 + curve.y1) / 2
    inside = (
        anchor_box.x0 - 2 <= center_x <= anchor_box.x1 + 2
        and anchor_box.y0 - 2 <= center_y <= anchor_box.y1 + 2
    )
    small = (
        curve.width <= anchor_box.width + 14 and curve.height <= anchor_box.height + 14
    )
    return inside and small


def _detect_choices(pages: list, data: dict, warnings: list):
    """本文に描かれた印の位置から、選ばれている選択肢を復元する。

    ○ もレ点もベクター図形として残っているため、対象の文字の位置に印が
    あるかどうかで判定できる。
    """
    for group in load_mapping()["choice_groups"]:
        found = []
        for option in group["options"]:
            for page in pages:
                for line, start in page.find(option["anchor"]):
                    # 印の付く文字（番号・□）は anchor の先頭の 1 文字。
                    anchor_box = line.box_for(start, 1)
                    for curve in page.curves:
                        if _is_mark_on(curve, anchor_box):
                            found.append(option["value"])
                            break
        unique = list(dict.fromkeys(found))
        if len(unique) == 1:
            data["choices"][group["key"]] = unique[0]
        elif len(unique) > 1:
            warnings.append(
                f"「{group['label']}」で複数の選択肢に ○ が見つかったため、"
                "選択を復元できませんでした。"
            )


def _parse_from_content(pdf_bytes: bytes) -> tuple[dict, list]:
    mapping = load_mapping()
    pages = pdf_tools.read_layout(pdf_bytes)
    data = _empty_data()
    warnings: list[str] = []
    ambiguous: list[str] = []
    definitions = _field_definitions()

    for rule in mapping["parse_rules"]:
        if rule["type"] == "line_regex":
            pattern = re.compile(rule["pattern"])
            for page in pages:
                match = next(
                    (m for m in (pattern.match(line.text) for line in page.lines) if m),
                    None,
                )
                if match:
                    for key, value in match.groupdict().items():
                        if key in data["fields"]:
                            data["fields"][key] = (value or "").strip()
                    break
        elif rule["type"] == "right_of":
            found = False
            for page in pages:
                value = _apply_right_of(page, rule)
                if value is not None:
                    data["fields"][rule["field"]] = _clean_value(value, rule)
                    found = True
                    break
            # 同じ欄に複数の項目が並んでいて分離できない場合は、読み込めた
            # ときだけ「まとめて入れた」旨を伝える。
            if found:
                for key in rule.get("ambiguous_with") or []:
                    ambiguous.append(definitions[key]["label"])

    _detect_choices(pages, data, warnings)

    if ambiguous:
        warnings.append(
            "PDF の本文からは "
            + "、".join(ambiguous)
            + " を分離できないため、隣の欄にまとめて読み込んでいます。内容を確認してください。"
        )
    return data, warnings


def parse_pdf(pdf_bytes: bytes) -> dict:
    """PDF を読み、フォームへ流し込めるデータを返す。

    本ツールが作った PDF なら文書情報から完全に復元する。それ以外の PDF は
    本文のレイアウトから推定するため、warnings を添えて返す。
    """
    if not pdf_bytes:
        raise CertificateError("PDF ファイルが空です。")
    if pdf_bytes.lstrip()[:5] != b"%PDF-":
        raise CertificateError("PDF ファイルではないようです。")

    from_metadata = _parse_from_metadata(pdf_bytes)
    if from_metadata is not None:
        return {"source": "metadata", "warnings": [], **from_metadata}

    try:
        data, warnings = _parse_from_content(pdf_bytes)
    except CertificateError:
        raise
    except Exception as e:
        raise CertificateError(f"PDF の解析に失敗しました: {e}") from e

    warnings.insert(
        0,
        "このツールで作成した PDF ではないため、本文から内容を推定しました。"
        "各項目が正しいか確認してください。",
    )
    return {"source": "content", "warnings": warnings, **data}
