"""Validation and bounded matching for an experience fragment's search hints."""
from __future__ import annotations

import builtins
from keyword import kwlist
import re
import unicodedata

from .models import ExperienceError
from .redaction import redact_for_persistence


_MAX_HINTS = 4
_MAX_LEVELS = 3
_MAX_ALIASES = 4
_MAX_LABEL = 80
_MAX_RELATION = 240
_MAX_TOPICS = 2
_MAX_CONTRASTS = 2
_WORD = re.compile(r"[\u3400-\u9fff]+|[^\W_\u3400-\u9fff]+")
_HAN = re.compile(r"[\u3400-\u9fff]")
_DEFINITION = re.compile(r"^[ \t]*(?:async[ \t]+)?def[ \t]+([^\W\d]\w*)[ \t]*\(", re.MULTILINE)
_CALL = re.compile(r"\b([^\W\d]\w*)[ \t]*\(")
_BUILTIN_NAMES = frozenset(dir(builtins)) | frozenset(kwlist)
_STOP_WORDS = {"and", "for", "from", "how", "into", "its", "that", "the", "this", "what",
               "when", "where", "which", "with"}

INDEX_TOPICS = (
    "Measurement scope",
    "Signal validity",
    "Comparison conditions",
    "Prerequisites",
    "Decision tradeoffs",
    "Failure isolation",
    "Recovery and reversal",
)
INDEX_TOPICS_SCHEMA = {
    "type": "array", "maxItems": _MAX_TOPICS, "items": {"type": "string", "enum": list(INDEX_TOPICS)},
}

CONTRAST_ASPECTS = (
    "label", "identity", "version", "status", "count", "measurement",
    "evidence_source", "scope", "effect", "test_condition", "time", "action",
)
Contrast = tuple[str, str]
# The role names and meanings are already projected once in index guidance.
_ASPECT_SCHEMA = {"type": "string", "maxLength": max(map(len, CONTRAST_ASPECTS))}
INDEX_CONTRASTS_SCHEMA = {
    "type": "array", "maxItems": _MAX_CONTRASTS, "items": {
        "type": "object", "additionalProperties": False, "required": ["given", "check"],
        "properties": {"given": _ASPECT_SCHEMA, "check": _ASPECT_SCHEMA},
    },
}

INDEX_HINTS_SCHEMA = {
    "type": "array", "maxItems": _MAX_HINTS, "items": {
        "type": "object", "additionalProperties": False, "properties": {
            "path": {"type": "array", "maxItems": _MAX_LEVELS,
                     "items": {"type": "string", "maxLength": _MAX_LABEL}},
            "aliases": {"type": "array", "maxItems": _MAX_ALIASES,
                        "items": {"type": "string", "maxLength": _MAX_LABEL}},
            "relation": {"type": "string", "maxLength": _MAX_RELATION},
        },
    },
}


def _invalid():
    return ExperienceError("EXPERIENCE_INDEX_INVALID",
                           "Give up to four search hints, each with a short path or one observed relation.")


def _text(value, limit, *, optional=False):
    if not isinstance(value, str) or len(value.strip()) > limit or (not optional and not value.strip()):
        raise _invalid()
    try:
        value.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise _invalid() from exc
    return redact_for_persistence(value.strip())


def _labels(values, count):
    if not isinstance(values, list) or len(values) > count:
        raise _invalid()
    result = {}
    for value in values:
        text = _text(value, _MAX_LABEL)
        result.setdefault(unicodedata.normalize("NFKC", text).casefold(), text)
    return list(result.values())


def normalize_index_hints(value):
    """Normalize only explicitly selected metadata. Empty is backward compatible."""
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > _MAX_HINTS:
        raise _invalid()
    hints = []
    for entry in value:
        if not isinstance(entry, dict) or entry.keys() - {"path", "aliases", "relation"}:
            raise _invalid()
        path = _labels(entry.get("path", []), _MAX_LEVELS)
        aliases = _labels(entry.get("aliases", []), _MAX_ALIASES)
        if isinstance(entry.get("relation"), str) and len(entry["relation"].strip()) > _MAX_RELATION:
            raise ExperienceError("EXPERIENCE_INDEX_INVALID",
                                  f"Shorten index_hints.relation to {_MAX_RELATION} characters or fewer.")
        relation = _text(entry.get("relation", ""), _MAX_RELATION, optional=True)
        if not path and not relation:
            raise _invalid()
        hint = {"path": path, "aliases": aliases, "relation": relation}
        if hint not in hints:
            hints.append(hint)
    return hints


def normalize_index_topics(values) -> tuple[str, ...]:
    if values is None:
        return ()
    if (not isinstance(values, (list, tuple)) or len(values) > _MAX_TOPICS
            or any(value not in INDEX_TOPICS for value in values)):
        raise ExperienceError("EXPERIENCE_INDEX_INVALID", "Select up to two supported search topics.")
    return tuple(topic for topic in INDEX_TOPICS if topic in values)


def matched_index_topics(hints, topics: tuple[str, ...]) -> list[str]:
    if not hints or not topics:
        return []
    roots = {hint["path"][0].casefold() for hint in hints if hint["path"]}
    return [topic for topic in topics if topic.casefold() in roots]


def _contrast(values) -> Contrast | None:
    if len(values) != 2 or values[0] == values[1] or any(value not in CONTRAST_ASPECTS for value in values):
        return None
    return values[0], values[1]


def normalize_index_contrasts(values) -> tuple[Contrast, ...]:
    if values is None:
        return ()
    error = ExperienceError("EXPERIENCE_INDEX_INVALID",
                            "Select up to two contrasts with distinct supported given and check aspects.")
    if not isinstance(values, (list, tuple)) or len(values) > _MAX_CONTRASTS:
        raise error
    contrasts = {}
    for value in values:
        if isinstance(value, dict) and value.keys() == {"given", "check"}:
            value = (value["given"], value["check"])
        pair = _contrast(value) if isinstance(value, (list, tuple)) else None
        if pair is None:
            raise error
        contrasts[pair] = None
    return tuple(contrasts)


def _hint_contrast(hint) -> Contrast | None:
    # The existing path and relation are reviewed together on both transfers.
    path = hint["path"]
    if len(path) == 3 and path[1] == "Contrast" and hint["relation"]:
        return _contrast(path[2].split("/"))
    return None


def matched_index_contrasts(hints, contrasts: tuple[Contrast, ...]) -> tuple[Contrast, ...]:
    if not hints or not contrasts:
        return ()
    indexed = {_hint_contrast(hint) for hint in hints}
    return tuple(pair for pair in contrasts if pair in indexed)


def contrast_projection(contrasts: tuple[Contrast, ...]) -> list[dict]:
    return [{"given": given, "check": check} for given, check in contrasts]


def _terms(text):
    terms = set()
    for word in _WORD.findall(unicodedata.normalize("NFKC", text).casefold()):
        if "\u3400" <= word[0] <= "\u9fff":
            terms.update(word[i:i + 2] for i in range(len(word) - 1))
        elif len(word) > 2 and word not in _STOP_WORDS:
            terms.add(word)
    return terms


def lexical_score(text: str, query: str) -> int:
    """Match complete words in spaced scripts and retain existing Han query fragments."""
    return _score_text(text, *_lexical_terms(query))


def _lexical_terms(query: str) -> tuple[set[str], set[str]]:
    normalized = unicodedata.normalize("NFKC", query).casefold()
    words = {word for word in _WORD.findall(normalized) if len(word) > 2 and word not in _STOP_WORDS
             and not _HAN.search(word)}
    han = {fragment for fragment in normalized.split() if _HAN.search(fragment)}
    return words, han


def _score_text(text: str, words: set[str], han: set[str]) -> int:
    if not words and not han:
        return 0
    searchable = unicodedata.normalize("NFKC", text).casefold()
    score = sum(term in searchable for term in han)
    # For short queries, skip allocating every token in the excerpt. If the
    # first occurrence touches another letter/number, let the full tokenizer
    # resolve word boundaries (including Han) and later occurrences.
    if len(words) <= 8:
        matched = 0
        for word in words:
            start = searchable.find(word)
            if start < 0:
                continue
            end = start + len(word)
            if ((start and searchable[start - 1].isalnum()) or
                    (end < len(searchable) and searchable[end].isalnum())):
                break
            matched += 1
        else:
            return score + matched
    return score + len(words.intersection(_WORD.findall(searchable)))


def definition_headers(excerpt: str) -> dict[str, str]:
    """Index visible Python declaration lines by exact name."""
    headers = {}
    for match in _DEFINITION.finditer(excerpt):
        headers.setdefault(match[1], match[0].strip() + "…)")
    return headers


def referenced_definitions(excerpt: str) -> frozenset[str]:
    """Find lexical call names whose declaration is absent from this excerpt."""
    return frozenset(_CALL.findall(excerpt)).difference(definition_headers(excerpt), _BUILTIN_NAMES)


def _specificity(question, label):
    shared = len(question & label)
    if shared and question == label:
        return 3 + shared
    if shared >= 2 and 2 * shared >= min(len(question), len(label)):
        return 1 + shared
    return 0


def index_score(hints, query: str, relation: str = "") -> int:
    """Bounded word matching over the current Agent's descriptions and reviewed hints."""
    if not hints:
        return 0
    return SearchTerms(query, relation).index_score(hints)


class SearchTerms:
    """One search only. Never cache excerpts, grants or results across requests."""

    def __init__(self, query: str, relation: str = ""):
        self.words, self.han = _lexical_terms(query)
        self.questions = [_terms(text) for text in (query, relation) if text]
        self._scores: dict[str, tuple[int, int]] = {}

    def lexical_score(self, text: str) -> int:
        return _score_text(text, self.words, self.han)

    def _label(self, label: str) -> tuple[int, int]:
        cached = self._scores.get(label)
        if cached is not None:
            return cached
        terms = _terms(label)
        score = max((_specificity(question, terms) for question in self.questions), default=0)
        result = score, int(bool(terms) and terms in self.questions)
        if len(self._scores) < 256:
            self._scores[label] = result
        return result

    def index_score(self, hints) -> int:
        if not hints or not self.questions:
            return 0
        best = 0
        for hint in hints:
            path = hint["path"]
            contrast = _hint_contrast(hint)
            labels = () if contrast else path[-1:]
            for label in (*labels, *hint["aliases"], hint["relation"]):
                if label:
                    best = max(best, self._label(label)[0])
            for label in (path[:1] if contrast else path[:-1]):
                best = max(best, self._label(label)[1])
        return best
