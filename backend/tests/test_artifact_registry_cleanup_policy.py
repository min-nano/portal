"""Artifact Registry のクリーンアップポリシー（artifact-registry/cleanup-policy.json）の検証。

ポリシーは CI からではなく手で gcloud に渡すため（docs/setup.md）、壊れていても
適用するまで気付けない。テストを走らせる場所がここしか無いのでここに置き、
JSON として読めることと、文書に書いた規則（新しい 3 つは残す・7 日を過ぎたら消す）の
形になっていることを確かめる。
"""

import json
import os

_POLICY = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
    "artifact-registry",
    "cleanup-policy.json",
)


def _load():
    with open(_POLICY, encoding="utf-8") as f:
        return json.load(f)


def _by_action(policies, action):
    return [p for p in policies if p["action"]["type"] == action]


def test_policy_is_a_list_of_named_rules():
    policies = _load()
    assert isinstance(policies, list)
    names = [p["name"] for p in policies]
    assert len(names) == len(set(names))
    for p in policies:
        assert p["action"]["type"] in ("Keep", "Delete")


def test_keeps_most_recent_versions():
    keeps = _by_action(_load(), "Keep")
    assert len(keeps) == 1
    keep = keeps[0]
    # 同じ Keep に condition と mostRecentVersions は併記できない
    assert "condition" not in keep
    # 全パッケージ（本番・プレビュー）に効かせるため、接頭辞で絞らない
    assert "packageNamePrefixes" not in keep["mostRecentVersions"]
    assert keep["mostRecentVersions"]["keepCount"] == 3


def test_deletes_versions_older_than_7_days():
    deletes = _by_action(_load(), "Delete")
    assert len(deletes) == 1
    assert deletes[0]["condition"] == {"olderThan": "7d"}
