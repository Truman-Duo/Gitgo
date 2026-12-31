"""Source-only annotated tags never create a package, hosted release or channel."""
import pytest

from backend.core.publish.distribution import DistributionMixin
from backend.core.storage import close_owned_storage
from tests.test_publish_commands import setup, git
from tests.test_publish_formal import formal_setup
from tests.test_publish_distribution import _integrated, _action


def test_annotated_release_without_artifacts_and_lost_receipt(formal_setup, monkeypatch):
    item = _integrated(formal_setup, monkeypatch)
    repo = formal_setup[2]
    args = dict(package_id="", source_only=True, version="v1.2.3", notes="Fix cold restart")
    original = DistributionMixin._observe_tag
    reached = []
    with monkeypatch.context() as scoped:
        def lost(*args):
            reached.append(True)
            raise OSError("lost local receipt")
        scoped.setattr(DistributionMixin, "_observe_tag", lost)
        result = _action(formal_setup, item, "tag", "create-source-tag", **args)
        assert result.get("effect_state") == "ambiguous", result
    assert reached, result["item"]["distribution_operation"]
    assert DistributionMixin._observe_tag is original
    tagged = git(repo, "rev-parse", "refs/tags/v1.2.3")
    assert git(repo, "cat-file", "-t", tagged) == "tag"
    assert git(repo, "cat-file", "tag", tagged).endswith("\n\nFix cold restart")
    close_owned_storage()
    confirmed = _action(formal_setup, result["item"], "distribution_reconcile", "read-tag")
    assert "item" in confirmed, confirmed
    current = confirmed["item"]
    op = current["distribution_operation"]
    assert op["state"] == "observed" and op["tag_oid"] == tagged
    assert git(repo, "rev-parse", "refs/tags/v1.2.3^{}") == op["source_oid"]
    assert not current.get("packages") and not op["remote"]
    repeat = _action(formal_setup, current, "tag", "same", **args)
    assert repeat["item"]["distribution_operation"]["tag_oid"] == tagged
    conflict = _action(formal_setup, repeat["item"], "tag", "change", **{**args, "notes": "different"})
    assert conflict.get("error") == "PUBLISH_TAG_CONFLICT"
    assert git(repo, "rev-parse", "refs/tags/v1.2.3") == tagged


def test_annotated_tag_blocks_private_notes_and_mixed_intent(formal_setup, monkeypatch):
    item = _integrated(formal_setup, monkeypatch)
    args = dict(version="v2.0.0", source_only=True, notes="ghp_"+"x"*36)
    rejected = _action(formal_setup, item, "tag", "block", package_id="", **args)
    assert rejected.get("error") == "PUBLISH_OUTBOUND_PRIVACY_FAILED", rejected
    conflict = _action(formal_setup, item, "tag", "mixed", package_id="package", **args)
    assert conflict.get("error") == "PUBLISH_INVALID_ARGUMENTS"
    assert not git(formal_setup[2], "tag", "--list", "v2.0.0")
